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
                           std::string* outError) {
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
  if (!(sv(0) > 1e-6) || (sv(1) / sv(0)) <= kMinAxisSpreadRatio) {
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
  if (gsv.size() < 6 || !(gsv(0) > 1e-6) || (gsv(5) / gsv(0)) < 1e-4) {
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
  if (outError) outError->clear();
  return true;
}

int SpaceCalibrator::SamplesTargetForSpeed(const std::string& speed) {
  if (speed == "fast") return 75;
  if (speed == "slow") return 300;
  return 150;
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
  if (j.contains("mount") && j["mount"].is_object()) {
    const auto& m = j["mount"];
    const bool learned = m.value("learned", false);
    const std::string trk = m.value("trackerSerial", std::string());
    Eigen::Isometry3d c;
    if (learned && JsonToIsometry(m, &c)) {
      mountC_ = c;
      mountTrackerSerial_ = trk;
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
      }
      rooms_[roomKey] = slot;
    }
  }

  instantAligned_ = false;
  coastingFrozen_ = false;
  liveOffsetMm_.reset();
  samples_.clear();
  lastError_.clear();

  if (autoApply_) {
    ApplyRoomSlot(CurrentSlotKey());
  } else {
    hasCalibration_ = false;
    y_ = Eigen::Isometry3d::Identity();
    manual_ = {};
    state_ = (continuous_ && enabled_ && !contTrackerSerial_.empty())
                 ? (mountLearned_ ? "idle" : "learning_mount")
                 : "idle";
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
    }
    rj["manual"] = ManualToJson(slot.manual);
    roomsJson[key] = std::move(rj);
  }

  json mountJson = IsometryToJson(mountC_);
  mountJson["learned"] = mountLearned_;
  mountJson["trackerSerial"] = mountLearned_ ? contTrackerSerial_ : mountTrackerSerial_;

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
    manual_ = it->second.manual;
  } else {
    hasCalibration_ = false;
    y_ = Eigen::Isometry3d::Identity();
    lastSavedY_ = y_;
    rmsErrorMm_ = 0.0;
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
  coastingFrozen_ = false;
  liveOffsetMm_.reset();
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
  coastingFrozen_ = false;
  liveOffsetMm_.reset();
  speed_ = spd;
  refSerial_ = refSerial.empty() ? "hmd" : refSerial;
  targetSerial_ = targetSerial;
  samples_.clear();
  lastSampleTime_ = -1e300;
  lastError_.clear();
  state_ = "sampling";
  pendingStartBuzz_ = targetSerial_;
  dirty_ = true;
  return true;
}

