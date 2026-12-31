#include "openvr/space_calibrator.hpp"

#include <Eigen/Dense>
#include <Eigen/SVD>

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <limits>

namespace lh::openvr {
namespace {

using json = nlohmann::json;

constexpr double kDegToRad = 0.017453292519943295;
constexpr double kMinPairAngleRad = 12.0 * kDegToRad;
constexpr double kMaxPairAngleRad = 150.0 * kDegToRad;
constexpr double kMaxPairAngleDiffRad = 8.0 * kDegToRad;
constexpr double kMinAxisSpreadRatio = 0.10;
constexpr double kMinPosCondRatio = 0.025;

// 采样增量门限：强制要求有效旋转增量，禁止纯平移绕过旋转门控导致 t_C/t_Y 病态放大
constexpr double kStaticMinRotStepRad = 2.0 * kDegToRad;
constexpr double kStaticMinRefRotStepRad = 0.8 * kDegToRad;
constexpr double kMountMinRotStepRad = 1.8 * kDegToRad;
constexpr std::size_t kMountMaxWindow = 100;
constexpr std::size_t kMaxRawStreamSize = 3000;
constexpr double kRawStreamMaxAgeSec = 35.0;
constexpr double kMaxTimeSyncSec = 0.080;
constexpr double kMaxStreamInterpGapSec = 0.15;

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
constexpr double kContinuousCorrectionIntervalSec = 0.100;
constexpr double kContinuousCorrectionMaxGapSec = 0.075;
constexpr double kContinuousCorrectionMaxPositionDeltaM = 0.020;
constexpr double kContinuousCorrectionMaxAngleDeltaRad = 2.0 * kDegToRad;

bool IsFiniteIsometry(const Eigen::Isometry3d& iso) {
  return iso.matrix().allFinite();
}

bool JsonBool(const json& j, const char* k, bool def) {
  if (!j.is_object()) return def;
  const auto it = j.find(k);
  return (it != j.end() && it->is_boolean()) ? it->get<bool>() : def;
}

std::string JsonString(const json& j, const char* k, const std::string& def = {}) {
  if (!j.is_object()) return def;
  const auto it = j.find(k);
  return (it != j.end() && it->is_string()) ? it->get<std::string>() : def;
}

double JsonDouble(const json& j, const char* k, double def) {
  if (!j.is_object()) return def;
  const auto it = j.find(k);
  if (it == j.end() || !it->is_number()) return def;
  const double v = it->get<double>();
  return std::isfinite(v) ? v : def;
}

int JsonInt(const json& j, const char* k, int def) {
  if (!j.is_object()) return def;
  const auto it = j.find(k);
  if (it == j.end() || !it->is_number()) return def;
  const double v = it->get<double>();
  if (!std::isfinite(v) || v < static_cast<double>(std::numeric_limits<int>::min()) ||
      v > static_cast<double>(std::numeric_limits<int>::max())) {
    return def;
  }
  return static_cast<int>(std::lround(v));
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

Eigen::Matrix3d Skew(const Eigen::Vector3d& v) {
  Eigen::Matrix3d m;
  m << 0.0, -v.z(), v.y(),
       v.z(), 0.0, -v.x(),
      -v.y(), v.x(), 0.0;
  return m;
}

Eigen::Matrix3d ExpSO3(const Eigen::Vector3d& w) {
  const double theta = w.norm();
  if (theta < 1e-12) return Eigen::Matrix3d::Identity();
  return Eigen::AngleAxisd(theta, w / theta).toRotationMatrix();
}

Eigen::Vector3d LogSO3(const Eigen::Matrix3d& r) {
  Eigen::Quaterniond q(r);
  if (q.squaredNorm() < 1e-12) return Eigen::Vector3d::Zero();
  q.normalize();
  if (q.w() < 0.0) q.coeffs() = -q.coeffs();
  const double vNorm = q.vec().norm();
  if (vNorm < 1e-12) return Eigen::Vector3d::Zero();
  const double angle = 2.0 * std::atan2(vNorm, q.w());
  return (angle / vNorm) * q.vec();
}

Eigen::Isometry3d InterpolateIsometry(const Eigen::Isometry3d& a, const Eigen::Isometry3d& b, double u) {
  const double t = std::clamp(u, 0.0, 1.0);
  Eigen::Quaterniond qa(a.linear()), qb(b.linear());
  qa.normalize();
  qb.normalize();
  Eigen::Isometry3d out = Eigen::Isometry3d::Identity();
  out.linear() = qa.slerp(t, qb).toRotationMatrix();
  out.translation() = (1.0 - t) * a.translation() + t * b.translation();
  return out;
}

bool SampleStreamTargetAt(const std::vector<CalibSamplePair>& stream, double tQuery, Eigen::Isometry3d* out) {
  if (stream.size() < 2) return false;
  if (tQuery < stream.front().timestamp || tQuery > stream.back().timestamp) return false;
  auto it = std::lower_bound(stream.begin(), stream.end(), tQuery,
                             [](const CalibSamplePair& s, double t) { return s.timestamp < t; });
  if (it == stream.begin()) {
    *out = it->worldFromTarget;
    return true;
  }
  if (it == stream.end()) {
    *out = stream.back().worldFromTarget;
    return true;
  }
  const auto& s1 = *it;
  const auto& s0 = *(it - 1);
  const double span = s1.timestamp - s0.timestamp;
  if (!(span >= 0.0) || span > kMaxStreamInterpGapSec) return false;
  const double u = (span > 1e-9) ? ((tQuery - s0.timestamp) / span) : 0.0;
  *out = InterpolateIsometry(s0.worldFromTarget, s1.worldFromTarget, u);
  return IsFiniteIsometry(*out);
}

double MedianOf(std::vector<double> vals) {
  if (vals.empty()) return 0.0;
  const std::size_t mid = vals.size() / 2;
  std::nth_element(vals.begin(), vals.begin() + static_cast<std::ptrdiff_t>(mid), vals.end());
  return vals[mid];
}

void AppendRawStreamFrame(std::vector<CalibSamplePair>& stream, const CalibSamplePair& frame) {
  if (!stream.empty() && frame.timestamp <= stream.back().timestamp + 1e-6) return;
  stream.push_back(frame);
  const double cutoff = frame.timestamp - kRawStreamMaxAgeSec;
  std::size_t drop = 0;
  while (drop < stream.size() && (stream[drop].timestamp < cutoff || (stream.size() - drop) > kMaxRawStreamSize)) {
    ++drop;
  }
  if (drop > 0) {
    stream.erase(stream.begin(), stream.begin() + static_cast<std::ptrdiff_t>(drop));
  }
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
    if (outError) *outError = "采样数量不足，请缓慢多方向转动（立体 8 字 / 上下俯仰与翻滚）";
    return false;
  }

  // 1. 旋转解算：A_k * C = Y * B_k => (R_Aj * R_Ai^T) = R_Y * (R_Bj * R_Bi^T) * R_Y^T
  // 样本数较多时均匀子采样至 ~120 帧构造旋转配对（避免 O(N^2) 过大），后续全量样本参与精化。
  std::vector<std::size_t> pairIdx;
  constexpr std::size_t kMaxRotPairSamples = 120;
  if (n <= kMaxRotPairSamples) {
    pairIdx.resize(n);
    for (std::size_t i = 0; i < n; ++i) pairIdx[i] = i;
  } else {
    pairIdx.reserve(kMaxRotPairSamples);
    for (std::size_t k = 0; k < kMaxRotPairSamples; ++k) {
      pairIdx.push_back((k * (n - 1)) / (kMaxRotPairSamples - 1));
    }
  }

  struct RotPair {
    double weight = 0.0;
    Eigen::Vector3d axisA = Eigen::Vector3d::Zero();
    Eigen::Vector3d axisB = Eigen::Vector3d::Zero();
  };
  std::vector<RotPair> rotPairs;
  rotPairs.reserve((pairIdx.size() * (pairIdx.size() - 1)) / 2);

  Eigen::Matrix3d cov = Eigen::Matrix3d::Zero();
  for (std::size_t ai = 0; ai < pairIdx.size(); ++ai) {
    const std::size_t i = pairIdx[ai];
    const Eigen::Matrix3d rAiT = samples[i].rawFromRef.linear().transpose();
    const Eigen::Matrix3d rBiT = samples[i].worldFromTarget.linear().transpose();
    for (std::size_t aj = ai + 1; aj < pairIdx.size(); ++aj) {
      const std::size_t j = pairIdx[aj];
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
      rotPairs.push_back({weight, axisA, axisB});
    }
  }

  if (rotPairs.size() < 6) {
    if (outError) *outError = "有效旋转幅度不足，请缓慢多方向转动（立体 8 字 / 上下俯仰与翻滚）";
    return false;
  }

  Eigen::JacobiSVD<Eigen::Matrix3d> svdRot(cov, Eigen::ComputeFullU | Eigen::ComputeFullV);
  const Eigen::Vector3d sv = svdRot.singularValues();
  const double axisSpreadRatio = (sv(0) > 1e-6) ? (sv(1) / sv(0)) : 0.0;
  if (outMetrics) outMetrics->axisSpreadRatio = axisSpreadRatio;
  if (!(sv(0) > 1e-6) || axisSpreadRatio <= kMinAxisSpreadRatio) {
    if (outError) *outError = "旋转方向偏单一，请沿多个方向缓慢画立体 8 字转动设备";
    return false;
  }

  Eigen::Matrix3d rY = ProjectToSO3(cov);

  // 旋转轴 Huber IRLS 抗野值迭代（压制偶发手滑/遮挡前夕帧）
  std::vector<double> pairErrs(rotPairs.size(), 0.0);
  for (int iter = 0; iter < 2; ++iter) {
    for (std::size_t m = 0; m < rotPairs.size(); ++m) {
      pairErrs[m] = (rotPairs[m].axisA - rY * rotPairs[m].axisB).norm();
    }
    const double delta = std::max(0.03, 1.5 * MedianOf(pairErrs));
    Eigen::Matrix3d covRob = Eigen::Matrix3d::Zero();
    for (std::size_t m = 0; m < rotPairs.size(); ++m) {
      const double e = pairErrs[m];
      const double hw = (e <= delta) ? 1.0 : (delta / std::max(e, 1e-9));
      covRob.noalias() += (rotPairs[m].weight * hw) * (rotPairs[m].axisA * rotPairs[m].axisB.transpose());
    }
    if (covRob.allFinite() && covRob.norm() > 1e-6) {
      rY = ProjectToSO3(covRob);
    }
  }

  // 求安装偏移旋转 R_C：R_Ak^T * R_Y * R_Bk 的抗野值正交均值，并计算每帧旋转一致性权重
  Eigen::Matrix3d sumRC = Eigen::Matrix3d::Zero();
  for (std::size_t k = 0; k < n; ++k) {
    sumRC.noalias() += samples[k].rawFromRef.linear().transpose() * rY * samples[k].worldFromTarget.linear();
  }
  Eigen::Matrix3d rC = ProjectToSO3(sumRC);

  std::vector<double> rotWeights(n, 1.0);
  std::vector<double> rotErrs(n, 0.0);
  for (int iter = 0; iter < 2; ++iter) {
    for (std::size_t k = 0; k < n; ++k) {
      rotErrs[k] = RotationDistanceRad(samples[k].rawFromRef.linear() * rC, rY * samples[k].worldFromTarget.linear());
    }
    const double medRot = MedianOf(rotErrs);
    const double rotDelta = std::max(2.5 * kDegToRad, 2.0 * medRot);
    Eigen::Matrix3d sumRCRob = Eigen::Matrix3d::Zero();
    for (std::size_t k = 0; k < n; ++k) {
      const double e = rotErrs[k];
      double w = (e <= rotDelta) ? 1.0 : (rotDelta / std::max(e, 1e-9));
      if (medRot < 4.0 * kDegToRad && e > 15.0 * kDegToRad) w *= 0.1;
      rotWeights[k] = w;
      sumRCRob.noalias() += w * (samples[k].rawFromRef.linear().transpose() * rY * samples[k].worldFromTarget.linear());
    }
    if (sumRCRob.allFinite() && sumRCRob.norm() > 1e-6) {
      rC = ProjectToSO3(sumRCRob);
    }
  }

  // 2. 平移解算：R_Ak * t_C - I * t_Y = R_Y * p_Bk - p_Ak (3N x 6 加权 Huber IRLS)
  Eigen::MatrixXd G(static_cast<Eigen::Index>(3 * n), 6);
  Eigen::VectorXd rhs(static_cast<Eigen::Index>(3 * n));
  for (std::size_t k = 0; k < n; ++k) {
    const auto row = static_cast<Eigen::Index>(3 * k);
    G.block<3, 3>(row, 0) = samples[k].rawFromRef.linear();
    G.block<3, 3>(row, 3) = -Eigen::Matrix3d::Identity();
    rhs.segment<3>(row) = rY * samples[k].worldFromTarget.translation() - samples[k].rawFromRef.translation();
  }

  Eigen::JacobiSVD<Eigen::MatrixXd> svdCond(G, Eigen::ComputeThinU | Eigen::ComputeThinV);
  const auto& gsv = svdCond.singularValues();
  const double posCondRatio = (gsv.size() >= 6 && gsv(0) > 1e-6) ? (gsv(5) / gsv(0)) : 0.0;
  if (outMetrics) outMetrics->posCondRatio = posCondRatio;
  if (gsv.size() < 6 || !(gsv(0) > 1e-6) || posCondRatio < kMinPosCondRatio) {
    if (outError) *outError = "旋转幅度或方向覆盖不足，请沿多个方向缓慢画立体 8 字转动设备";
    return false;
  }

  std::vector<double> sampleWeights = rotWeights;
  Eigen::VectorXd sol = svdCond.solve(rhs);
  if (!sol.allFinite()) {
    if (outError) *outError = "空间标定矩阵求解数值异常，请重试";
    return false;
  }

  Eigen::MatrixXd Gw(static_cast<Eigen::Index>(3 * n), 6);
  Eigen::VectorXd rhsw(static_cast<Eigen::Index>(3 * n));
  std::vector<double> posErrs(n, 0.0);
  for (int iter = 0; iter < 4; ++iter) {
    for (std::size_t k = 0; k < n; ++k) {
      const double sw = std::sqrt(std::max(sampleWeights[k], 1e-6));
      const auto row = static_cast<Eigen::Index>(3 * k);
      Gw.block<3, 6>(row, 0) = sw * G.block<3, 6>(row, 0);
      rhsw.segment<3>(row) = sw * rhs.segment<3>(row);
    }
    Eigen::JacobiSVD<Eigen::MatrixXd> svdW(Gw, Eigen::ComputeThinU | Eigen::ComputeThinV);
    const Eigen::VectorXd solTry = svdW.solve(rhsw);
    if (!solTry.allFinite()) break;
    sol = solTry;

    const Eigen::VectorXd res = G * sol - rhs;
    for (std::size_t k = 0; k < n; ++k) {
      posErrs[k] = res.segment<3>(static_cast<Eigen::Index>(3 * k)).norm();
    }
    const double posDelta = std::max(0.008, 2.0 * MedianOf(posErrs));
    for (std::size_t k = 0; k < n; ++k) {
      const double e = posErrs[k];
      double hw = (e <= posDelta) ? 1.0 : (posDelta / std::max(e, 1e-9));
      // 迭代 2 轮 Huber 锁定内点后，对 > 3.5*delta 的大幅手滑/野值帧强抑制，避免单向偏置拉偏平移
      if (iter >= 2 && e > 3.5 * posDelta) {
        hw *= 0.02;
      }
      sampleWeights[k] = rotWeights[k] * hw;
    }
  }

  Eigen::Vector3d tC = sol.segment<3>(0);
  Eigen::Vector3d tY = sol.segment<3>(3);

  // 3. 质心参数化联合 SE(3) Gauss-Newton 精化（同时利用位置与姿态约束联合精调 R_Y, R_C, t_Y, t_C）
  Eigen::Vector3d pBMean = Eigen::Vector3d::Zero();
  double wSumMean = 0.0;
  for (std::size_t k = 0; k < n; ++k) {
    pBMean += sampleWeights[k] * samples[k].worldFromTarget.translation();
    wSumMean += sampleWeights[k];
  }
  if (wSumMean > 1e-9) pBMean /= wSumMean;

  constexpr double kRotAnchorScale = 0.25;  // 0.25 m/rad (~4.4 mm/deg)
  auto evalObjective = [&](const Eigen::Matrix3d& rYCur, const Eigen::Matrix3d& rCCur,
                           const Eigen::Vector3d& tYCur, const Eigen::Vector3d& tCCur) -> double {
    double cost = 0.0;
    for (std::size_t k = 0; k < n; ++k) {
      const Eigen::Vector3d ep =
          rYCur * samples[k].worldFromTarget.translation() + tYCur -
          samples[k].rawFromRef.translation() - samples[k].rawFromRef.linear() * tCCur;
      const Eigen::Vector3d er =
          LogSO3((rYCur * samples[k].worldFromTarget.linear()) * (samples[k].rawFromRef.linear() * rCCur).transpose());
      cost += sampleWeights[k] * (ep.squaredNorm() + (kRotAnchorScale * kRotAnchorScale) * er.squaredNorm());
    }
    return cost;
  };

  double curCost = evalObjective(rY, rC, tY, tC);
  for (int gn = 0; gn < 5; ++gn) {
    const Eigen::Vector3d tYc = tY + rY * pBMean;
    Eigen::Matrix<double, 12, 12> H = Eigen::Matrix<double, 12, 12>::Zero();
    Eigen::Matrix<double, 12, 1> g = Eigen::Matrix<double, 12, 1>::Zero();
    for (std::size_t k = 0; k < n; ++k) {
      const double wk = sampleWeights[k];
      const Eigen::Vector3d rpB = rY * (samples[k].worldFromTarget.translation() - pBMean);
      const Eigen::Vector3d ep = rpB + tYc - samples[k].rawFromRef.translation() - samples[k].rawFromRef.linear() * tC;

      Eigen::Matrix<double, 3, 12> Jp = Eigen::Matrix<double, 3, 12>::Zero();
      Jp.block<3, 3>(0, 0) = -Skew(rpB);
      Jp.block<3, 3>(0, 6) = Eigen::Matrix3d::Identity();
      Jp.block<3, 3>(0, 9) = -samples[k].rawFromRef.linear();
      H.noalias() += wk * (Jp.transpose() * Jp);
      g.noalias() += wk * (Jp.transpose() * ep);

      const Eigen::Vector3d er =
          LogSO3((rY * samples[k].worldFromTarget.linear()) * (samples[k].rawFromRef.linear() * rC).transpose());
      Eigen::Matrix<double, 3, 12> Jr = Eigen::Matrix<double, 3, 12>::Zero();
      Jr.block<3, 3>(0, 0) = Eigen::Matrix3d::Identity();
      Jr.block<3, 3>(0, 3) = -samples[k].rawFromRef.linear();
      const double wr = wk * (kRotAnchorScale * kRotAnchorScale);
      H.noalias() += wr * (Jr.transpose() * Jr);
      g.noalias() += wr * (Jr.transpose() * er);
    }

    H.diagonal().array() += 1e-7;
    const Eigen::Matrix<double, 12, 1> dx = H.ldlt().solve(-g);
    if (!dx.allFinite()) break;
    if (dx.norm() < 1e-7) break;

    bool accepted = false;
    for (double stepScale : {1.0, 0.5, 0.25}) {
      const Eigen::Matrix<double, 12, 1> sdx = stepScale * dx;
      const Eigen::Matrix3d rYTry = ProjectToSO3(ExpSO3(sdx.segment<3>(0)) * rY);
      const Eigen::Matrix3d rCTry = ProjectToSO3(ExpSO3(sdx.segment<3>(3)) * rC);
      const Eigen::Vector3d tYcTry = tYc + sdx.segment<3>(6);
      const Eigen::Vector3d tYTry = tYcTry - rYTry * pBMean;
      const Eigen::Vector3d tCTry = tC + sdx.segment<3>(9);
      const double nextCost = evalObjective(rYTry, rCTry, tYTry, tCTry);
      if (std::isfinite(nextCost) && nextCost < curCost) {
        rY = rYTry;
        rC = rCTry;
        tY = tYTry;
        tC = tCTry;
        curCost = nextCost;
        accepted = true;
        break;
      }
    }
    if (!accepted) break;
  }

  double sqSum = 0.0;
  double wSum = 0.0;
  for (std::size_t k = 0; k < n; ++k) {
    const Eigen::Vector3d ep =
        rY * samples[k].worldFromTarget.translation() + tY -
        samples[k].rawFromRef.translation() - samples[k].rawFromRef.linear() * tC;
    const double wk = std::max(sampleWeights[k], 1e-6);
    sqSum += wk * ep.squaredNorm();
    wSum += wk;
  }
  const double rmsMm = (wSum > 1e-9) ? (1000.0 * std::sqrt(sqSum / wSum)) : 999.0;
  const double mountOffsetMm = tC.norm() * 1000.0;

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
    outMetrics->mountOffsetMm = mountOffsetMm;
    outMetrics->axisCoveragePct = ComputeAxisCoveragePct(axisSpreadRatio, posCondRatio);
    EvaluateCalibrationQuality(rmsMm, outMetrics->axisCoveragePct,
                               &outMetrics->qualityScore, &outMetrics->qualityGrade,
                               &outMetrics->qualityHint);
  }
  if (outError) outError->clear();
  return true;
}

bool SolveSpaceCalibrationWithTimeSync(const std::vector<CalibSamplePair>& samples,
                                       const std::vector<CalibSamplePair>& rawStream,
                                       Eigen::Isometry3d* outY,
                                       Eigen::Isometry3d* outC,
                                       double* outRmsErrorMm,
                                       std::string* outError,
                                       CalibSolveMetrics* outMetrics) {
  if (rawStream.size() < 20 || samples.size() < 12 ||
      !(samples.back().timestamp > samples.front().timestamp + 0.05) ||
      !(rawStream.back().timestamp > rawStream.front().timestamp + 0.05)) {
    return SolveSpaceCalibration(samples, outY, outC, outRmsErrorMm, outError, outMetrics);
  }

  auto buildShifted = [&](double dtSec, const std::vector<std::size_t>& idxs) -> std::vector<CalibSamplePair> {
    std::vector<CalibSamplePair> shifted;
    shifted.reserve(idxs.size());
    for (const std::size_t idx : idxs) {
      const auto& s = samples[idx];
      Eigen::Isometry3d bShifted = Eigen::Isometry3d::Identity();
      if (std::abs(dtSec) < 1e-9) {
        bShifted = s.worldFromTarget;
      } else if (!SampleStreamTargetAt(rawStream, s.timestamp - dtSec, &bShifted)) {
        continue;
      }
      shifted.push_back({s.rawFromRef, bShifted, s.timestamp});
    }
    return shifted;
  };

  std::vector<std::size_t> allIdx(samples.size());
  for (std::size_t i = 0; i < samples.size(); ++i) allIdx[i] = i;

  std::vector<std::size_t> subIdx;
  constexpr std::size_t kSearchSamples = 48;
  if (samples.size() <= kSearchSamples) {
    subIdx = allIdx;
  } else {
    subIdx.reserve(kSearchSamples);
    for (std::size_t k = 0; k < kSearchSamples; ++k) {
      subIdx.push_back((k * (samples.size() - 1)) / (kSearchSamples - 1));
    }
  }

  auto evalCandidate = [&](double dtSec, const std::vector<std::size_t>& idxs,
                           double* outRms, double* outMountMm) -> bool {
    const auto shifted = buildShifted(dtSec, idxs);
    if (shifted.size() < std::max<std::size_t>(12, idxs.size() / 2)) return false;
    Eigen::Isometry3d yTmp, cTmp;
    double rmsTmp = 0.0;
    CalibSolveMetrics mTmp;
    if (!SolveSpaceCalibration(shifted, &yTmp, &cTmp, &rmsTmp, nullptr, &mTmp)) return false;
    if (outRms) *outRms = rmsTmp;
    if (outMountMm) *outMountMm = mTmp.mountOffsetMm;
    return true;
  };

  double bestDt = 0.0;
  double bestScore = 1e300;
  double subRms0 = 0.0, subMount0 = 0.0;
  if (evalCandidate(0.0, subIdx, &subRms0, &subMount0)) {
    bestScore = subRms0;
  }

  // 粗搜 [-80ms, +80ms] 步长 10ms
  for (int step = -8; step <= 8; ++step) {
    const double dt = step * 0.010;
    double rms = 0.0, mountMm = 0.0;
    if (evalCandidate(dt, subIdx, &rms, &mountMm) && rms < bestScore) {
      bestScore = rms;
      bestDt = dt;
    }
  }
  // 精搜 bestDt ± 10ms 步长 2ms
  const double coarseCenter = bestDt;
  for (int step = -5; step <= 5; ++step) {
    const double dt = std::clamp(coarseCenter + step * 0.002, -kMaxTimeSyncSec, kMaxTimeSyncSec);
    double rms = 0.0, mountMm = 0.0;
    if (evalCandidate(dt, subIdx, &rms, &mountMm) && rms < bestScore) {
      bestScore = rms;
      bestDt = dt;
    }
  }

  Eigen::Isometry3d y0, c0, yBest, cBest;
  double rms0 = 0.0, rmsBest = 0.0;
  std::string err0, errBest;
  CalibSolveMetrics m0, mBest;

  const bool ok0 = SolveSpaceCalibration(samples, &y0, &c0, &rms0, &err0, &m0);
  bool okBest = false;
  if (std::abs(bestDt) >= 0.0015) {
    const auto shiftedBest = buildShifted(bestDt, allIdx);
    if (shiftedBest.size() >= std::max<std::size_t>(12, (samples.size() * 2) / 3)) {
      okBest = SolveSpaceCalibration(shiftedBest, &yBest, &cBest, &rmsBest, &errBest, &mBest);
    }
  }

  const bool preferShifted =
      okBest &&
      mBest.mountOffsetMm <= SpaceCalibrator::kStaticMaxMountOffsetM * 1000.0 &&
      (!ok0 || (rmsBest < rms0 * 0.85 && (rms0 - rmsBest) > 1.0));

  if (preferShifted) {
    if (outY) *outY = yBest;
    if (outC) *outC = cBest;
    if (outRmsErrorMm) *outRmsErrorMm = rmsBest;
    if (outMetrics) {
      *outMetrics = mBest;
      outMetrics->estimatedLagMs = bestDt * 1000.0;
    }
    if (outError) outError->clear();
    return true;
  }

  if (ok0) {
    if (outY) *outY = y0;
    if (outC) *outC = c0;
    if (outRmsErrorMm) *outRmsErrorMm = rms0;
    if (outMetrics) {
      *outMetrics = m0;
      outMetrics->estimatedLagMs = 0.0;
    }
    if (outError) outError->clear();
    return true;
  }

  if (outMetrics) *outMetrics = m0;
  if (outError) *outError = !err0.empty() ? err0 : errBest;
  return false;
}

int SpaceCalibrator::SamplesTargetForSpeed(const std::string& speed) {
  if (speed == "fast") return 75;
  if (speed == "slow") return 300;
  return 150;
}

void SpaceCalibrator::ClearSamplingBuffers() {
  samples_.clear();
  rawStream_.clear();
  lastSampleTime_ = -1e300;
  lastRawStreamTime_ = -1e300;
  staticMismatchStreak_ = 0;
}

bool SpaceCalibrator::IsStaticRefHmd(const CalibRefPose* hmd) const {
  if (refSerial_.empty() || refSerial_ == "hmd") return true;
  if (hmd && !hmd->serial.empty() && hmd->serial == refSerial_) return true;
  return false;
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
  continuousCorrection_.reset();
  liveOffsetMm_.reset();
}

std::optional<SpaceCalibrator::ContinuousCorrection> SpaceCalibrator::ObserveContinuousCorrection(
    double now, const Eigen::Isometry3d& target, const Eigen::Vector3d& trackerPosition, double motionWeight) {
  if (motionWeight <= 0.0) {
    continuousCorrection_.reset();
    return std::nullopt;
  }
  if (continuousCorrection_ && now <= continuousCorrection_->lastSampleTime) return std::nullopt;

  // Compare candidates at the tracker position so a rotation far from the origin cannot look like translation.
  if (!continuousCorrection_ || now - continuousCorrection_->lastSampleTime > kContinuousCorrectionMaxGapSec ||
      (target * trackerPosition - continuousCorrection_->target * trackerPosition).norm() >
          kContinuousCorrectionMaxPositionDeltaM ||
      RotationDistanceRad(target.linear(), continuousCorrection_->target.linear()) > kContinuousCorrectionMaxAngleDeltaRad) {
    continuousCorrection_ = ContinuousCorrection{target, now, now};
    return std::nullopt;
  }

  auto& correction = *continuousCorrection_;
  const double sampleWeight = (now - correction.lastSampleTime) * motionWeight;
  correction.weightedTime += sampleWeight;
  correction.lastSampleTime = now;
  // Average the accepted samples over the interval so its last sample cannot get the whole correction weight.
  const double blend = sampleWeight / correction.weightedTime;
  const Eigen::Vector3d mappedTracker = (1.0 - blend) * (correction.target * trackerPosition) +
                                        blend * (target * trackerPosition);
  const Eigen::Quaterniond previous(correction.target.linear());
  const Eigen::Quaterniond observed(target.linear());
  correction.target.linear() = previous.slerp(blend, observed).normalized().toRotationMatrix();
  correction.target.translation() = mappedTracker - correction.target.linear() * trackerPosition;
  if (now - correction.since < kContinuousCorrectionIntervalSec) return std::nullopt;

  const ContinuousCorrection confirmed = correction;
  correction = ContinuousCorrection{confirmed.target, now, now};
  return confirmed;
}

void SpaceCalibrator::NotifyHostRecenter() {
  hostRecenterPending_ = true;
}

SpaceCalibrator::RoomSlots SpaceCalibrator::ReadSlots(const json& map, const std::string& tracker) {
  RoomSlots slots;
  if (!map.is_object()) return slots;
  for (const auto& [roomKey, rj] : map.items()) {
    if (!rj.is_object()) continue;
    RoomSlot& slot = slots[roomKey];
    slot.trackerSerial = JsonString(rj, "trackerSerial", tracker);
    if (rj.contains("manual")) slot.manual = JsonToManual(rj["manual"]);
    if (JsonBool(rj, "hasY", false) && JsonToIsometry(rj, &slot.y)) {
      slot.hasY = true;
      slot.rmsErrorMm = JsonDouble(rj, "rmsErrorMm", 0.0);
      slot.axisCoveragePct = JsonInt(rj, "axisCoveragePct", -1);
    }
  }
  return slots;
}

json SpaceCalibrator::WriteSlots(const RoomSlots& slots) {
  json result = json::object();
  for (const auto& [key, slot] : slots) {
    json rj = slot.hasY ? IsometryToJson(slot.y) : json::object();
    rj["hasY"] = slot.hasY;
    if (slot.hasY) {
      rj["rmsErrorMm"] = slot.rmsErrorMm;
      if (slot.axisCoveragePct >= 0) rj["axisCoveragePct"] = slot.axisCoveragePct;
    }
    if (!slot.trackerSerial.empty()) rj["trackerSerial"] = slot.trackerSerial;
    rj["manual"] = ManualToJson(slot.manual);
    result[key] = std::move(rj);
  }
  return result;
}

void SpaceCalibrator::ResetCaptureState() {
  instantAligned_ = false;
  ResetContinuousRuntimeState();
  ClearSamplingBuffers();
  liveNeedsMultiAxis_ = false;
  liveQualityHint_.clear();
  lastError_.clear();
  pendingStartBuzz_.clear();
  pendingSuccessBuzz_.clear();
  lastAutoSaveTime_ = -1e300;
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
    const bool learned = JsonBool(m, "learned", false);
    const std::string trk = JsonString(m, "trackerSerial");
    Eigen::Isometry3d c;
    if (learned && !trk.empty() && JsonToIsometry(m, &c)) {
      mountC_ = c;
      mountTrackerSerial_ = trk;
      mountRmsErrorMm_ = JsonDouble(m, "rmsErrorMm", 0.0);
      mountAxisCoveragePct_ = JsonInt(m, "axisCoveragePct", -1);
      if (!contTrackerSerial_.empty() && trk == contTrackerSerial_) {
        mountLearned_ = true;
      }
    }
  }

