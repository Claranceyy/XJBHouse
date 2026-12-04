// 原生内置 SpaceCalibrator 空间校准引擎：
//  1) 单次 8 字手眼/世界标定 (A_k * C = Y * B_k，SVD 旋转轴配准 + 线性最小二乘平移)
//  2) 绑头追踪器持续校准 (支架偏移 C 自动学习、开机 0 秒瞬时对齐、Coasting 光学遮挡冻结保护)
//  3) 手动空间微调 (X/Y/Z cm、Yaw/Pitch/Roll deg、Scale %) 与按房间 settings.json 持久化
#pragma once

#include <Eigen/Geometry>
#include <nlohmann/json.hpp>

#include <optional>
#include <string>
#include <map>
#include <vector>

#include "lh/session.hpp"

namespace lh::openvr {

// 手动空间微调参数
struct SpaceCalibManual {
  double xCm = 0.0;
  double yCm = 0.0;
  double zCm = 0.0;
  double yawDeg = 0.0;
  double pitchDeg = 0.0;
  double rollDeg = 0.0;
  double scalePct = 100.0;  // 80.0 .. 120.0

  bool IsIdentity() const;
  void Clamp();
  bool operator==(const SpaceCalibManual& o) const;
};

// 遥测输出快照（严格对应前端 SpaceCalibState JSON 契约）
struct SpaceCalibTelemetry {
  bool enabled = true;
  bool active = false;
  std::string mode = "static";       // "static" | "continuous"
  std::string state = "idle";        // "idle"|"sampling"|"computing"|"learning_mount"|"aligned"|"frozen_coasting"|"error"
  std::string speed = "normal";      // "fast" | "normal" | "slow"
  std::string refSerial = "hmd";
  std::string targetSerial;
  bool continuous = false;
  std::string contTrackerSerial;
  bool hideHeadTracker = false;
  bool mountLearned = false;
  bool coastingFrozen = false;
  double progress = 0.0;
  int samplesCollected = 0;
  int samplesTarget = 150;
  double rmsErrorMm = 0.0;
  std::optional<double> liveOffsetMm;
  std::string roomId;
  bool autoApply = true;
  SpaceCalibManual manual;
  std::string lastError;
};

// 参考设备位姿输入（SteamVR Raw 空间 mDeviceToAbsoluteTracking）
struct CalibRefPose {
  std::string serial;
  bool connected = false;
  bool valid = false;
  double angularSpeedRad = 0.0;
  Eigen::Isometry3d rawFromRef = Eigen::Isometry3d::Identity();
};

// 目标 Lighthouse 设备位姿输入（liblh 纯光学 world 空间 worldFromHead）
struct CalibTargetPose {
  std::string serial;
  bool connected = false;
  bool valid = false;
  TrackingState state = TrackingState::Uninitialized;
  int basesSeen = 0;
  double angularSpeedRad = 0.0;
  Eigen::Isometry3d worldFromTarget = Eigen::Isometry3d::Identity();
};

// 配对采样帧
struct CalibSamplePair {
  Eigen::Isometry3d rawFromRef = Eigen::Isometry3d::Identity();
  Eigen::Isometry3d worldFromTarget = Eigen::Isometry3d::Identity();
};

// 独立暴露的刚体手眼/世界解算器（便于直接单元测试验证数学精度）：
// 求解 A_k * C = Y * B_k，返回 Y (hmdRawFromLhWorld)、C (refFromTarget) 与拟合 RMS 残差 (mm)。
bool SolveSpaceCalibration(const std::vector<CalibSamplePair>& samples,
                           Eigen::Isometry3d* outY,
                           Eigen::Isometry3d* outC,
                           double* outRmsErrorMm,
                           std::string* outError);

class SpaceCalibrator {
 public:
  SpaceCalibrator() = default;

  // JSON 持久化读写（对应 settings.json 中的 "spaceCalibration" 字段）
  void LoadFromJson(const nlohmann::json& j);
  nlohmann::json ToJson() const;

  // 更新当前房间 ID（若暂为空则使用通用槽，待 roomId 就绪时自动迁移/加载关联槽）
  void SetRoomId(const std::string& roomId);

