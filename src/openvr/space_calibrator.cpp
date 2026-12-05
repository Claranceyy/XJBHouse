#include "openvr/space_calibrator.hpp"

#include <Eigen/Dense>
#include <Eigen/SVD>

#include <algorithm>
#include <cmath>
#include <cstddef>

namespace lh::openvr {
namespace {

using json = nlohmann::json;

constexpr double kDegToRad = 0.017453292519943295;
constexpr double kMinPairAngleRad = 12.0 * kDegToRad;
constexpr double kMaxPairAngleRad = 150.0 * kDegToRad;
constexpr double kMaxPairAngleDiffRad = 8.0 * kDegToRad;
constexpr double kMinAxisSpreadRatio = 0.10;

// 采样增量门限：相邻样本需满足最小旋转或位移增量，避免静止刷满样本
constexpr double kStaticMinRotStepRad = 1.5 * kDegToRad;
constexpr double kStaticMinPosStepM = 0.015;
constexpr double kMountMinRotStepRad = 1.8 * kDegToRad;
constexpr std::size_t kMountMaxWindow = 100;

// 持续校准抗野值与分轴阻尼常数
constexpr double kMaxRigidRotMismatchDeg = 6.5;
constexpr double kMaxStepPosM = 0.045;
constexpr double kMaxStepYawDeg = 2.5;
constexpr double kMaxStepTiltDeg = 1.2;
constexpr double kMaxTiltSpikeDeg = 8.0;
constexpr double kSteadyFullWeightAngRad = 1.0;
constexpr double kSteadyZeroWeightAngRad = 2.4;
constexpr double kSteadyFullWeightLinMps = 0.50;
constexpr double kSteadyZeroWeightLinMps = 1.10;

bool IsFiniteIsometry(const Eigen::Isometry3d& iso) {
  return iso.matrix().allFinite();
}

json IsometryToJson(const Eigen::Isometry3d& iso) {
  const Eigen::Vector3d p = iso.translation();
  Eigen::Quaterniond q(iso.linear());
  if (q.squaredNorm() > 1e-12) q.normalize();
  else q = Eigen::Quaterniond::Identity();
  return json{
      {"p", json::array({p.x(), p.y(), p.z()})},
      {"q", json::array({q.w(), q.x(), q.y(), q.z()})},
  };
}

bool JsonToIsometry(const json& j, Eigen::Isometry3d* out) {
  if (!j.is_object() || !j.contains("p") || !j.contains("q")) return false;
  const auto& p = j["p"];
  const auto& q = j["q"];
  if (!p.is_array() || p.size() != 3 || !q.is_array() || q.size() != 4) return false;
  for (int i = 0; i < 3; ++i) if (!p[i].is_number()) return false;
  for (int i = 0; i < 4; ++i) if (!q[i].is_number()) return false;
  const Eigen::Vector3d pos(p[0].get<double>(), p[1].get<double>(), p[2].get<double>());
  Eigen::Quaterniond quat(q[0].get<double>(), q[1].get<double>(), q[2].get<double>(), q[3].get<double>());
  if (!pos.allFinite() || !quat.coeffs().allFinite() || quat.squaredNorm() < 1e-9) return false;
  quat.normalize();
  *out = Eigen::Isometry3d::Identity();
  out->linear() = quat.toRotationMatrix();
  out->translation() = pos;
  return true;
}

json ManualToJson(const SpaceCalibManual& m) {
  return json{
      {"xCm", m.xCm},
      {"yCm", m.yCm},
      {"zCm", m.zCm},
      {"yawDeg", m.yawDeg},
      {"pitchDeg", m.pitchDeg},
      {"rollDeg", m.rollDeg},
      {"scalePct", m.scalePct},
  };
}

SpaceCalibManual JsonToManual(const json& j) {
  SpaceCalibManual m;
  if (!j.is_object()) return m;
  auto num = [&](const char* k, double def) {
    const auto it = j.find(k);
    return (it != j.end() && it->is_number()) ? it->get<double>() : def;
  };
  m.xCm = num("xCm", 0.0);
  m.yCm = num("yCm", 0.0);
  m.zCm = num("zCm", 0.0);
  m.yawDeg = num("yawDeg", 0.0);
  m.pitchDeg = num("pitchDeg", 0.0);
  m.rollDeg = num("rollDeg", 0.0);
  m.scalePct = num("scalePct", 100.0);
  m.Clamp();
  return m;
}

// 投影 3x3 矩阵到最近的 SO(3) 正交旋转矩阵（保证 det = +1）
Eigen::Matrix3d ProjectToSO3(const Eigen::Matrix3d& m) {
  Eigen::JacobiSVD<Eigen::Matrix3d> svd(m, Eigen::ComputeFullU | Eigen::ComputeFullV);
  const Eigen::Matrix3d U = svd.matrixU();
  const Eigen::Matrix3d V = svd.matrixV();
  Eigen::Matrix3d D = Eigen::Matrix3d::Identity();
  if ((U * V.transpose()).determinant() < 0.0) D(2, 2) = -1.0;
  return U * D * V.transpose();
}

double RotationDistanceRad(const Eigen::Matrix3d& a, const Eigen::Matrix3d& b) {
  Eigen::Quaterniond qa(a), qb(b);
  qa.normalize();
  qb.normalize();
  return qa.angularDistance(qb);
}

int ComputeAxisCoveragePct(double axisSpreadRatio, double posCondRatio) {
  if (!std::isfinite(axisSpreadRatio) || !std::isfinite(posCondRatio)) return 0;
  // cov = sum(w * u * v^T) 是旋转轴向量的二次协方差矩阵，sqrt(sv1/sv0) 与实际次轴/主轴角度比呈线性关系
  const double linearSpread = std::sqrt(std::max(0.0, axisSpreadRatio));
  const double rotNorm = std::clamp((linearSpread - 0.316) / (0.60 - 0.316), 0.0, 1.0);
  const double posNorm = std::clamp((posCondRatio - 0.03) / (0.18 - 0.03), 0.0, 1.0);
  return static_cast<int>(std::lround(100.0 * (0.55 * rotNorm + 0.45 * posNorm)));
}

double ComputeLiveAxisSpreadRatio(const std::vector<CalibSamplePair>& samples) {
  const std::size_t n = samples.size();
  if (n < 12) return -1.0;
  const std::size_t stride = std::max<std::size_t>(1, n / 48);
  std::vector<std::size_t> idx;
  idx.reserve(48);
  for (std::size_t i = 0; i < n; i += stride) idx.push_back(i);
  if (idx.back() != n - 1) idx.push_back(n - 1);

  Eigen::Matrix3d cov = Eigen::Matrix3d::Zero();
  int validPairs = 0;
  for (std::size_t a = 0; a < idx.size(); ++a) {
    const auto& sa = samples[idx[a]];
    const Eigen::Matrix3d rAiT = sa.rawFromRef.linear().transpose();
    const Eigen::Matrix3d rBiT = sa.worldFromTarget.linear().transpose();
    for (std::size_t b = a + 1; b < idx.size(); ++b) {
      const auto& sb = samples[idx[b]];
      Eigen::Quaterniond qA(sb.rawFromRef.linear() * rAiT);
      Eigen::Quaterniond qB(sb.worldFromTarget.linear() * rBiT);
      qA.normalize();
      qB.normalize();
      Eigen::AngleAxisd aaA(qA), aaB(qB);
      const double angA = aaA.angle();
      const double angB = aaB.angle();
      if (angA < kMinPairAngleRad || angA > kMaxPairAngleRad) continue;
      if (angB < kMinPairAngleRad || angB > kMaxPairAngleRad) continue;
      if (std::abs(angA - angB) >= kMaxPairAngleDiffRad) continue;
      const Eigen::Vector3d axisA = aaA.axis();
      const Eigen::Vector3d axisB = aaB.axis();
      if (!axisA.allFinite() || !axisB.allFinite()) continue;
      const double weight = std::sin(0.25 * (angA + angB));
      cov.noalias() += weight * (axisA * axisB.transpose());
      ++validPairs;
    }
  }
  if (validPairs < 4) return -1.0;
  Eigen::JacobiSVD<Eigen::Matrix3d> svd(cov);
  const Eigen::Vector3d sv = svd.singularValues();
  if (!(sv(0) > 1e-6)) return 0.0;
  return sv(1) / sv(0);
}

void EvaluateCalibrationQuality(double rmsMm,
                                int axisCoveragePct,
                                int* outScore,
                                std::string* outGrade,
                                std::string* outHint) {
  const double rms = std::isfinite(rmsMm) && rmsMm >= 0.0 ? rmsMm : 999.0;
  double rmsScore = 0.0;
  if (rms <= 3.0) {
    rmsScore = 100.0;
  } else if (rms <= 8.0) {
    rmsScore = 100.0 - 15.0 * (rms - 3.0) / 5.0;
  } else if (rms <= 18.0) {
    rmsScore = 85.0 - 20.0 * (rms - 8.0) / 10.0;
  } else if (rms <= 35.0) {
    rmsScore = 65.0 - 25.0 * (rms - 18.0) / 17.0;
  } else if (rms <= 60.0) {
    rmsScore = 40.0 - 30.0 * (rms - 35.0) / 25.0;
  } else {
    rmsScore = 5.0;
  }

  int rmsGrade = 1;  // 1=poor, 2=fair, 3=good, 4=excellent
  if (rms <= 8.0) rmsGrade = 4;
  else if (rms <= 18.0) rmsGrade = 3;
  else if (rms <= 35.0) rmsGrade = 2;

  const bool haveCov = axisCoveragePct >= 0;
  const int cov = haveCov ? std::clamp(axisCoveragePct, 0, 100) : -1;
  int covGrade = 4;
  if (haveCov) {
    if (cov >= 70) covGrade = 4;
    else if (cov >= 45) covGrade = 3;
    else if (cov >= 25) covGrade = 2;
    else covGrade = 1;
  }

  const int finalGrade = haveCov ? std::min(rmsGrade, covGrade) : rmsGrade;
  double rawScore = haveCov ? (0.55 * rmsScore + 0.45 * static_cast<double>(cov)) : rmsScore;
  int minScore = 5, maxScore = 39;
  const char* gradeStr = "poor";
  std::string hint;
  switch (finalGrade) {
    case 4:
      minScore = 85;
      maxScore = 100;
      gradeStr = "excellent";
      hint = "校准数据质量极佳，多轴覆盖充分，可长期稳定使用";
      break;
    case 3:
      minScore = 65;
      maxScore = 84;
      gradeStr = "good";
      hint = "校准数据质量良好，满足日常与全身追踪使用";
      break;
    case 2:
      minScore = 40;
      maxScore = 64;
      gradeStr = "fair";
      hint = (haveCov && covGrade < rmsGrade)
                 ? "数据质量一般（多轴覆盖偏窄），若大角度转头有晃动建议重校"
                 : "数据质量一般（拟合残差偏高），建议放慢速度重新校准";
      break;
    default:
      minScore = 5;
      maxScore = 39;
      gradeStr = "poor";
      hint = (haveCov && covGrade < rmsGrade)
                 ? "数据质量偏弱（旋转方向偏单一），建议充分抬头/低头/歪头后重校"
                 : "数据质量偏弱（拟合误差较大），建议稳固设备并放慢动作重校";
      break;
  }

  if (outScore) *outScore = std::clamp(static_cast<int>(std::lround(rawScore)), minScore, maxScore);
  if (outGrade) *outGrade = gradeStr;
  if (outHint) *outHint = std::move(hint);
}

}  // namespace

bool SpaceCalibManual::IsIdentity() const {
  return std::abs(xCm) < 1e-6 && std::abs(yCm) < 1e-6 && std::abs(zCm) < 1e-6 &&
         std::abs(yawDeg) < 1e-6 && std::abs(pitchDeg) < 1e-6 && std::abs(rollDeg) < 1e-6 &&
         std::abs(scalePct - 100.0) < 1e-6;
}

void SpaceCalibManual::Clamp() {
  auto clean = [](double v, double def) { return std::isfinite(v) ? v : def; };
  xCm = std::clamp(clean(xCm, 0.0), -500.0, 500.0);
  yCm = std::clamp(clean(yCm, 0.0), -500.0, 500.0);
  zCm = std::clamp(clean(zCm, 0.0), -500.0, 500.0);
  yawDeg = std::clamp(clean(yawDeg, 0.0), -180.0, 180.0);
  pitchDeg = std::clamp(clean(pitchDeg, 0.0), -180.0, 180.0);
  rollDeg = std::clamp(clean(rollDeg, 0.0), -180.0, 180.0);
  scalePct = std::clamp(clean(scalePct, 100.0), 80.0, 120.0);
}

bool SpaceCalibManual::operator==(const SpaceCalibManual& o) const {
  return std::abs(xCm - o.xCm) < 1e-6 && std::abs(yCm - o.yCm) < 1e-6 && std::abs(zCm - o.zCm) < 1e-6 &&
         std::abs(yawDeg - o.yawDeg) < 1e-6 && std::abs(pitchDeg - o.pitchDeg) < 1e-6 &&
         std::abs(rollDeg - o.rollDeg) < 1e-6 && std::abs(scalePct - o.scalePct) < 1e-6;
}

bool SolveSpaceCalibration(const std::vector<CalibSamplePair>& samples,
                           Eigen::Isometry3d* outY,
                           Eigen::Isometry3d* outC,
                           double* outRmsErrorMm,
                           std::string* outError,
                           CalibSolveMetrics* outMetrics) {
  if (outMetrics) *outMetrics = CalibSolveMetrics{};
  const std::size_t n = samples.size();
  if (n < 12) {
    if (outError) *outError = "采样数量不足，请沿多个方向画 8 字旋转设备";
    return false;
  }

  // 1. 旋转解算：A_k * C = Y * B_k => (R_Aj * R_Ai^T) = R_Y * (R_Bj * R_Bi^T) * R_Y^T
  Eigen::Matrix3d cov = Eigen::Matrix3d::Zero();
  int validPairs = 0;
  for (std::size_t i = 0; i < n; ++i) {
    const Eigen::Matrix3d rAiT = samples[i].rawFromRef.linear().transpose();
    const Eigen::Matrix3d rBiT = samples[i].worldFromTarget.linear().transpose();
    for (std::size_t j = i + 1; j < n; ++j) {
      const Eigen::Matrix3d dRA = samples[j].rawFromRef.linear() * rAiT;
      const Eigen::Matrix3d dRB = samples[j].worldFromTarget.linear() * rBiT;

      Eigen::Quaterniond qA(dRA), qB(dRB);
      qA.normalize();
      qB.normalize();
      Eigen::AngleAxisd aaA(qA), aaB(qB);
      const double angA = aaA.angle();
      const double angB = aaB.angle();

      if (angA < kMinPairAngleRad || angA > kMaxPairAngleRad) continue;
      if (angB < kMinPairAngleRad || angB > kMaxPairAngleRad) continue;
      if (std::abs(angA - angB) >= kMaxPairAngleDiffRad) continue;

      const Eigen::Vector3d axisA = aaA.axis();
      const Eigen::Vector3d axisB = aaB.axis();
      if (!axisA.allFinite() || !axisB.allFinite()) continue;

      const double weight = std::sin(0.25 * (angA + angB));
      cov.noalias() += weight * (axisA * axisB.transpose());
      ++validPairs;
    }
  }

  if (validPairs < 6) {
    if (outError) *outError = "有效旋转幅度不足，请沿多个方向画 8 字旋转设备";
    return false;
  }

  Eigen::JacobiSVD<Eigen::Matrix3d> svdRot(cov, Eigen::ComputeFullU | Eigen::ComputeFullV);
  const Eigen::Vector3d sv = svdRot.singularValues();
  const double axisSpreadRatio = (sv(0) > 1e-6) ? (sv(1) / sv(0)) : 0.0;
  if (outMetrics) outMetrics->axisSpreadRatio = axisSpreadRatio;
  if (!(sv(0) > 1e-6) || axisSpreadRatio <= kMinAxisSpreadRatio) {
    if (outError) *outError = "请沿多个方向画 8 字旋转设备";
    return false;
  }

  const Eigen::Matrix3d U = svdRot.matrixU();
  const Eigen::Matrix3d V = svdRot.matrixV();
  Eigen::Matrix3d D = Eigen::Matrix3d::Identity();
  if ((U * V.transpose()).determinant() < 0.0) D(2, 2) = -1.0;
  const Eigen::Matrix3d rY = U * D * V.transpose();

  // 求安装偏移旋转 R_C：R_Ak^T * R_Y * R_Bk 的正交均值
  Eigen::Matrix3d sumRC = Eigen::Matrix3d::Zero();
  for (std::size_t k = 0; k < n; ++k) {
    sumRC.noalias() += samples[k].rawFromRef.linear().transpose() * rY * samples[k].worldFromTarget.linear();
  }
  const Eigen::Matrix3d rC = ProjectToSO3(sumRC);

  // 2. 平移解算：R_Ak * t_C - I * t_Y = R_Y * p_Bk - p_Ak (3N x 6 线性最小二乘)
  Eigen::MatrixXd G(static_cast<Eigen::Index>(3 * n), 6);
  Eigen::VectorXd rhs(static_cast<Eigen::Index>(3 * n));
  for (std::size_t k = 0; k < n; ++k) {
    const auto row = static_cast<Eigen::Index>(3 * k);
    G.block<3, 3>(row, 0) = samples[k].rawFromRef.linear();
    G.block<3, 3>(row, 3) = -Eigen::Matrix3d::Identity();
    rhs.segment<3>(row) = rY * samples[k].worldFromTarget.translation() - samples[k].rawFromRef.translation();
  }

  Eigen::JacobiSVD<Eigen::MatrixXd> svdPos(G, Eigen::ComputeThinU | Eigen::ComputeThinV);
  const auto& gsv = svdPos.singularValues();
  const double posCondRatio = (gsv.size() >= 6 && gsv(0) > 1e-6) ? (gsv(5) / gsv(0)) : 0.0;
  if (outMetrics) outMetrics->posCondRatio = posCondRatio;
  if (gsv.size() < 6 || !(gsv(0) > 1e-6) || posCondRatio < 1e-4) {
    if (outError) *outError = "请沿多个方向画 8 字旋转设备";
    return false;
  }

  const Eigen::VectorXd sol = svdPos.solve(rhs);
  if (!sol.allFinite()) {
    if (outError) *outError = "空间标定矩阵求解数值异常，请重试";
    return false;
  }

  const Eigen::Vector3d tC = sol.segment<3>(0);
  const Eigen::Vector3d tY = sol.segment<3>(3);

  const Eigen::VectorXd residual = G * sol - rhs;
  double sqSum = 0.0;
  for (std::size_t k = 0; k < n; ++k) {
    sqSum += residual.segment<3>(static_cast<Eigen::Index>(3 * k)).squaredNorm();
  }
  const double rmsMm = 1000.0 * std::sqrt(sqSum / static_cast<double>(n));

  if (outY) {
    *outY = Eigen::Isometry3d::Identity();
    outY->linear() = rY;
    outY->translation() = tY;
  }
  if (outC) {
    *outC = Eigen::Isometry3d::Identity();
    outC->linear() = rC;
    outC->translation() = tC;
  }
  if (outRmsErrorMm) *outRmsErrorMm = rmsMm;
  if (outMetrics) {
    outMetrics->rmsErrorMm = rmsMm;
    outMetrics->axisSpreadRatio = axisSpreadRatio;
    outMetrics->posCondRatio = posCondRatio;
    outMetrics->axisCoveragePct = ComputeAxisCoveragePct(axisSpreadRatio, posCondRatio);
    EvaluateCalibrationQuality(rmsMm, outMetrics->axisCoveragePct,
                               &outMetrics->qualityScore, &outMetrics->qualityGrade,
                               &outMetrics->qualityHint);
  }
  if (outError) outError->clear();
  return true;
}

int SpaceCalibrator::SamplesTargetForSpeed(const std::string& speed) {
  if (speed == "fast") return 75;
  if (speed == "slow") return 300;
  return 150;
}

void SpaceCalibrator::ResetContinuousRuntimeState() {
  coastingFrozen_ = false;
  recenterCalmFrames_ = 0;
  recenterFromHmd_ = false;
  recenterCandidateY_ = Eigen::Isometry3d::Identity();
  wasDisconnected_ = false;
  wasCoasting_ = false;
  recoveryReadyAt_ = -1e300;
  hasLastStepPose_ = false;
  lastStepTime_ = -1e300;
  lastHmdRaw_ = Eigen::Isometry3d::Identity();
  lastTargetWorld_ = Eigen::Isometry3d::Identity();
  hasGoodAnchor_ = false;
  lastGoodTime_ = -1e300;
  lastGoodHmdRaw_ = Eigen::Isometry3d::Identity();
  lastGoodTargetWorld_ = Eigen::Isometry3d::Identity();
  hasOutlierCandidate_ = false;
  outlierCandidateY_ = Eigen::Isometry3d::Identity();
  outlierStableSince_ = -1e300;
  hostRecenterPending_ = false;
  hostRecenterUntil_ = -1e300;
  lastContTime_ = -1e300;
  liveOffsetMm_.reset();
}

void SpaceCalibrator::NotifyHostRecenter() {
  hostRecenterPending_ = true;
}

void SpaceCalibrator::LoadFromJson(const json& j) {
  if (!j.is_object()) return;
  auto flag = [&](const char* k, bool def) {
    const auto it = j.find(k);
    return (it != j.end() && it->is_boolean()) ? it->get<bool>() : def;
  };
  auto str = [&](const char* k, const std::string& def) {
    const auto it = j.find(k);
    return (it != j.end() && it->is_string()) ? it->get<std::string>() : def;
  };

  enabled_ = flag("enabled", true);
  autoApply_ = flag("autoApply", true);
  const std::string spd = str("speed", "normal");
  speed_ = (spd == "fast" || spd == "slow") ? spd : "normal";
  refSerial_ = str("refSerial", "hmd");
  targetSerial_ = str("targetSerial", "");
  continuous_ = flag("continuous", false);
  contTrackerSerial_ = str("contTrackerSerial", "");
  hideHeadTracker_ = flag("hideHeadTracker", false);

  mountLearned_ = false;
  mountTrackerSerial_.clear();
  mountC_ = Eigen::Isometry3d::Identity();
  mountRmsErrorMm_ = 0.0;
  mountAxisCoveragePct_ = -1;
  if (j.contains("mount") && j["mount"].is_object()) {
    const auto& m = j["mount"];
    const bool learned = m.value("learned", false);
    const std::string trk = m.value("trackerSerial", std::string());
    Eigen::Isometry3d c;
    if (learned && JsonToIsometry(m, &c)) {
      mountC_ = c;
      mountTrackerSerial_ = trk;
      mountRmsErrorMm_ = m.value("rmsErrorMm", 0.0);
      mountAxisCoveragePct_ = m.value("axisCoveragePct", -1);
      if (!contTrackerSerial_.empty() && trk == contTrackerSerial_) {
        mountLearned_ = true;
      }
    }
  }

  rooms_.clear();
  if (j.contains("rooms") && j["rooms"].is_object()) {
    for (const auto& [roomKey, rj] : j["rooms"].items()) {
      if (!rj.is_object()) continue;
      RoomSlot slot;
      if (rj.contains("manual")) slot.manual = JsonToManual(rj["manual"]);
      if (rj.value("hasY", false) && JsonToIsometry(rj, &slot.y)) {
        slot.hasY = true;
        slot.rmsErrorMm = rj.value("rmsErrorMm", 0.0);
        slot.axisCoveragePct = rj.value("axisCoveragePct", -1);
      }
      rooms_[roomKey] = slot;
    }
  }

  instantAligned_ = false;
  ResetContinuousRuntimeState();
  samples_.clear();
  liveNeedsMultiAxis_ = false;
  liveQualityHint_.clear();
  lastError_.clear();

  if (autoApply_) {
    ApplyRoomSlot(CurrentSlotKey());
  } else {
    hasCalibration_ = false;
    y_ = Eigen::Isometry3d::Identity();
    rmsErrorMm_ = 0.0;
    axisCoveragePct_ = -1;
    manual_ = {};
    state_ = (continuous_ && enabled_ && !contTrackerSerial_.empty())
                 ? (mountLearned_ ? "idle" : "learning_mount")
                 : "idle";
  }
  if (!enabled_) {
    state_ = hasCalibration_ ? "aligned" : "idle";
  }
  dirty_ = false;
}

void SpaceCalibrator::SyncExternalConfig(const json& j) {
  if (!j.is_object()) return;
  auto optBool = [&](const char* k) -> std::optional<bool> {
    const auto it = j.find(k);
    return (it != j.end() && it->is_boolean()) ? std::optional<bool>(it->get<bool>()) : std::nullopt;
  };
  auto optStr = [&](const char* k) -> std::optional<std::string> {
    const auto it = j.find(k);
    return (it != j.end() && it->is_string()) ? std::optional<std::string>(it->get<std::string>()) : std::nullopt;
  };

  if (const auto spd = optStr("speed")) {
    if (*spd == "fast" || *spd == "normal" || *spd == "slow") speed_ = *spd;
  }
  if (const auto ref = optStr("refSerial")) {
    refSerial_ = ref->empty() ? "hmd" : *ref;
  }
  if (const auto tgt = optStr("targetSerial")) {
    targetSerial_ = *tgt;
  }
  if (const auto hide = optBool("hideHeadTracker")) {
    hideHeadTracker_ = *hide;
  }

  // 检查绑头追踪器切换与外部支架数据同步（不破坏当前内存中刚学到的 mountC_）
  const std::string prevContSerial = contTrackerSerial_;
  if (const auto contSer = optStr("contTrackerSerial")) {
    contTrackerSerial_ = *contSer;
  }
  const bool trackerChanged = (contTrackerSerial_ != prevContSerial);
  if (j.contains("mount")) {
    const auto& m = j["mount"];
    if (m.is_null() || (m.is_object() && m.empty())) {
      mountLearned_ = false;
      mountTrackerSerial_.clear();
      mountC_ = Eigen::Isometry3d::Identity();
      mountRmsErrorMm_ = 0.0;
      mountAxisCoveragePct_ = -1;
      instantAligned_ = false;
    } else if (m.is_object()) {
      const bool extLearned = m.value("learned", false);
      const std::string extTrk = m.value("trackerSerial", std::string());
      Eigen::Isometry3d extC;
      if (!mountLearned_ && extLearned && JsonToIsometry(m, &extC)) {
        mountC_ = extC;
        mountTrackerSerial_ = extTrk;
        mountRmsErrorMm_ = m.value("rmsErrorMm", 0.0);
        mountAxisCoveragePct_ = m.value("axisCoveragePct", -1);
        if (!contTrackerSerial_.empty() && extTrk == contTrackerSerial_) {
          mountLearned_ = true;
        }
      }
    }
  }
  if (trackerChanged) {
    if (contTrackerSerial_.empty() || mountTrackerSerial_ != contTrackerSerial_) {
      mountLearned_ = false;
    } else {
      mountLearned_ = true;
    }
    samples_.clear();
    liveNeedsMultiAxis_ = false;
    liveQualityHint_.clear();
    instantAligned_ = false;
    ResetContinuousRuntimeState();
  }

  // 同步房间 manual 与外部清空操作，同时保留内存中已生效/实时平滑的 y_
  if (j.contains("rooms") && j["rooms"].is_object()) {
    const auto& rMap = j["rooms"];
    const std::string curKey = CurrentSlotKey();
    for (const auto& [roomKey, rj] : rMap.items()) {
      if (!rj.is_object()) continue;
      RoomSlot parsed;
      if (rj.contains("manual")) parsed.manual = JsonToManual(rj["manual"]);
      if (rj.value("hasY", false) && JsonToIsometry(rj, &parsed.y)) {
        parsed.hasY = true;
        parsed.rmsErrorMm = rj.value("rmsErrorMm", 0.0);
        parsed.axisCoveragePct = rj.value("axisCoveragePct", -1);
      }
      if (roomKey == curKey) {
        if (rj.contains("manual")) {
          manual_ = parsed.manual;
          rooms_[curKey].manual = manual_;
        }
        if (!hasCalibration_ && parsed.hasY && optBool("autoApply").value_or(autoApply_)) {
          y_ = parsed.y;
          lastSavedY_ = y_;
          rmsErrorMm_ = parsed.rmsErrorMm;
          axisCoveragePct_ = parsed.axisCoveragePct;
          hasCalibration_ = true;
          rooms_[curKey].hasY = true;
          rooms_[curKey].y = y_;
          rooms_[curKey].rmsErrorMm = rmsErrorMm_;
          rooms_[curKey].axisCoveragePct = axisCoveragePct_;
        }
      } else {
        rooms_[roomKey] = parsed;
      }
    }
    // 若外部显式清空了当前房间槽位
    if (rooms_.count(curKey) && !rMap.contains(curKey)) {
      rooms_.erase(curKey);
      hasCalibration_ = false;
      y_ = Eigen::Isometry3d::Identity();
      lastSavedY_ = y_;
      rmsErrorMm_ = 0.0;
      axisCoveragePct_ = -1;
      manual_ = {};
      instantAligned_ = false;
      ResetContinuousRuntimeState();
    }
  }

  if (const auto cont = optBool("continuous")) {
    if (*cont != continuous_) {
      continuous_ = *cont;
      ResetContinuousRuntimeState();
      samples_.clear();
      if (continuous_) {
        instantAligned_ = false;
      }
    }
  }

  const bool nextEnabled = optBool("enabled").value_or(enabled_);
  const bool nextAutoApply = optBool("autoApply").value_or(autoApply_);
  SetEnabled(nextEnabled, nextAutoApply);

  if (enabled_) {
    if (continuous_ && !contTrackerSerial_.empty()) {
      if (state_ != "frozen_coasting") {
        state_ = mountLearned_ ? (hasCalibration_ ? "aligned" : "idle") : "learning_mount";
      }
    } else if (state_ != "sampling" && state_ != "computing") {
      state_ = hasCalibration_ ? "aligned" : "idle";
    }
  }
  dirty_ = false;
}

json SpaceCalibrator::ToJson() const {
  json roomsJson = json::object();
  for (const auto& [key, slot] : rooms_) {
    json rj = json::object();
    rj["hasY"] = slot.hasY;
    if (slot.hasY) {
      const json iso = IsometryToJson(slot.y);
      rj["p"] = iso["p"];
      rj["q"] = iso["q"];
      rj["rmsErrorMm"] = slot.rmsErrorMm;
      if (slot.axisCoveragePct >= 0) rj["axisCoveragePct"] = slot.axisCoveragePct;
    }
    rj["manual"] = ManualToJson(slot.manual);
    roomsJson[key] = std::move(rj);
  }

  json mountJson = IsometryToJson(mountC_);
  mountJson["learned"] = mountLearned_;
  mountJson["trackerSerial"] = mountLearned_ ? contTrackerSerial_ : mountTrackerSerial_;
  if (mountLearned_) {
    mountJson["rmsErrorMm"] = mountRmsErrorMm_;
    if (mountAxisCoveragePct_ >= 0) mountJson["axisCoveragePct"] = mountAxisCoveragePct_;
  }

  return json{
      {"enabled", enabled_},
      {"autoApply", autoApply_},
      {"speed", speed_},
      {"refSerial", refSerial_},
      {"targetSerial", targetSerial_},
      {"continuous", continuous_},
      {"contTrackerSerial", contTrackerSerial_},
      {"hideHeadTracker", hideHeadTracker_},
      {"mount", std::move(mountJson)},
      {"rooms", std::move(roomsJson)},
  };
}

void SpaceCalibrator::SaveToCurrentSlot() {
  const std::string key = CurrentSlotKey();
  if (!hasCalibration_ && manual_.IsIdentity() && !rooms_.count(key)) return;
  RoomSlot& slot = rooms_[key];
  slot.hasY = hasCalibration_;
  slot.y = y_;
  slot.rmsErrorMm = rmsErrorMm_;
  slot.axisCoveragePct = axisCoveragePct_;
  slot.manual = manual_;
  lastSavedY_ = y_;
}

void SpaceCalibrator::ApplyRoomSlot(const std::string& key) {
  const auto it = rooms_.find(key);
  if (it != rooms_.end() && autoApply_) {
    hasCalibration_ = it->second.hasY;
    y_ = it->second.hasY ? it->second.y : Eigen::Isometry3d::Identity();
    lastSavedY_ = y_;
    rmsErrorMm_ = it->second.hasY ? it->second.rmsErrorMm : 0.0;
    axisCoveragePct_ = it->second.hasY ? it->second.axisCoveragePct : -1;
    manual_ = it->second.manual;
  } else {
    hasCalibration_ = false;
    y_ = Eigen::Isometry3d::Identity();
    lastSavedY_ = y_;
    rmsErrorMm_ = 0.0;
    axisCoveragePct_ = -1;
    manual_ = {};
  }

  if (continuous_ && enabled_ && !contTrackerSerial_.empty()) {
    state_ = mountLearned_ ? (hasCalibration_ ? "aligned" : "idle") : "learning_mount";
  } else {
    state_ = hasCalibration_ ? "aligned" : "idle";
  }
}

void SpaceCalibrator::SetRoomId(const std::string& roomId) {
  if (roomId == roomId_) return;
  const std::string oldRoom = roomId_;
  if (hasCalibration_ || !manual_.IsIdentity()) {
    SaveToCurrentSlot();
  }
  roomId_ = roomId;

  // 若此前 roomId 为空并在 default 通用槽中完成了校准，当真实 roomId 就绪且该房间尚无记录时自动关联过去
  if (oldRoom.empty() && !roomId_.empty()) {
    const auto itRoom = rooms_.find(roomId_);
    const auto itDef = rooms_.find("default");
    if (itRoom == rooms_.end() && itDef != rooms_.end() && (itDef->second.hasY || !itDef->second.manual.IsIdentity())) {
      rooms_[roomId_] = itDef->second;
      dirty_ = true;
      return;
    }
    if (state_ != "sampling" && state_ != "computing") {
      ApplyRoomSlot(roomId_);
    }
    return;
  }

  // 切换到新房间：重置瞬时对齐标记，以便持续模式在新房间首帧立即对齐
  instantAligned_ = false;
  ResetContinuousRuntimeState();
  if (state_ != "sampling" && state_ != "computing") {
    ApplyRoomSlot(CurrentSlotKey());
  }
}

bool SpaceCalibrator::StartStatic(const std::string& refSerial, const std::string& targetSerial,
                                  const std::string& speed, std::string* error) {
  if (targetSerial.empty()) {
    if (error) *error = "请选择目标 Lighthouse 设备";
    return false;
  }
  const std::string spd = speed.empty() ? speed_ : speed;
  if (spd != "fast" && spd != "normal" && spd != "slow") {
    if (error) *error = "无效的采样档位: " + spd;
    return false;
  }

  enabled_ = true;
  continuous_ = false;
  ResetContinuousRuntimeState();
  speed_ = spd;
  refSerial_ = refSerial.empty() ? "hmd" : refSerial;
  targetSerial_ = targetSerial;
  samples_.clear();
  liveNeedsMultiAxis_ = false;
  liveQualityHint_.clear();
  lastSampleTime_ = -1e300;
  lastError_.clear();
  state_ = "sampling";
  pendingStartBuzz_ = targetSerial_;
  dirty_ = true;
  return true;
}

void SpaceCalibrator::Cancel() {
  samples_.clear();
  liveNeedsMultiAxis_ = false;
  liveQualityHint_.clear();
  lastError_.clear();
  coastingFrozen_ = false;
  if (continuous_ && enabled_ && !contTrackerSerial_.empty()) {
    state_ = mountLearned_ ? (hasCalibration_ ? "aligned" : "idle") : "learning_mount";
  } else {
    state_ = hasCalibration_ ? "aligned" : "idle";
  }
}

bool SpaceCalibrator::SetContinuous(bool enabled, const std::optional<std::string>& trackerSerial,
                                    const std::optional<bool>& hideTracker, std::string* error) {
  if (hideTracker.has_value()) {
    hideHeadTracker_ = *hideTracker;
  }
  if (trackerSerial.has_value() && *trackerSerial != contTrackerSerial_) {
    contTrackerSerial_ = *trackerSerial;
    // 切换了不同的参考追踪器时，需重新学习支架偏移（除非与已记忆的追踪器一致）
    if (mountTrackerSerial_ != contTrackerSerial_ || contTrackerSerial_.empty()) {
      mountLearned_ = false;
    } else {
      mountLearned_ = true;
    }
    samples_.clear();
    liveNeedsMultiAxis_ = false;
    liveQualityHint_.clear();
    instantAligned_ = false;
  }
  if (enabled && contTrackerSerial_.empty()) {
    if (error) *error = "请选择绑头参考追踪器";
    return false;
  }

  continuous_ = enabled;
  ResetContinuousRuntimeState();
  lastError_.clear();
  samples_.clear();
  liveNeedsMultiAxis_ = false;
  liveQualityHint_.clear();
  lastSampleTime_ = -1e300;

  if (continuous_) {
    enabled_ = true;
    instantAligned_ = false;
    state_ = mountLearned_ ? (hasCalibration_ ? "aligned" : "idle") : "learning_mount";
  } else {
    state_ = hasCalibration_ ? "aligned" : "idle";
  }
  dirty_ = true;
  return true;
}

void SpaceCalibrator::ResetMount() {
  mountLearned_ = false;
  mountTrackerSerial_.clear();
  mountC_ = Eigen::Isometry3d::Identity();
  mountRmsErrorMm_ = 0.0;
  mountAxisCoveragePct_ = -1;
  instantAligned_ = false;
  ResetContinuousRuntimeState();
  samples_.clear();
  liveNeedsMultiAxis_ = false;
  liveQualityHint_.clear();
  lastSampleTime_ = -1e300;
  lastError_.clear();
  if (continuous_ && enabled_ && !contTrackerSerial_.empty()) {
    state_ = "learning_mount";
  }
  dirty_ = true;
}

void SpaceCalibrator::SetManual(const SpaceCalibManual& manual) {
  SpaceCalibManual clamped = manual;
  clamped.Clamp();
  if (clamped == manual_) return;
  manual_ = clamped;
  SaveToCurrentSlot();
  dirty_ = true;
}

void SpaceCalibrator::ResetManual() {
  SpaceCalibManual def;
  if (def == manual_) return;
  manual_ = def;
  SaveToCurrentSlot();
  dirty_ = true;
}

void SpaceCalibrator::SetEnabled(std::optional<bool> enabled, std::optional<bool> autoApply) {
  bool changed = false;
  if (autoApply.has_value() && *autoApply != autoApply_) {
    autoApply_ = *autoApply;
    changed = true;
    if (autoApply_ && !hasCalibration_) {
      ApplyRoomSlot(CurrentSlotKey());
    }
  }
  if (enabled.has_value()) {
    const bool prevEnabled = enabled_;
    if (*enabled != enabled_) {
      enabled_ = *enabled;
      changed = true;
    }
    if (!enabled_) {
      samples_.clear();
      liveNeedsMultiAxis_ = false;
      liveQualityHint_.clear();
      lastError_.clear();
      ResetContinuousRuntimeState();
      pendingStartBuzz_.clear();
      pendingSuccessBuzz_.clear();
      if (state_ == "sampling" || state_ == "computing" || state_ == "learning_mount" || state_ == "frozen_coasting") {
        state_ = hasCalibration_ ? "aligned" : "idle";
      }
    } else if (!prevEnabled) {
      ResetContinuousRuntimeState();
      if (!hasCalibration_ && autoApply_) {
        ApplyRoomSlot(CurrentSlotKey());
      }
      if (continuous_ && !contTrackerSerial_.empty()) {
        instantAligned_ = false;
        state_ = mountLearned_ ? (hasCalibration_ ? "aligned" : "idle") : "learning_mount";
      } else {
        state_ = hasCalibration_ ? "aligned" : "idle";
      }
    }
  }
  if (changed) dirty_ = true;
}

void SpaceCalibrator::ClearCurrentRoom() {
  rooms_.erase(CurrentSlotKey());
  if (roomId_.empty()) {
    rooms_.erase("default");
  }
  hasCalibration_ = false;
  y_ = Eigen::Isometry3d::Identity();
  lastSavedY_ = y_;
  rmsErrorMm_ = 0.0;
  axisCoveragePct_ = -1;
  manual_ = {};
  samples_.clear();
  liveNeedsMultiAxis_ = false;
  liveQualityHint_.clear();
  lastError_.clear();
  instantAligned_ = false;
  ResetContinuousRuntimeState();
  continuous_ = false;
  state_ = "idle";
  dirty_ = true;
}

void SpaceCalibrator::Step(double now,
                           const CalibRefPose* hmd,
                           const std::vector<CalibRefPose>& externalRefs,
                           const std::vector<CalibTargetPose>& targets) {
  if (!enabled_) {
    ResetContinuousRuntimeState();
    return;
  }

  if (hostRecenterPending_) {
    hostRecenterPending_ = false;
    hostRecenterUntil_ = now + 2.5;
  }

  auto findTarget = [&](const std::string& serial) -> const CalibTargetPose* {
    if (serial.empty()) return nullptr;
    for (const auto& t : targets) {
      if (t.serial == serial) return &t;
    }
    return nullptr;
  };

  auto findRef = [&](const std::string& serial) -> const CalibRefPose* {
    if (serial.empty() || serial == "hmd") return hmd;
    if (hmd && !hmd->serial.empty() && hmd->serial == serial) return hmd;
    for (const auto& r : externalRefs) {
      if (r.serial == serial) return &r;
    }
    return nullptr;
  };

  // ---- 模式 1：单次 8 字静态校准采样 ----
  if (!continuous_ && state_ == "sampling") {
    const CalibRefPose* ref = findRef(refSerial_);
    const CalibTargetPose* tgt = findTarget(targetSerial_);
    if (!ref || !ref->connected || !ref->valid || !tgt || !tgt->connected || !tgt->valid) return;
    if (tgt->state != TrackingState::Tracking || tgt->basesSeen < 1) return;
    if (tgt->angularSpeedRad > 8.0 || ref->angularSpeedRad > 8.0) return;
    if (!IsFiniteIsometry(ref->rawFromRef) || !IsFiniteIsometry(tgt->worldFromTarget)) return;
    if (now - lastSampleTime_ < 0.008) return;

    if (!samples_.empty()) {
      const auto& prev = samples_.back();
      const double dRotB = RotationDistanceRad(prev.worldFromTarget.linear(), tgt->worldFromTarget.linear());
      const double dRotA = RotationDistanceRad(prev.rawFromRef.linear(), ref->rawFromRef.linear());
      const double dPosB = (tgt->worldFromTarget.translation() - prev.worldFromTarget.translation()).norm();
      if (dRotB < kStaticMinRotStepRad && dPosB < kStaticMinPosStepM) return;
      if (std::abs(dRotA - dRotB) >= kMaxPairAngleDiffRad) return;
    }

    samples_.push_back({ref->rawFromRef, tgt->worldFromTarget});
    lastSampleTime_ = now;
    if (samples_.size() >= 18) {
      const double spread = ComputeLiveAxisSpreadRatio(samples_);
      liveNeedsMultiAxis_ = (spread >= 0.0 && spread < 0.16);
      liveQualityHint_ = liveNeedsMultiAxis_
                             ? "旋转方向偏单一，请补充抬头、低头与左右歪头动作"
                             : "请沿多个方向缓慢画 8 字旋转设备";
    }

    const int targetCount = SamplesTargetForSpeed(speed_);
    if (static_cast<int>(samples_.size()) >= targetCount) {
      state_ = "computing";
      Eigen::Isometry3d solvedY, solvedC;
      double rmsMm = 0.0;
      std::string err;
      CalibSolveMetrics metrics;
      if (SolveSpaceCalibration(samples_, &solvedY, &solvedC, &rmsMm, &err, &metrics)) {
        y_ = solvedY;
        hasCalibration_ = true;
        rmsErrorMm_ = rmsMm;
        axisCoveragePct_ = metrics.axisCoveragePct;
        liveNeedsMultiAxis_ = false;
        liveQualityHint_.clear();
        state_ = "aligned";
        lastError_.clear();
        pendingSuccessBuzz_ = targetSerial_;
        SaveToCurrentSlot();
        dirty_ = true;
      } else {
        state_ = "error";
        lastError_ = err;
        liveNeedsMultiAxis_ = (metrics.axisSpreadRatio <= 0.16);
        liveQualityHint_ = err;
      }
    }
    return;
  }

  // ---- 模式 2：绑头持续校准 ----
  if (continuous_ && enabled_ && !contTrackerSerial_.empty()) {
    const CalibTargetPose* tgt = findTarget(contTrackerSerial_);
    if (!hmd || !hmd->connected || !hmd->valid || !IsFiniteIsometry(hmd->rawFromRef)) {
      hasLastStepPose_ = false;
      recenterCalmFrames_ = 0;
      recenterFromHmd_ = false;
      liveOffsetMm_.reset();
      return;
    }
    if (!tgt || !tgt->connected) {
      if (instantAligned_) {
        wasDisconnected_ = true;
      }
      hasLastStepPose_ = false;
      coastingFrozen_ = false;
      recenterCalmFrames_ = 0;
      recenterFromHmd_ = false;
      hasOutlierCandidate_ = false;
      liveOffsetMm_.reset();
      state_ = mountLearned_ ? (hasCalibration_ ? "aligned" : "idle") : "learning_mount";
      return;
    }

    // 核心防飘光学门控：必须处于纯光学 Tracking 且至少被 1 个基站照亮；若 Coasting 遮挡或丢光则立即冻结！
    const bool opticalValid = tgt->valid && tgt->state == TrackingState::Tracking &&
                              tgt->basesSeen >= 1 && IsFiniteIsometry(tgt->worldFromTarget);
    if (!opticalValid) {
      if (instantAligned_) {
        if (tgt->state == TrackingState::Uninitialized) {
          wasDisconnected_ = true;
        } else {
          wasCoasting_ = true;
        }
      }
      hasLastStepPose_ = false;
      coastingFrozen_ = true;
      recenterCalmFrames_ = 0;
      recenterFromHmd_ = false;
      hasOutlierCandidate_ = false;
      state_ = "frozen_coasting";
      liveOffsetMm_.reset();
      return;
    }

    coastingFrozen_ = false;
    if (wasDisconnected_ || wasCoasting_) {
      const double warmupSec = wasDisconnected_ ? kReconnectWarmupSec : kCoastingWarmupSec;
      recoveryReadyAt_ = std::max(recoveryReadyAt_, now + warmupSec);
      wasDisconnected_ = false;
      wasCoasting_ = false;
      hasLastStepPose_ = false;
      recenterCalmFrames_ = 0;
      recenterFromHmd_ = false;
      hasOutlierCandidate_ = false;
    }

    const bool calmMotion = tgt->angularSpeedRad < kMaxAngularSpeedRad &&
                            hmd->angularSpeedRad < kMaxAngularSpeedRad;

    if (!mountLearned_) {
      state_ = "learning_mount";
      liveOffsetMm_.reset();
      if (!calmMotion || now - lastSampleTime_ < 0.01) return;

      if (!samples_.empty()) {
        const auto& prev = samples_.back();
        const double dRotB = RotationDistanceRad(prev.worldFromTarget.linear(), tgt->worldFromTarget.linear());
        const double dRotA = RotationDistanceRad(prev.rawFromRef.linear(), hmd->rawFromRef.linear());
        if (dRotB < kMountMinRotStepRad) return;
        if (std::abs(dRotA - dRotB) >= kMaxPairAngleDiffRad) return;
      }

      if (samples_.size() >= kMountMaxWindow) {
        samples_.erase(samples_.begin());
      }
      samples_.push_back({hmd->rawFromRef, tgt->worldFromTarget});
      lastSampleTime_ = now;
      if (samples_.size() >= 18) {
        const double spread = ComputeLiveAxisSpreadRatio(samples_);
        liveNeedsMultiAxis_ = (spread >= 0.0 && spread < 0.16);
        liveQualityHint_ = liveNeedsMultiAxis_
                               ? "旋转方向偏单一，请补充抬头、低头与左右歪头动作"
                               : "请缓慢多方向转头以学习支架偏移";
      }

      // 收集满目标样本数（60 帧，处于 45..100 区间）后尝试自动解算支架偏移 C 与房间变换 Y
      if (static_cast<int>(samples_.size()) >= kMountLearnTarget) {
        Eigen::Isometry3d solvedY, solvedC;
        double rmsMm = 0.0;
        std::string err;
        CalibSolveMetrics metrics;
        const bool solved = SolveSpaceCalibration(samples_, &solvedY, &solvedC, &rmsMm, &err, &metrics);
        if (solved && rmsMm < 60.0) {
          mountC_ = solvedC;
          mountTrackerSerial_ = contTrackerSerial_;
          mountRmsErrorMm_ = rmsMm;
          mountAxisCoveragePct_ = metrics.axisCoveragePct;
          mountLearned_ = true;
          y_ = solvedY;
          hasCalibration_ = true;
          instantAligned_ = true;
          rmsErrorMm_ = rmsMm;
          axisCoveragePct_ = metrics.axisCoveragePct;
          liveNeedsMultiAxis_ = false;
          liveQualityHint_.clear();
          ResetContinuousRuntimeState();
          lastContTime_ = now;
          hasLastStepPose_ = true;
          lastStepTime_ = now;
          lastHmdRaw_ = hmd->rawFromRef;
          lastTargetWorld_ = tgt->worldFromTarget;
          hasGoodAnchor_ = true;
          lastGoodTime_ = now;
          lastGoodHmdRaw_ = hmd->rawFromRef;
          lastGoodTargetWorld_ = tgt->worldFromTarget;
          liveOffsetMm_ = 0.0;
          state_ = "aligned";
          lastError_.clear();
          samples_.clear();
          SaveToCurrentSlot();
          lastAutoSaveTime_ = now;
          dirty_ = true;
        } else if (!solved) {
          liveNeedsMultiAxis_ = (metrics.axisSpreadRatio <= 0.16 || metrics.posCondRatio < 0.02);
          liveQualityHint_ = liveNeedsMultiAxis_
                                 ? "旋转方向偏单一，请补充抬头、低头与左右歪头动作"
                                 : "姿态变化不足，请多方向缓慢转头完成学习";
        } else {
          liveNeedsMultiAxis_ = false;
          liveQualityHint_ = "拟合误差偏大，请放慢速度并确保追踪器固定稳固";
        }
      }
      return;
    }

    // mountLearned == true：支架偏移已知
    state_ = "aligned";

    // 瞬时理想变换：A_t * C = Y_inst * B_t  =>  Y_inst = A_t * C * B_t^-1
    const Eigen::Isometry3d expectedTargetInRaw = hmd->rawFromRef * mountC_;
    const Eigen::Isometry3d yInst = expectedTargetInRaw * tgt->worldFromTarget.inverse();
    if (!IsFiniteIsometry(yInst)) return;

    auto recordStepPose = [&]() {
      hasLastStepPose_ = true;
      lastStepTime_ = now;
      lastHmdRaw_ = hmd->rawFromRef;
      lastTargetWorld_ = tgt->worldFromTarget;
    };
    auto recordGoodAnchor = [&]() {
      hasGoodAnchor_ = true;
      lastGoodTime_ = now;
      lastGoodHmdRaw_ = hmd->rawFromRef;
      lastGoodTargetWorld_ = tgt->worldFromTarget;
    };

    // 断连重连（BOOTSTRAPPED -> CALIBRATED）或遮挡恢复后的光学热身门控：冻结 y_ 等待光学位姿彻底稳定
    if (instantAligned_ && hasCalibration_ && now < recoveryReadyAt_) {
      lastContTime_ = now;
      recordStepPose();
      const Eigen::Vector3d currentMapped = (y_ * tgt->worldFromTarget).translation();
      liveOffsetMm_ = (expectedTargetInRaw.translation() - currentMapped).norm() * 1000.0;
      return;
    }

    if (!calmMotion) {
      recenterCalmFrames_ = 0;
      recenterFromHmd_ = false;
      hasOutlierCandidate_ = false;
      recordStepPose();
      return;
    }

    if (!instantAligned_ || !hasCalibration_) {
      // 开机 0 秒瞬时对齐！第 1 帧有效光学数据即刻精确恢复
      y_ = yInst;
      hasCalibration_ = true;
      instantAligned_ = true;
      recenterCalmFrames_ = 0;
      recenterFromHmd_ = false;
      hasOutlierCandidate_ = false;
      lastContTime_ = now;
      recordStepPose();
      recordGoodAnchor();
      liveOffsetMm_ = 0.0;
      SaveToCurrentSlot();
      lastAutoSaveTime_ = now;
      dirty_ = true;
      return;
    }

    const bool haveRecentStep = hasLastStepPose_ && (now - lastStepTime_ >= 1e-4) && (now - lastStepTime_ <= 0.5);
    const double stepRotA =
        haveRecentStep ? RotationDistanceRad(lastHmdRaw_.linear(), hmd->rawFromRef.linear()) : 0.0;
    const double stepRotB =
        haveRecentStep ? RotationDistanceRad(lastTargetWorld_.linear(), tgt->worldFromTarget.linear()) : 0.0;
    const double stepPosB =
        haveRecentStep ? (tgt->worldFromTarget.translation() - lastTargetWorld_.translation()).norm() : 0.0;

    // 区分“头显重置中心”与“绑头追踪器光学野值/反射跳变”：
    //  - 仅在头顶当前真实位置 pB 处评估偏移（杜绝距原点 4~5m 时微小转头相位差被放大为数百毫米原点平移假象）；
    //  - 仅当头显自身位姿发生阶跃（或收到宿主重置中心事件）且头顶 TK 连续平稳时，确认 3 帧后 0 秒瞬时吸附；
    //  - 若头显平滑而头顶 TK / yInst 突跳（> 150mm 或 > 12°），判定为光学反射/异常跳变并严格冻结 y_，拒绝带飞全身！
    const Eigen::Vector3d pB = tgt->worldFromTarget.translation();
    const double instHeadOffsetMm =
        (expectedTargetInRaw.translation() - (y_ * pB)).norm() * 1000.0;
    const double instRotDiffRad = RotationDistanceRad(y_.linear(), yInst.linear());
    const bool isRecenterMagnitude = (instHeadOffsetMm > kRecenterJumpMm) ||
                                     (instRotDiffRad > kRecenterJumpDeg * kDegToRad);
    const bool isOutlierMagnitude = isRecenterMagnitude ||
                                    (instHeadOffsetMm > kOutlierFreezeMm) ||
                                    (instRotDiffRad > kOutlierFreezeDeg * kDegToRad);
    if (isOutlierMagnitude) {
      const bool hostSignaledRecenter = (now <= hostRecenterUntil_);
      bool hmdStepDetected = false;
      if (hasGoodAnchor_ && (now - lastGoodTime_ <= 1.0)) {
        const double hmdAnchorPos = (hmd->rawFromRef.translation() - lastGoodHmdRaw_.translation()).norm();
        const double hmdAnchorRot = RotationDistanceRad(lastGoodHmdRaw_.linear(), hmd->rawFromRef.linear());
        const double tkAnchorPos = (tgt->worldFromTarget.translation() - lastGoodTargetWorld_.translation()).norm();
        const double tkAnchorRot = RotationDistanceRad(lastGoodTargetWorld_.linear(), tgt->worldFromTarget.linear());
        const bool hmdJumped = hostSignaledRecenter
                                   ? ((hmdAnchorPos > 0.20) || (hmdAnchorRot > 15.0 * kDegToRad))
                                   : ((hmdAnchorPos > 0.25) || (hmdAnchorRot > 20.0 * kDegToRad));
        const bool tkStayedContinuous = hostSignaledRecenter
                                            ? ((tkAnchorPos < 0.20) && (tkAnchorRot < 20.0 * kDegToRad))
                                            : ((tkAnchorPos < 0.10) && (tkAnchorRot < 10.0 * kDegToRad));
        hmdStepDetected = hmdJumped && tkStayedContinuous;
      }

      if (recenterFromHmd_ || (isRecenterMagnitude && (hostSignaledRecenter || hmdStepDetected)) ||
          (hostSignaledRecenter && hmdStepDetected)) {
        if (!recenterFromHmd_) {
          recenterFromHmd_ = true;
          recenterCandidateY_ = yInst;
          recenterCalmFrames_ = 1;
        } else {
          const double candPosMm = ((yInst * pB) - (recenterCandidateY_ * pB)).norm() * 1000.0;
          const double candRotDeg = RotationDistanceRad(recenterCandidateY_.linear(), yInst.linear()) / kDegToRad;
          const bool tkStepCalm = !haveRecentStep || (stepPosB < 0.12 && stepRotB < 12.0 * kDegToRad);
          if (candPosMm < 35.0 && candRotDeg < 3.5 && tkStepCalm) {
            ++recenterCalmFrames_;
          } else {
            recenterCandidateY_ = yInst;
            recenterCalmFrames_ = 1;
          }
        }
        hasOutlierCandidate_ = false;
        if (recenterCalmFrames_ >= kRecenterConfirmFrames) {
          y_ = yInst;
          recenterCalmFrames_ = 0;
          recenterFromHmd_ = false;
          hostRecenterUntil_ = -1e300;
          lastContTime_ = now;
          recordStepPose();
          recordGoodAnchor();
          liveOffsetMm_ = 0.0;
          SaveToCurrentSlot();
          lastAutoSaveTime_ = now;
          dirty_ = true;
          return;
        }
        lastContTime_ = now;
        recordStepPose();
        liveOffsetMm_ = instHeadOffsetMm;
        return;
      }

      recenterCalmFrames_ = 0;
      recenterFromHmd_ = false;
      const bool rigidStepOk =
          !haveRecentStep || (std::abs(stepRotA - stepRotB) < 5.0 * kDegToRad && stepPosB < 0.10);
      if (!hasOutlierCandidate_) {
        hasOutlierCandidate_ = true;
        outlierCandidateY_ = yInst;
        outlierStableSince_ = now;
      } else {
        const double candPosMm = ((yInst * pB) - (outlierCandidateY_ * pB)).norm() * 1000.0;
        const double candRotDeg = RotationDistanceRad(outlierCandidateY_.linear(), yInst.linear()) / kDegToRad;
        if (!rigidStepOk || candPosMm > 30.0 || candRotDeg > 3.0) {
          outlierCandidateY_ = yInst;
          outlierStableSince_ = now;
        } else {
          const double holdNeedSec = (hasGoodAnchor_ && (outlierStableSince_ - lastGoodTime_) <= 1.5)
                                         ? kOutlierConfirmSec
                                         : kPostOutageConfirmSec;
          if (now - outlierStableSince_ >= holdNeedSec) {
            y_ = yInst;
            hasOutlierCandidate_ = false;
            lastContTime_ = now;
            recordStepPose();
            recordGoodAnchor();
            liveOffsetMm_ = 0.0;
            SaveToCurrentSlot();
            lastAutoSaveTime_ = now;
            dirty_ = true;
            return;
          }
        }
      }
      lastContTime_ = now;
      recordStepPose();
      liveOffsetMm_ = instHeadOffsetMm;
      return;
    }

    recenterCalmFrames_ = 0;
    recenterFromHmd_ = false;
    hasOutlierCandidate_ = false;

    // 刚体运动一致性门控：头显与头顶追踪器刚性绑定，单步旋转角增量不一致（如遮挡前夕扭曲）时跳过更新；
    // 若上一帧曾因单帧野值跳变污染 lastHmdRaw_ 而本帧已回到与 y_ 紧密吻合态，仍需刷新可靠锚点供后续重置中心比对。
    if (haveRecentStep && std::abs(stepRotA - stepRotB) > kMaxRigidRotMismatchDeg * kDegToRad) {
      lastContTime_ = now;
      recordStepPose();
      if (instHeadOffsetMm < 25.0 && instRotDiffRad < 2.5 * kDegToRad) {
        recordGoodAnchor();
      }
      const Eigen::Vector3d currentMapped = (y_ * pB);
      liveOffsetMm_ = (expectedTargetInRaw.translation() - currentMapped).norm() * 1000.0;
      return;
    }

    const double dt = (lastContTime_ > -1e200) ? std::clamp(now - lastContTime_, 0.0, 0.25) : 0.0;
    const double stepDt = haveRecentStep ? (now - lastStepTime_) : 0.0;
    const double linSpeedB = (stepDt >= 0.005) ? (stepPosB / stepDt) : 0.0;
    const double maxAngSpeed = std::max(tgt->angularSpeedRad, hmd->angularSpeedRad);
    const double angWeight = 1.0 - std::clamp((maxAngSpeed - kSteadyFullWeightAngRad) /
                                                  (kSteadyZeroWeightAngRad - kSteadyFullWeightAngRad),
                                              0.0, 1.0);
    const double linWeight = 1.0 - std::clamp((linSpeedB - kSteadyFullWeightLinMps) /
                                                  (kSteadyZeroWeightLinMps - kSteadyFullWeightLinMps),
                                              0.0, 1.0);
    const double motionWeight = angWeight * linWeight;
    lastContTime_ = now;
    if (dt > 0.0 && motionWeight > 0.0) {
      const double effDt = dt * motionWeight;
      Eigen::Quaterniond qCur(y_.linear());
      Eigen::Quaterniond qTarget(yInst.linear());
      qCur.normalize();
      qTarget.normalize();

      // 左乘世界旋转残差并绕宿主重力 +Y 轴做 Swing-Twist 分解（水平 Yaw 与俯仰/横滚 Tilt 分轴阻尼）
      Eigen::Quaterniond qDelta = (qTarget * qCur.conjugate()).normalized();
      if (qDelta.w() < 0.0) qDelta.coeffs() = -qDelta.coeffs();

      Eigen::Quaterniond qYaw = Eigen::Quaterniond::Identity();
      const double twistNorm = std::hypot(qDelta.w(), qDelta.y());
      if (twistNorm > 1e-9) {
        qYaw = Eigen::Quaterniond(qDelta.w() / twistNorm, 0.0, qDelta.y() / twistNorm, 0.0);
        if (qYaw.w() < 0.0) qYaw.coeffs() = -qYaw.coeffs();
      }
      Eigen::Quaterniond qTilt = (qDelta * qYaw.conjugate()).normalized();
      if (qTilt.w() < 0.0) qTilt.coeffs() = -qTilt.coeffs();

      const double alphaYaw = 1.0 - std::exp(-effDt / kContinuousTauSec);
      const double alphaTilt = 1.0 - std::exp(-effDt / kContinuousTiltTauSec);

      const double rawYawAngle = 2.0 * std::atan2(std::abs(qYaw.y()), qYaw.w());
      const double clampedYawAngle = std::min(rawYawAngle, kMaxStepYawDeg * kDegToRad);
      const Eigen::Vector3d yawAxis(0.0, qYaw.y() >= 0.0 ? 1.0 : -1.0, 0.0);
      const Eigen::Quaterniond qYawStep(Eigen::AngleAxisd(alphaYaw * clampedYawAngle, yawAxis));

      const double tiltVecNorm = qTilt.vec().norm();
      const Eigen::Vector3d tiltAxis =
          (tiltVecNorm > 1e-12) ? Eigen::Vector3d(qTilt.vec() / tiltVecNorm) : Eigen::Vector3d(1.0, 0.0, 0.0);
      const double rawTiltAngle = 2.0 * std::atan2(tiltVecNorm, qTilt.w());
      const double clampedTiltAngle = (rawTiltAngle > kMaxTiltSpikeDeg * kDegToRad)
                                          ? 0.0
                                          : std::min(rawTiltAngle, kMaxStepTiltDeg * kDegToRad);
      const Eigen::Quaterniond qTiltStep(Eigen::AngleAxisd(alphaTilt * clampedTiltAngle, tiltAxis));

      const Eigen::Quaterniond qNext = (qTiltStep * qYawStep * qCur).normalized();

      // 围绕当前绑头追踪器中心平滑过渡平移（带单步创新度限幅，防止瞬态毛刺拉偏全身），消除远原点旋转杠杆效应
      const Eigen::Vector3d mappedCur = y_ * pB;
      const Eigen::Vector3d mappedTarget = yInst * pB;
      Eigen::Vector3d deltaPos = mappedTarget - mappedCur;
      const double deltaPosNorm = deltaPos.norm();
      if (deltaPosNorm > kMaxStepPosM) {
        deltaPos *= (kMaxStepPosM / deltaPosNorm);
      }
      const Eigen::Vector3d mappedNext = mappedCur + alphaYaw * deltaPos;

      y_.linear() = qNext.toRotationMatrix();
      y_.translation() = mappedNext - y_.linear() * pB;
    }

    recordStepPose();
    recordGoodAnchor();

    const Eigen::Vector3d currentMapped = (y_ * pB);
    liveOffsetMm_ = (expectedTargetInRaw.translation() - currentMapped).norm() * 1000.0;

    // 周期性节流写盘（每 30s 且头部局部修正超过 5mm 或旋转超过 0.5° 时才保存，避免频繁磁盘写入）
    if (now - lastAutoSaveTime_ >= 30.0) {
      const double posMoved = ((y_ * pB) - (lastSavedY_ * pB)).norm();
      const double rotMoved = RotationDistanceRad(y_.linear(), lastSavedY_.linear());
      if (posMoved > 0.005 || rotMoved > 0.5 * kDegToRad) {
        SaveToCurrentSlot();
        lastAutoSaveTime_ = now;
        dirty_ = true;
      }
    }
  }
}

bool SpaceCalibrator::Active() const {
  return enabled_ && (hasCalibration_ || !manual_.IsIdentity());
}

Eigen::Isometry3d SpaceCalibrator::ApplyManualTransform(const Eigen::Isometry3d& baseY, const SpaceCalibManual& m) {
  const Eigen::AngleAxisd rYaw(m.yawDeg * kDegToRad, Eigen::Vector3d::UnitY());
  const Eigen::AngleAxisd rPitch(m.pitchDeg * kDegToRad, Eigen::Vector3d::UnitX());
  const Eigen::AngleAxisd rRoll(m.rollDeg * kDegToRad, Eigen::Vector3d::UnitZ());
  const Eigen::Matrix3d rManual = (rYaw * rPitch * rRoll).toRotationMatrix();
  const Eigen::Vector3d tManual(m.xCm * 0.01, m.yCm * 0.01, m.zCm * 0.01);

  Eigen::Isometry3d out = Eigen::Isometry3d::Identity();
  out.linear() = rManual * baseY.linear();
  out.translation() = rManual * baseY.translation() + tManual;
  return out;
}

Eigen::Isometry3d SpaceCalibrator::EffectiveRawFromWorld(const Eigen::Isometry3d& fallbackRawFromWorld) const {
  if (!Active()) return fallbackRawFromWorld;
  const Eigen::Isometry3d& base = hasCalibration_ ? y_ : fallbackRawFromWorld;
  if (manual_.IsIdentity()) return base;
  return ApplyManualTransform(base, manual_);
}

double SpaceCalibrator::EffectiveScale() const {
  if (!Active()) return 1.0;
  return std::clamp(manual_.scalePct, 80.0, 120.0) / 100.0;
}

bool SpaceCalibrator::ShouldHideTracker(const std::string& serial) const {
  return enabled_ && continuous_ && hideHeadTracker_ && !contTrackerSerial_.empty() && serial == contTrackerSerial_;
}

bool SpaceCalibrator::IsProtectedHeadTracker(const std::string& serial) const {
  return enabled_ && continuous_ && !contTrackerSerial_.empty() && serial == contTrackerSerial_;
}

bool SpaceCalibrator::TakeDirty() {
  const bool d = dirty_;
  dirty_ = false;
  return d;
}

std::string SpaceCalibrator::TakeStartBuzzSerial() {
  std::string out;
  out.swap(pendingStartBuzz_);
  return out;
}

std::string SpaceCalibrator::TakeSuccessBuzzSerial() {
  std::string out;
  out.swap(pendingSuccessBuzz_);
  return out;
}

SpaceCalibTelemetry SpaceCalibrator::Telemetry() const {
  SpaceCalibTelemetry t;
  t.enabled = enabled_;
  t.active = Active();
  t.mode = continuous_ ? "continuous" : "static";
  t.state = state_;
  t.speed = speed_;
  t.refSerial = refSerial_;
  t.targetSerial = targetSerial_;
  t.continuous = continuous_;
  t.contTrackerSerial = contTrackerSerial_;
  t.hideHeadTracker = hideHeadTracker_;
  t.mountLearned = mountLearned_;
  t.coastingFrozen = coastingFrozen_;

  if (!continuous_) {
    t.samplesTarget = SamplesTargetForSpeed(speed_);
    t.samplesCollected = (state_ == "aligned" && samples_.empty()) ? t.samplesTarget : static_cast<int>(samples_.size());
  } else {
    t.samplesTarget = kMountLearnTarget;
    t.samplesCollected = mountLearned_ ? kMountLearnTarget : static_cast<int>(samples_.size());
  }
  t.progress = t.samplesTarget > 0
                   ? std::clamp(static_cast<double>(t.samplesCollected) / static_cast<double>(t.samplesTarget), 0.0, 1.0)
                   : 0.0;
  if (t.state == "aligned") t.progress = 1.0;

  const bool useMountQuality = continuous_ && mountLearned_ &&
                               (mountAxisCoveragePct_ >= 0 || mountRmsErrorMm_ > 1e-9);
  const double effectiveRms = useMountQuality ? mountRmsErrorMm_ : rmsErrorMm_;
  const int effectiveCov = useMountQuality ? mountAxisCoveragePct_ : axisCoveragePct_;

  t.rmsErrorMm = effectiveRms;
  t.liveOffsetMm = liveOffsetMm_;
  t.roomId = roomId_;
  t.autoApply = autoApply_;
  t.manual = manual_;
  t.lastError = lastError_;

  if (state_ == "sampling" || state_ == "learning_mount") {
    t.needsMultiAxisHint = liveNeedsMultiAxis_;
    t.qualityGrade = "none";
    t.qualityScore = 0;
    t.axisCoveragePct = -1;
    t.qualityHint = !liveQualityHint_.empty()
                        ? liveQualityHint_
                        : (state_ == "learning_mount"
                               ? "请缓慢多方向转头以学习支架偏移"
                               : "请沿多个方向缓慢画 8 字旋转设备");
  } else if (hasCalibration_ || useMountQuality) {
    t.axisCoveragePct = effectiveCov;
    EvaluateCalibrationQuality(effectiveRms, effectiveCov, &t.qualityScore, &t.qualityGrade, &t.qualityHint);
    if (state_ == "frozen_coasting") {
      t.qualityHint = "绑头追踪器暂时遮挡，已冻结防飘，恢复可见后自动继续";
    }
  } else if (state_ == "error" && !liveQualityHint_.empty()) {
    t.needsMultiAxisHint = liveNeedsMultiAxis_;
    t.qualityHint = liveQualityHint_;
  }
  return t;
}

json SpaceCalibrator::TelemetryToJson(const SpaceCalibTelemetry& t) {
  return json{
      {"enabled", t.enabled},
      {"active", t.active},
      {"mode", t.mode},
      {"state", t.state},
      {"speed", t.speed},
      {"refSerial", t.refSerial},
      {"targetSerial", t.targetSerial},
      {"continuous", t.continuous},
      {"contTrackerSerial", t.contTrackerSerial},
      {"hideHeadTracker", t.hideHeadTracker},
      {"mountLearned", t.mountLearned},
      {"coastingFrozen", t.coastingFrozen},
      {"progress", t.progress},
      {"samplesCollected", t.samplesCollected},
      {"samplesTarget", t.samplesTarget},
      {"rmsErrorMm", t.rmsErrorMm},
      {"liveOffsetMm", t.liveOffsetMm ? json(*t.liveOffsetMm) : json(nullptr)},
      {"axisCoveragePct", t.axisCoveragePct},
      {"qualityScore", t.qualityScore},
      {"qualityGrade", t.qualityGrade},
      {"qualityHint", t.qualityHint},
      {"needsMultiAxisHint", t.needsMultiAxisHint},
      {"roomId", t.roomId},
      {"autoApply", t.autoApply},
      {"manual", ManualToJson(t.manual)},
      {"lastError", t.lastError},
  };
}

}  // namespace lh::openvr