  // 旧版 rooms 只保留了最后一个模式的结果。新配置始终同时写出两个字段，
  // 即使某个模式没有记录，也不能把另一模式的结果借给它。
  rooms_.clear();
  continuousRooms_.clear();
  const auto& tracker = mountTrackerSerial_.empty() ? contTrackerSerial_ : mountTrackerSerial_;
  if (j.contains("rooms")) {
    if (continuous_ && !j.contains("continuousRooms")) continuousRooms_ = ReadSlots(j["rooms"], tracker);
    else rooms_ = ReadSlots(j["rooms"], {});
  }
  if (j.contains("continuousRooms")) continuousRooms_ = ReadSlots(j["continuousRooms"], tracker);
  dirty_ = false;
  BindInitialRoom();
  ResetCaptureState();
  ApplyRoomSlot(CurrentSlotKey());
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

  const bool previousMode = continuous_;
  const bool nextMode = optBool("continuous").value_or(continuous_);
  const auto nextTracker = optStr("contTrackerSerial").value_or(contTrackerSerial_);
  const bool trackerChanged = nextTracker != contTrackerSerial_;
  const bool switching = nextMode != continuous_ || (continuous_ && trackerChanged);
  if (switching) SaveLiveAlignment();

  // 保留尚未重学的原追踪器支架，切换后只允许与当前序列号匹配的支架生效。
  bool mountReset = false;
  if (j.contains("mount")) {
    const auto& m = j["mount"];
    if (m.is_null() || (m.is_object() && m.empty())) {
      mountTrackerSerial_.clear();
      mountC_ = Eigen::Isometry3d::Identity();
      mountRmsErrorMm_ = 0.0;
      mountAxisCoveragePct_ = -1;
      mountReset = true;
    } else if (m.is_object() && (!mountLearned_ || trackerChanged)) {
      const auto serial = JsonString(m, "trackerSerial");
      Eigen::Isometry3d c;
      if (JsonBool(m, "learned", false) && !serial.empty() && serial == nextTracker && JsonToIsometry(m, &c)) {
        mountC_ = c;
        mountTrackerSerial_ = serial;
        mountRmsErrorMm_ = JsonDouble(m, "rmsErrorMm", 0.0);
        mountAxisCoveragePct_ = JsonInt(m, "axisCoveragePct", -1);
      }
    }
  }