  // 命令接口
  bool StartStatic(const std::string& refSerial, const std::string& targetSerial,
                   const std::string& speed, std::string* error);
  void Cancel();
  bool SetContinuous(bool enabled, const std::optional<std::string>& trackerSerial,
                     const std::optional<bool>& hideTracker, std::string* error);
  void ResetMount();
  void SetManual(const SpaceCalibManual& manual);
  void ResetManual();
  void SetEnabled(std::optional<bool> enabled, std::optional<bool> autoApply);
  void ClearCurrentRoom();

  // 主循环驱动步进：
  //  - hmd: index 0 头显的 Raw 位姿（无头显时 nullptr）
  //  - findExternalRef: 按 serial 查找外部控制器/追踪器的 Raw 位姿（用于静态校准参考设备）
  //  - findTarget: 按 serial 查找 liblh 设备的纯光学 world 位姿
  void Step(double now,
            const CalibRefPose* hmd,
            const std::vector<CalibRefPose>& externalRefs,
            const std::vector<CalibTargetPose>& targets);

  // 当前校准是否激活接管空间变换
  bool Active() const;
  bool Enabled() const { return enabled_; }
  bool AutoApply() const { return autoApply_; }

  // 计算最终作用于驱动的 rawFromWorld（叠加 manual 旋转与位移）和空间缩放因子 scale
  Eigen::Isometry3d EffectiveRawFromWorld(const Eigen::Isometry3d& fallbackRawFromWorld) const;
  double EffectiveScale() const;

  // 判断某个本驱动追踪器是否应从 SteamVR 实时隐藏（启用持续校准且开启 hideHeadTracker）
  bool ShouldHideTracker(const std::string& serial) const;

  // 是否有待写入 settings.json 的持久化变更
  bool TakeDirty();

  // 手柄震动反馈信号：采样开始短震一次，静态校准完成双震反馈
  std::string TakeStartBuzzSerial();
  std::string TakeSuccessBuzzSerial();

  // 导出遥测状态与 JSON
  SpaceCalibTelemetry Telemetry() const;
  static nlohmann::json TelemetryToJson(const SpaceCalibTelemetry& t);

  static int SamplesTargetForSpeed(const std::string& speed);
  static constexpr int kMountLearnTarget = 60;
  static constexpr double kContinuousTauSec = 1.5;
  static constexpr double kMaxAngularSpeedRad = 4.0;

 private:
  struct RoomSlot {
    bool hasY = false;
    Eigen::Isometry3d y = Eigen::Isometry3d::Identity();
    double rmsErrorMm = 0.0;
    SpaceCalibManual manual;
  };

  std::string CurrentSlotKey() const { return roomId_.empty() ? std::string("default") : roomId_; }
  void SaveToCurrentSlot();
  void ApplyRoomSlot(const std::string& key);
  static Eigen::Isometry3d ApplyManualTransform(const Eigen::Isometry3d& baseY, const SpaceCalibManual& m);

  bool enabled_ = true;
  bool autoApply_ = true;
  std::string speed_ = "normal";
  std::string refSerial_ = "hmd";
  std::string targetSerial_;

  bool continuous_ = false;
  std::string contTrackerSerial_;
  bool hideHeadTracker_ = false;

  bool mountLearned_ = false;
  std::string mountTrackerSerial_;
  Eigen::Isometry3d mountC_ = Eigen::Isometry3d::Identity();

  bool hasCalibration_ = false;
  Eigen::Isometry3d y_ = Eigen::Isometry3d::Identity();
  Eigen::Isometry3d lastSavedY_ = Eigen::Isometry3d::Identity();
  double lastAutoSaveTime_ = -1e300;
  double rmsErrorMm_ = 0.0;
  SpaceCalibManual manual_;

  std::string state_ = "idle";
  std::string lastError_;
  bool coastingFrozen_ = false;
  bool instantAligned_ = false;
  double lastContTime_ = -1e300;
  std::optional<double> liveOffsetMm_;

  std::vector<CalibSamplePair> samples_;
  double lastSampleTime_ = -1e300;

  std::string roomId_;
  std::map<std::string, RoomSlot> rooms_;
  bool dirty_ = false;

  std::string pendingStartBuzz_;
  std::string pendingSuccessBuzz_;
};

}  // namespace lh::openvr