void SpaceCalibrator::Cancel() {
  samples_.clear();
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
    }
    samples_.clear();
    instantAligned_ = false;
  }
  if (enabled && contTrackerSerial_.empty()) {
    if (error) *error = "请选择绑头参考追踪器";
    return false;
  }

  continuous_ = enabled;
  coastingFrozen_ = false;
  liveOffsetMm_.reset();
  lastError_.clear();
  samples_.clear();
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
  instantAligned_ = false;
  coastingFrozen_ = false;
  liveOffsetMm_.reset();
  samples_.clear();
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
  if (enabled.has_value() && *enabled != enabled_) {
    enabled_ = *enabled;
    changed = true;
    if (!enabled_) {
      coastingFrozen_ = false;
      liveOffsetMm_.reset();
    } else if (continuous_ && !contTrackerSerial_.empty()) {
      instantAligned_ = false;
      state_ = mountLearned_ ? (hasCalibration_ ? "aligned" : "idle") : "learning_mount";
    }
  }
  if (autoApply.has_value() && *autoApply != autoApply_) {
    autoApply_ = *autoApply;
    changed = true;
    if (autoApply_ && !hasCalibration_) {
      ApplyRoomSlot(CurrentSlotKey());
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
  manual_ = {};
  samples_.clear();
  lastError_.clear();
  coastingFrozen_ = false;
  instantAligned_ = false;
  liveOffsetMm_.reset();
  continuous_ = false;
  state_ = "idle";
  dirty_ = true;
}

void SpaceCalibrator::Step(double now,
                           const CalibRefPose* hmd,
                           const std::vector<CalibRefPose>& externalRefs,
                           const std::vector<CalibTargetPose>& targets) {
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

    const int targetCount = SamplesTargetForSpeed(speed_);
    if (static_cast<int>(samples_.size()) >= targetCount) {
      state_ = "computing";
      Eigen::Isometry3d solvedY, solvedC;
      double rmsMm = 0.0;
      std::string err;
      if (SolveSpaceCalibration(samples_, &solvedY, &solvedC, &rmsMm, &err)) {
        y_ = solvedY;
        hasCalibration_ = true;
        rmsErrorMm_ = rmsMm;
        state_ = "aligned";
        lastError_.clear();
        pendingSuccessBuzz_ = targetSerial_;
        SaveToCurrentSlot();
        dirty_ = true;
      } else {
        state_ = "error";
        lastError_ = err;
      }
    }
    return;
  }

  // ---- 模式 2：绑头持续校准 ----
  if (continuous_ && enabled_ && !contTrackerSerial_.empty()) {
    const CalibTargetPose* tgt = findTarget(contTrackerSerial_);
    if (!hmd || !hmd->connected || !hmd->valid || !IsFiniteIsometry(hmd->rawFromRef)) {
      liveOffsetMm_.reset();
      return;
    }
    if (!tgt || !tgt->connected) {
      coastingFrozen_ = false;
      liveOffsetMm_.reset();
      state_ = mountLearned_ ? (hasCalibration_ ? "aligned" : "idle") : "learning_mount";
      return;
    }

    // 核心防飘光学门控：必须处于纯光学 Tracking 且至少被 1 个基站照亮；若 Coasting 遮挡或丢光则立即冻结！
    const bool opticalValid = tgt->valid && tgt->state == TrackingState::Tracking &&
                              tgt->basesSeen >= 1 && IsFiniteIsometry(tgt->worldFromTarget);
    if (!opticalValid) {
      coastingFrozen_ = true;
      state_ = "frozen_coasting";
      liveOffsetMm_.reset();
      return;
    }

    coastingFrozen_ = false;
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

      // 收集满目标样本数（60 帧，处于 45..100 区间）后尝试自动解算支架偏移 C 与房间变换 Y
      if (static_cast<int>(samples_.size()) >= kMountLearnTarget) {
        Eigen::Isometry3d solvedY, solvedC;
        double rmsMm = 0.0;
        std::string err;
        if (SolveSpaceCalibration(samples_, &solvedY, &solvedC, &rmsMm, &err) && rmsMm < 60.0) {
          mountC_ = solvedC;
          mountTrackerSerial_ = contTrackerSerial_;
          mountLearned_ = true;
          y_ = solvedY;
          hasCalibration_ = true;
          instantAligned_ = true;
          rmsErrorMm_ = rmsMm;
          lastContTime_ = now;
          liveOffsetMm_ = 0.0;
          state_ = "aligned";
          lastError_.clear();
          samples_.clear();
          SaveToCurrentSlot();
          lastAutoSaveTime_ = now;
          dirty_ = true;
        }
      }
      return;
    }

    // mountLearned == true：支架偏移已知
    state_ = "aligned";
    if (!calmMotion) return;

    // 瞬时理想变换：A_t * C = Y_inst * B_t  =>  Y_inst = A_t * C * B_t^-1
    const Eigen::Isometry3d expectedTargetInRaw = hmd->rawFromRef * mountC_;
    const Eigen::Isometry3d yInst = expectedTargetInRaw * tgt->worldFromTarget.inverse();
    if (!IsFiniteIsometry(yInst)) return;

    if (!instantAligned_ || !hasCalibration_) {
      // 开机 0 秒瞬时对齐！第 1 帧有效光学数据即刻精确恢复
      y_ = yInst;
      hasCalibration_ = true;
      instantAligned_ = true;
      lastContTime_ = now;
      liveOffsetMm_ = 0.0;
      SaveToCurrentSlot();
      lastAutoSaveTime_ = now;
      dirty_ = true;
      return;
    }

    const double dt = (lastContTime_ > -1e200) ? std::clamp(now - lastContTime_, 0.0, 0.25) : 0.0;
    lastContTime_ = now;
    if (dt > 0.0) {
      const double alpha = 1.0 - std::exp(-dt / kContinuousTauSec);
      Eigen::Quaterniond qCur(y_.linear());
      Eigen::Quaterniond qTarget(yInst.linear());
      qCur.normalize();
      qTarget.normalize();
      const Eigen::Quaterniond qNext = qCur.slerp(alpha, qTarget).normalized();

      // 围绕当前绑头追踪器中心平滑过渡平移，消除远原点旋转杠杆效应
      const Eigen::Vector3d pB = tgt->worldFromTarget.translation();
      const Eigen::Vector3d mappedCur = y_ * pB;
      const Eigen::Vector3d mappedTarget = yInst * pB;
      const Eigen::Vector3d mappedNext = mappedCur + alpha * (mappedTarget - mappedCur);

      y_.linear() = qNext.toRotationMatrix();
      y_.translation() = mappedNext - y_.linear() * pB;
    }

    const Eigen::Vector3d currentMapped = (y_ * tgt->worldFromTarget).translation();
    liveOffsetMm_ = (expectedTargetInRaw.translation() - currentMapped).norm() * 1000.0;

    // 周期性节流写盘（每 30s 且漂移修正超过 5mm 或 0.5° 时才保存，避免频繁磁盘写入）
    if (now - lastAutoSaveTime_ >= 30.0) {
      const double posMoved = (y_.translation() - lastSavedY_.translation()).norm();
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

  t.rmsErrorMm = rmsErrorMm_;
  t.liveOffsetMm = liveOffsetMm_;
  t.roomId = roomId_;
  t.autoApply = autoApply_;
  t.manual = manual_;
  t.lastError = lastError_;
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
      {"roomId", t.roomId},
      {"autoApply", t.autoApply},
      {"manual", ManualToJson(t.manual)},
      {"lastError", t.lastError},
  };
}

}  // namespace lh::openvr