  const auto& key = CurrentSlotKey();
  bool cleared = false;
  const bool wasWaiting = waitingForRoom_;
  const bool alreadyBound = waitingForRoom_ || !roomId_.empty();
  auto syncSlots = [&](const json& map, bool continuous) {
    if (!map.is_object()) return;
    RoomSlots& slots = continuous ? continuousRooms_ : rooms_;
    const auto& tracker = mountTrackerSerial_.empty() ? contTrackerSerial_ : mountTrackerSerial_;
    auto disk = ReadSlots(map, continuous ? tracker : "");
    // 磁盘上可能暂时仍是迁移前的通用槽。不能将它重复绑定到第二个房间。
    if (alreadyBound && disk.erase("default") > 0 && disk.empty()) return;
    auto current = slots.find(key);
    auto incoming = disk.find(key);
    if (incoming == disk.end() || !MatchesTracker(incoming->second, continuous)) {
      if (continuous == previousMode && current != slots.end() && MatchesTracker(current->second, continuous))
        cleared = true;
    } else if (current != slots.end() && MatchesTracker(current->second, continuous)) {
      // 同一份落后的设置快照可能连续切换两次模式。对这个房间的两套结果
      // 都优先使用本地解算，仅接收外部微调。显式移除房间槽仍然生效。
      if (current->second.hasY) {
        const auto manual = incoming->second.manual;
        incoming->second = current->second;
        if (map.at(key).contains("manual")) incoming->second.manual = manual;
      } else if (!map.at(key).contains("manual")) {
        incoming->second.manual = current->second.manual;
      }
    }
    slots = std::move(disk);
  };
  if (j.contains("rooms")) syncSlots(j["rooms"], nextMode && !j.contains("continuousRooms"));
  if (j.contains("continuousRooms")) syncSlots(j["continuousRooms"], true);

  contTrackerSerial_ = nextTracker;
  mountLearned_ = !contTrackerSerial_.empty() && mountTrackerSerial_ == contTrackerSerial_;
  continuous_ = nextMode;
  BindInitialRoom();
  if (switching || cleared || (waitingForRoom_ != wasWaiting) || (continuous_ && mountReset)) {
    ResetCaptureState();
    autoApply_ = optBool("autoApply").value_or(autoApply_);
    ApplyRoomSlot(key);
  } else if (j.contains("rooms") || j.contains("continuousRooms")) {
    // 热更新微调时保留实时对齐和进行中的采样。
    const auto it = CurrentSlots().find(key);
    if (!waitingForRoom_ && it != CurrentSlots().end() && MatchesTracker(it->second, continuous_)) {
      if (hasCalibration_ || optBool("autoApply").value_or(autoApply_)) manual_ = it->second.manual;
      if (!hasCalibration_ && it->second.hasY && optBool("autoApply").value_or(autoApply_)) {
        y_ = lastSavedY_ = it->second.y;
        hasCalibration_ = true;
        rmsErrorMm_ = it->second.rmsErrorMm;
        axisCoveragePct_ = it->second.axisCoveragePct;
      }
    }
  }

  const bool wasDirty = dirty_;
  SetEnabled(optBool("enabled"), optBool("autoApply"));
  dirty_ = wasDirty;

  if (enabled_ && !waitingForRoom_) {
    if (continuous_ && !contTrackerSerial_.empty()) {
      if (state_ != "frozen_coasting") {
        state_ = mountLearned_ ? (hasCalibration_ ? "aligned" : "idle") : "learning_mount";
      }
    } else if (state_ != "sampling" && state_ != "computing") {
      state_ = hasCalibration_ ? "aligned" : "idle";
    }
  }
}

json SpaceCalibrator::ToJson() const {
  // 即使临时选择了其他追踪器，原支架仍然保留自己的序列号。
  json mountJson = IsometryToJson(mountC_);
  mountJson["learned"] = !mountTrackerSerial_.empty();
  mountJson["trackerSerial"] = mountTrackerSerial_;
  if (!mountTrackerSerial_.empty()) {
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
      {"rooms", WriteSlots(rooms_)},
      {"continuousRooms", WriteSlots(continuousRooms_)},
  };
}

void SpaceCalibrator::SaveToCurrentSlot() {
  if (waitingForRoom_) return;
  auto& slots = CurrentSlots();
  const auto& key = CurrentSlotKey();
  if (!hasCalibration_ && manual_.IsIdentity() && !slots.count(key)) return;
  RoomSlot& slot = slots[key];
  if (continuous_ && slot.trackerSerial != contTrackerSerial_) {
    slot = {};
    slot.trackerSerial = contTrackerSerial_;
  }
  // 关闭自动应用时，编辑微调不能擦掉已存的校准。
  if (hasCalibration_) {
    slot.hasY = true;
    slot.y = y_;
    slot.rmsErrorMm = rmsErrorMm_;
    slot.axisCoveragePct = axisCoveragePct_;
  }
  slot.manual = manual_;
  lastSavedY_ = y_;
}

void SpaceCalibrator::SaveLiveAlignment() {
  // 微调、单次校准和首次对齐已在命令/解算完成时写入。离开房间或模式前，
  // 只补存尚未到定时落盘门限的连续纠偏，避免因浮点噪声反复写设置。
  if (!continuous_ || !hasCalibration_ || y_.matrix().isApprox(lastSavedY_.matrix(), 1e-10)) return;
  SaveToCurrentSlot();
  dirty_ = true;
}

void SpaceCalibrator::ApplyRoomSlot(const std::string& key) {
  const auto& slots = CurrentSlots();
  const auto it = slots.find(key);
  if (!waitingForRoom_ && it != slots.end() && autoApply_ && MatchesTracker(it->second, continuous_)) {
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

  if (!waitingForRoom_ && continuous_ && enabled_ && !contTrackerSerial_.empty()) {
    state_ = mountLearned_ ? (hasCalibration_ ? "aligned" : "idle") : "learning_mount";
  } else {
    state_ = hasCalibration_ ? "aligned" : "idle";
  }
}

void SpaceCalibrator::BindInitialRoom() {
  // 旧版曾将 default 复制到首个房间并留下副本。只有还没有任何命名房间时
  // 才允许迁移一次，显式重学或丢失已知 ID 时也不能再借用旧副本。
  const auto hasNamedRoom = [](const RoomSlots& slots) {
    return slots.size() > slots.count("default");
  };
  const bool canBind = !waitingForRoom_ && !hasNamedRoom(rooms_) && !hasNamedRoom(continuousRooms_);
  waitingForRoom_ = roomId_.empty() && !canBind;
  if (roomId_.empty() && canBind) return;
  for (auto* slots : {&rooms_, &continuousRooms_}) {
    auto first = slots->extract("default");
    if (first.empty()) continue;
    if (canBind) {
      first.key() = roomId_;
      slots->insert(std::move(first));
    }
    dirty_ = true;
  }
}

void SpaceCalibrator::SelectMode(bool continuous, const std::string& tracker) {
  const bool switching = continuous_ != continuous || (continuous && contTrackerSerial_ != tracker);
  if (switching) SaveLiveAlignment();
  continuous_ = continuous;
  contTrackerSerial_ = tracker;
  mountLearned_ = !contTrackerSerial_.empty() && mountTrackerSerial_ == contTrackerSerial_;
  if (switching) {
    ResetCaptureState();
    ApplyRoomSlot(CurrentSlotKey());
  }
}

void SpaceCalibrator::BeginRoomRelearn() {
  if (!roomId_.empty()) SaveLiveAlignment();
  roomId_.clear();
  waitingForRoom_ = true;
  BindInitialRoom();
  ResetCaptureState();
  ApplyRoomSlot(CurrentSlotKey());
}

void SpaceCalibrator::SetRoomId(const std::string& roomId) {
  if (roomId == roomId_) return;
  if (roomId.empty()) {
    BeginRoomRelearn();
    return;
  }
  const bool firstRoom = roomId_.empty() && !waitingForRoom_;
  SaveLiveAlignment();
  roomId_ = roomId;
  BindInitialRoom();
  // 首次识别 ID 只是给当前采样或结果命名，实际换房则必须丢弃半途采集的数据。
  if (firstRoom) return;
  ResetCaptureState();
  ApplyRoomSlot(roomId_);
}

bool SpaceCalibrator::StartStatic(const std::string& refSerial, const std::string& targetSerial,
                                  const std::string& speed, std::string* error) {
  if (waitingForRoom_) {
    if (error) *error = "等待房间识别完成后再开始校准";
    return false;
  }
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
  if (continuous_) SelectMode(false, contTrackerSerial_);
  else ResetCaptureState();
  speed_ = spd;
  refSerial_ = refSerial.empty() ? "hmd" : refSerial;
  targetSerial_ = targetSerial;
  staticRefIsHmd_ = (refSerial_.empty() || refSerial_ == "hmd");
  state_ = "sampling";
  pendingStartBuzz_ = targetSerial_;
  dirty_ = true;
  return true;
}

void SpaceCalibrator::Cancel() {
  ClearSamplingBuffers();
  liveNeedsMultiAxis_ = false;
  liveQualityHint_.clear();
  lastError_.clear();
  coastingFrozen_ = false;
  if (!waitingForRoom_ && continuous_ && enabled_ && !contTrackerSerial_.empty()) {
    state_ = mountLearned_ ? (hasCalibration_ ? "aligned" : "idle") : "learning_mount";
  } else {
    state_ = hasCalibration_ ? "aligned" : "idle";
  }
}

bool SpaceCalibrator::SetContinuous(bool enabled, const std::optional<std::string>& trackerSerial,
                                    const std::optional<bool>& hideTracker, std::string* error) {
  const auto tracker = trackerSerial.value_or(contTrackerSerial_);
  if (enabled && tracker.empty()) {
    if (error) *error = "请选择绑头参考追踪器";
    return false;
  }
  if (hideTracker) hideHeadTracker_ = *hideTracker;
  if (enabled && !enabled_) SetEnabled(true, std::nullopt);
  SelectMode(enabled, tracker);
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
  ClearSamplingBuffers();
  liveNeedsMultiAxis_ = false;
  liveQualityHint_.clear();
  lastError_.clear();
  if (!waitingForRoom_ && continuous_ && enabled_ && !contTrackerSerial_.empty()) {
    state_ = "learning_mount";
  }
  dirty_ = true;
}

void SpaceCalibrator::SetManual(const SpaceCalibManual& manual) {
  if (waitingForRoom_) return;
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
      ClearSamplingBuffers();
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
      if (!waitingForRoom_ && continuous_ && !contTrackerSerial_.empty()) {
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
  if (waitingForRoom_) return;
  const auto& key = CurrentSlotKey();
  rooms_.erase(key);
  continuousRooms_.erase(key);
  continuous_ = false;
  ResetCaptureState();
  ApplyRoomSlot(key);
  dirty_ = true;
}

void SpaceCalibrator::Step(double now,
                           const CalibRefPose* hmd,
                           const std::vector<CalibRefPose>& externalRefs,
                           const std::vector<CalibTargetPose>& targets) {
  if (waitingForRoom_) return;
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

  // ---- 模式 1：单次三轴静态校准采样 ----
  if (!continuous_ && state_ == "sampling") {
    staticRefIsHmd_ = IsStaticRefHmd(hmd);
    const CalibRefPose* ref = findRef(refSerial_);
    const CalibTargetPose* tgt = findTarget(targetSerial_);
    if (!ref || !ref->connected || !ref->valid || !IsFiniteIsometry(ref->rawFromRef)) {
      liveNeedsMultiAxis_ = true;
      liveQualityHint_ = "参考设备暂时未就绪，请保持头显或手柄处于追踪状态";
      return;
    }
    if (!tgt || !tgt->connected || !tgt->valid || tgt->state != TrackingState::Tracking ||
        tgt->basesSeen < 1 || !IsFiniteIsometry(tgt->worldFromTarget)) {
      liveNeedsMultiAxis_ = true;
      liveQualityHint_ = "目标设备暂时遮挡或未定位，请移至基站视野内继续";
      return;
    }

    // 计算瞬时线速度并记录高频原始轨迹（供解算时自动搜索并补偿串流延迟 Δt）
    double linSpeedB = 0.0;
    double linSpeedA = 0.0;
    if (!rawStream_.empty()) {
      const double rawDt = now - rawStream_.back().timestamp;
      if (rawDt >= 0.004 && rawDt <= 0.20) {
        linSpeedB = (tgt->worldFromTarget.translation() - rawStream_.back().worldFromTarget.translation()).norm() / rawDt;
        linSpeedA = (ref->rawFromRef.translation() - rawStream_.back().rawFromRef.translation()).norm() / rawDt;
      }
    }
    if (now - lastRawStreamTime_ >= 0.008) {
      AppendRawStreamFrame(rawStream_, {ref->rawFromRef, tgt->worldFromTarget, now});
      lastRawStreamTime_ = now;
    }

    if (tgt->angularSpeedRad > kStaticMaxAngularSpeedRad || ref->angularSpeedRad > kStaticMaxAngularSpeedRad) {
      liveNeedsMultiAxis_ = true;
      liveQualityHint_ = "转动过快，请放慢速度平稳转动";
      return;
    }
    if (linSpeedB > kStaticMaxLinearSpeedMps || linSpeedA > kStaticMaxLinearSpeedMps) {
      liveNeedsMultiAxis_ = true;
      liveQualityHint_ = "挥动过快，请在胸前小范围缓慢转动";
      return;
    }
    if (now - lastSampleTime_ < kStaticMinSampleIntervalSec) return;

    if (!samples_.empty()) {
      const auto& prev = samples_.back();
      const double dRotB = RotationDistanceRad(prev.worldFromTarget.linear(), tgt->worldFromTarget.linear());
      const double dRotA = RotationDistanceRad(prev.rawFromRef.linear(), ref->rawFromRef.linear());
      if (dRotB < kStaticMinRotStepRad) return;
      if (dRotA < kStaticMinRefRotStepRad || std::abs(dRotA - dRotB) >= kMaxPairAngleDiffRad) {
        ++staticMismatchStreak_;
        if (staticMismatchStreak_ >= 6) {
          liveNeedsMultiAxis_ = true;
          liveQualityHint_ = "检测到两设备未同步紧贴，请捏牢固定并确认参考设备选对";
        }
        return;
      }
    }

    staticMismatchStreak_ = 0;
    samples_.push_back({ref->rawFromRef, tgt->worldFromTarget, now});
    lastSampleTime_ = now;
    if (samples_.size() >= 16) {
      const double spread = ComputeLiveAxisSpreadRatio(samples_);
      liveNeedsMultiAxis_ = (spread >= 0.0 && spread < 0.16);
      if (staticRefIsHmd_) {
        liveQualityHint_ = liveNeedsMultiAxis_
                               ? "旋转方向偏单一，请补充抬头、低头与左右歪头动作"
                               : "保持追踪器紧贴头显，缓慢左右转头、抬头低头与歪头";
      } else {
        liveQualityHint_ = liveNeedsMultiAxis_
                               ? "旋转方向偏单一，请补充上下俯仰与拧腕翻滚动作"
                               : "捏牢手柄与追踪器，在胸前小范围缓慢三轴翻腕转动";
      }
    } else {
      liveNeedsMultiAxis_ = false;
      liveQualityHint_ = staticRefIsHmd_
                             ? "保持追踪器紧贴头显，缓慢多方向转头（左右/俯仰/歪头）"
                             : "捏牢手柄与追踪器，在胸前小范围缓慢三轴翻腕转动";
    }

    const int targetCount = SamplesTargetForSpeed(speed_);
    if (static_cast<int>(samples_.size()) >= targetCount) {
      state_ = "computing";
      Eigen::Isometry3d solvedY, solvedC;
      double rmsMm = 0.0;
      std::string err;
      CalibSolveMetrics metrics;
      const bool solved =
          SolveSpaceCalibrationWithTimeSync(samples_, rawStream_, &solvedY, &solvedC, &rmsMm, &err, &metrics);
      const double mountOffsetM = solvedC.translation().norm();
      if (solved && rmsMm <= kStaticMaxRmsMm && mountOffsetM <= kStaticMaxMountOffsetM) {
        y_ = solvedY;
        manual_ = {};
        hasCalibration_ = true;
        rmsErrorMm_ = rmsMm;
        axisCoveragePct_ = metrics.axisCoveragePct;
        liveNeedsMultiAxis_ = false;
        liveQualityHint_.clear();
        ClearSamplingBuffers();
        state_ = "aligned";
        lastError_.clear();
        pendingSuccessBuzz_ = targetSerial_;
        SaveToCurrentSlot();
        dirty_ = true;
      } else {
        state_ = "error";
        if (!solved) {
          lastError_ = err;
          liveNeedsMultiAxis_ = (metrics.axisSpreadRatio <= 0.16 || metrics.posCondRatio < kMinPosCondRatio);
        } else if (mountOffsetM > kStaticMaxMountOffsetM) {
          const int cm = static_cast<int>(std::lround(mountOffsetM * 100.0));
          lastError_ = "检测到设备间距解算异常（" + std::to_string(cm) +
                       " cm），请将两设备紧贴固定并充分多方向缓慢转动后重试";
          liveNeedsMultiAxis_ = true;
        } else {
          const int mm = static_cast<int>(std::lround(rmsMm));
          lastError_ = "校准拟合误差过大（" + std::to_string(mm) +
                       " mm），两设备可能松动或参考设备选错，请捏牢放慢速度重试";
          liveNeedsMultiAxis_ = false;
        }
        liveQualityHint_ = lastError_;
      }
    }
    return;
  }

  // ---- 模式 2：绑头持续校准 ----
  if (continuous_ && enabled_ && !contTrackerSerial_.empty()) {
    const CalibTargetPose* tgt = findTarget(contTrackerSerial_);
    if (!hmd || !hmd->connected || !hmd->valid || !IsFiniteIsometry(hmd->rawFromRef)) {
      continuousCorrection_.reset();
      hasLastStepPose_ = false;
      recenterCalmFrames_ = 0;
      recenterFromHmd_ = false;
      liveOffsetMm_.reset();
      return;
    }
    if (!tgt || !tgt->connected) {
      continuousCorrection_.reset();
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
      continuousCorrection_.reset();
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
      if (now - lastRawStreamTime_ >= 0.008) {
        AppendRawStreamFrame(rawStream_, {hmd->rawFromRef, tgt->worldFromTarget, now});
        lastRawStreamTime_ = now;
      }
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
      samples_.push_back({hmd->rawFromRef, tgt->worldFromTarget, now});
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
        const bool solved =
            SolveSpaceCalibrationWithTimeSync(samples_, rawStream_, &solvedY, &solvedC, &rmsMm, &err, &metrics);
        if (solved && rmsMm < 60.0 && solvedC.translation().norm() <= kStaticMaxMountOffsetM) {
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
          ClearSamplingBuffers();
          SaveToCurrentSlot();
          lastAutoSaveTime_ = now;
          dirty_ = true;
        } else if (!solved) {
          liveNeedsMultiAxis_ = (metrics.axisSpreadRatio <= 0.16 || metrics.posCondRatio < kMinPosCondRatio);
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
    state_ = hasCalibration_ ? "aligned" : "idle";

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
      recordStepPose();
      const Eigen::Vector3d currentMapped = (y_ * tgt->worldFromTarget).translation();
      liveOffsetMm_ = (expectedTargetInRaw.translation() - currentMapped).norm() * 1000.0;
      return;
    }

    if (!calmMotion) {
      continuousCorrection_.reset();
      recenterCalmFrames_ = 0;
      recenterFromHmd_ = false;
      hasOutlierCandidate_ = false;
      recordStepPose();
      return;
    }

    if (!instantAligned_ || !hasCalibration_) {
      // 确认短时间内的头显与头部追踪器相对位姿一致，再使用已学习的支架偏移对齐。
      const Eigen::Vector3d trackerPosition = tgt->worldFromTarget.translation();
      const auto correction = ObserveContinuousCorrection(now, yInst, trackerPosition, 1.0);
      if (!correction) return;
      y_ = correction->target;
      hasCalibration_ = true;
      instantAligned_ = true;
      state_ = "aligned";
      recenterCalmFrames_ = 0;
      recenterFromHmd_ = false;
      hasOutlierCandidate_ = false;
      recordStepPose();
      recordGoodAnchor();
      liveOffsetMm_ = (expectedTargetInRaw.translation() - (y_ * trackerPosition)).norm() * 1000.0;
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
      continuousCorrection_.reset();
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
          recordStepPose();
          recordGoodAnchor();
          liveOffsetMm_ = 0.0;
          SaveToCurrentSlot();
          lastAutoSaveTime_ = now;
          dirty_ = true;
          return;
        }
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
      continuousCorrection_.reset();
      recordStepPose();
      if (instHeadOffsetMm < 25.0 && instRotDiffRad < 2.5 * kDegToRad) {
        recordGoodAnchor();
      }
      const Eigen::Vector3d currentMapped = (y_ * pB);
      liveOffsetMm_ = (expectedTargetInRaw.translation() - currentMapped).norm() * 1000.0;
      return;
    }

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
    if (const auto correction = ObserveContinuousCorrection(now, yInst, pB, motionWeight)) {
      const double effDt = correction->weightedTime;
      Eigen::Quaterniond qCur(y_.linear());
      Eigen::Quaterniond qTarget(correction->target.linear());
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
      const Eigen::Vector3d mappedTarget = correction->target * pB;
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
  return enabled_ && !waitingForRoom_ && (hasCalibration_ || !manual_.IsIdentity());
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
  if (!waitingForRoom_) {
    const auto& key = CurrentSlotKey();
    const auto saved = [&](const RoomSlots& slots, bool continuous) {
      const auto it = slots.find(key);
      return it != slots.end() && (it->second.hasY || !it->second.manual.IsIdentity()) &&
             MatchesTracker(it->second, continuous);
    };
    t.staticSaved = saved(rooms_, false);
    t.continuousSaved = saved(continuousRooms_, true);
  }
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
                               : (staticRefIsHmd_
                                      ? "保持追踪器紧贴头显，缓慢多方向转头（左右/俯仰/歪头）"
                                      : "捏牢手柄与追踪器，在胸前小范围缓慢三轴翻腕转动"));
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
      {"staticSaved", t.staticSaved},
      {"continuousSaved", t.continuousSaved},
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
