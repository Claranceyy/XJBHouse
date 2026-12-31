// 原生内置 SpaceCalibrator 空间校准引擎：
//  1) 单次 8 字手眼/世界标定 (A_k * C = Y * B_k，SVD 旋转轴配准 + 线性最小二乘平移)
//  2) 绑头追踪器持续校准 (支架偏移 C 自动学习、稳定后快速对齐、Coasting 光学遮挡冻结保护)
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
  bool staticSaved = false;      // 当前房间有可恢复的单次校准或微调
  bool continuousSaved = false;  // 当前房间和绑头追踪器有可恢复的连续校准或微调
  bool coastingFrozen = false;
  double progress = 0.0;
  int samplesCollected = 0;
  int samplesTarget = 150;
  double rmsErrorMm = 0.0;
  std::optional<double> liveOffsetMm;
  int axisCoveragePct = -1;          // -1 未知/未校准，0..100 多轴旋转覆盖度
  int qualityScore = 0;              // 0..100 综合校准数据质量分
  std::string qualityGrade = "none"; // "none"|"excellent"|"good"|"fair"|"poor"
  std::string qualityHint;
  bool needsMultiAxisHint = false;   // 采样/学习中旋转轴偏单一时为 true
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
  double timestamp = 0.0;
};

// 标定求解质量诊断指标
struct CalibSolveMetrics {
  double rmsErrorMm = 0.0;
  double axisSpreadRatio = 0.0;       // 旋转轴协方差奇异值比 sv(1)/sv(0)
  double posCondRatio = 0.0;          // 平移矩阵最小/最大奇异值比 gsv(5)/gsv(0)
  double estimatedLagMs = 0.0;        // 自动对齐估算的串流时延 (ms，正值表示参考端滞后目标端)
  double mountOffsetMm = 0.0;         // 解算出的两设备安装中心间距 ||t_C|| (mm)
  int axisCoveragePct = 0;            // 0..100 多轴几何覆盖度
  int qualityScore = 0;               // 0..100 综合评分
  std::string qualityGrade = "none";  // "none"|"excellent"|"good"|"fair"|"poor"
  std::string qualityHint;
};

// 独立暴露的刚体手眼/世界解算器（便于直接单元测试验证数学精度）：
// 求解 A_k * C = Y * B_k，返回 Y (hmdRawFromLhWorld)、C (refFromTarget) 与拟合 RMS 残差 (mm)。
bool SolveSpaceCalibration(const std::vector<CalibSamplePair>& samples,
                           Eigen::Isometry3d* outY,
                           Eigen::Isometry3d* outC,
                           double* outRmsErrorMm,
                           std::string* outError,
                           CalibSolveMetrics* outMetrics = nullptr);

// 带串流时延自动对齐的刚体解算器：在原始高频轨迹 rawStream 上搜索最佳时间偏移 Δt，
// 对目标端 B(t - Δt) 做 SE(3) 插值重配对后再进行抗野值联合精解。
bool SolveSpaceCalibrationWithTimeSync(const std::vector<CalibSamplePair>& samples,
                                       const std::vector<CalibSamplePair>& rawStream,
                                       Eigen::Isometry3d* outY,
                                       Eigen::Isometry3d* outC,
                                       double* outRmsErrorMm,
                                       std::string* outError,
                                       CalibSolveMetrics* outMetrics = nullptr);

class SpaceCalibrator {
 public:
  SpaceCalibrator() = default;

  // JSON 持久化读写（对应 settings.json 中的 "spaceCalibration" 字段）
  void LoadFromJson(const nlohmann::json& j);
  // 外部离线/独立桥接修改 settings.json 时的热同步（保留内存中已学支架偏移与实时平滑矩阵）
  void SyncExternalConfig(const nlohmann::json& j);
  nlohmann::json ToJson() const;

  // 首次识别时接收通用槽。已知房间暂时失去 ID 时暂停应用，保留原槽等待恢复。
  void SetRoomId(const std::string& roomId);
  // 暂停旧房间的变换和采样，等待重新学习后的房间 ID。保留已保存的房间供恢复。
  void BeginRoomRelearn();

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
  // 判断某个本驱动追踪器是否为受保护的绑头持续校准参考器（阻止 SteamVR 空闲待机自动关机）
  bool IsProtectedHeadTracker(const std::string& serial) const;
  // 通知宿主发生了显式重置中心事件（StandingZeroPoseReset / SeatedZeroPoseReset / ChaperoneUniverseHasChanged）
  void NotifyHostRecenter();

  // 轻量运行态查询（供驱动高频主循环节流判断，避免每 0.5ms 构造完整 Telemetry）
  bool IsContinuousMode() const { return enabled_ && continuous_ && !contTrackerSerial_.empty(); }
  bool IsSamplingOrLearning() const {
    return enabled_ && ((!continuous_ && state_ == "sampling") ||
                        (continuous_ && !contTrackerSerial_.empty() && !mountLearned_));
  }
  bool IsCoastingFrozen() const { return coastingFrozen_; }
  const std::string& ContinuousTrackerSerial() const { return contTrackerSerial_; }
  // 返回当前需豁免手感滑条平滑/静止锁/抑过冲的追踪器序列号（绑头持续校准 TK，或静态采样中的校准设备）
  std::vector<std::string> CalibrationExemptSerials() const {
    std::vector<std::string> out;
    if (!enabled_) return out;
    if (continuous_) {
      if (!contTrackerSerial_.empty()) out.push_back(contTrackerSerial_);
    } else if (state_ == "sampling") {
      if (!targetSerial_.empty()) out.push_back(targetSerial_);
      if (!refSerial_.empty() && refSerial_ != "hmd" && refSerial_ != targetSerial_) out.push_back(refSerial_);
    }
    return out;
  }

  // 切换头显或关闭驱动时，补存尚未到 30 秒写盘间隔的连续校准结果。
  void SaveLiveAlignment();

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
  static constexpr double kStaticMinSampleIntervalSec = 0.040;
  static constexpr double kStaticMaxAngularSpeedRad = 3.8;
  static constexpr double kStaticMaxLinearSpeedMps = 1.85;
  static constexpr double kStaticMaxRmsMm = 45.0;
  static constexpr double kStaticMaxMountOffsetM = 0.45;
  static constexpr double kContinuousTauSec = 1.5;
  static constexpr double kContinuousTiltTauSec = 6.0;
  static constexpr double kMaxAngularSpeedRad = 4.0;
  static constexpr double kRecenterJumpMm = 250.0;
  static constexpr double kRecenterJumpDeg = 20.0;
  static constexpr int kRecenterConfirmFrames = 3;
  static constexpr double kOutlierFreezeMm = 150.0;
  static constexpr double kOutlierFreezeDeg = 12.0;
  static constexpr double kReconnectWarmupSec = 1.60;
  static constexpr double kCoastingWarmupSec = 0.35;
  static constexpr double kOutlierConfirmSec = 2.50;
  static constexpr double kPostOutageConfirmSec = 1.00;

 private:
  struct RoomSlot {
    bool hasY = false;
    Eigen::Isometry3d y = Eigen::Isometry3d::Identity();
    double rmsErrorMm = 0.0;
    int axisCoveragePct = -1;
    SpaceCalibManual manual;
    std::string trackerSerial;  // 记录连续校准时使用的绑头追踪器
  };
  using RoomSlots = std::map<std::string, RoomSlot>;
  static RoomSlots ReadSlots(const nlohmann::json& slots, const std::string& tracker);
  static nlohmann::json WriteSlots(const RoomSlots& slots);
  RoomSlots& CurrentSlots() { return continuous_ ? continuousRooms_ : rooms_; }
  bool MatchesTracker(const RoomSlot& slot, bool continuous) const {
    return !continuous || (!contTrackerSerial_.empty() && slot.trackerSerial == contTrackerSerial_);
  }
  void BindInitialRoom();
  void ResetCaptureState();
  void SelectMode(bool continuous, const std::string& tracker);

  struct ContinuousCorrection {
    Eigen::Isometry3d target;
    double since;
    double lastSampleTime;
    double weightedTime = 0.0;
  };

  const std::string& CurrentSlotKey() const {
    static const std::string fallback("default");
    return roomId_.empty() ? fallback : roomId_;
  }
  bool IsStaticRefHmd(const CalibRefPose* hmd) const;
  void ClearSamplingBuffers();
  void SaveToCurrentSlot();
  void ApplyRoomSlot(const std::string& key);
  void ResetContinuousRuntimeState();
  std::optional<ContinuousCorrection> ObserveContinuousCorrection(
      double now, const Eigen::Isometry3d& target, const Eigen::Vector3d& trackerPosition, double motionWeight);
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
  double mountRmsErrorMm_ = 0.0;
  int mountAxisCoveragePct_ = -1;

  bool hasCalibration_ = false;
  Eigen::Isometry3d y_ = Eigen::Isometry3d::Identity();
  Eigen::Isometry3d lastSavedY_ = Eigen::Isometry3d::Identity();
  double lastAutoSaveTime_ = -1e300;
  double rmsErrorMm_ = 0.0;
  int axisCoveragePct_ = -1;
  bool liveNeedsMultiAxis_ = false;
  std::string liveQualityHint_;
  SpaceCalibManual manual_;

  std::string state_ = "idle";
  std::string lastError_;
  bool coastingFrozen_ = false;
  bool instantAligned_ = false;
  int recenterCalmFrames_ = 0;
  bool recenterFromHmd_ = false;
  Eigen::Isometry3d recenterCandidateY_ = Eigen::Isometry3d::Identity();
  bool wasDisconnected_ = false;
  bool wasCoasting_ = false;
  double recoveryReadyAt_ = -1e300;
  bool hasLastStepPose_ = false;
  double lastStepTime_ = -1e300;
  Eigen::Isometry3d lastHmdRaw_ = Eigen::Isometry3d::Identity();
  Eigen::Isometry3d lastTargetWorld_ = Eigen::Isometry3d::Identity();
  bool hasGoodAnchor_ = false;
  double lastGoodTime_ = -1e300;
  Eigen::Isometry3d lastGoodHmdRaw_ = Eigen::Isometry3d::Identity();
  Eigen::Isometry3d lastGoodTargetWorld_ = Eigen::Isometry3d::Identity();
  bool hasOutlierCandidate_ = false;
  Eigen::Isometry3d outlierCandidateY_ = Eigen::Isometry3d::Identity();
  double outlierStableSince_ = -1e300;
  bool hostRecenterPending_ = false;
  double hostRecenterUntil_ = -1e300;
  std::optional<ContinuousCorrection> continuousCorrection_;
  std::optional<double> liveOffsetMm_;

  std::vector<CalibSamplePair> samples_;
  std::vector<CalibSamplePair> rawStream_;
  double lastSampleTime_ = -1e300;
  double lastRawStreamTime_ = -1e300;
  int staticMismatchStreak_ = 0;
  bool staticRefIsHmd_ = true;

  std::string roomId_;
  RoomSlots rooms_, continuousRooms_;
  bool waitingForRoom_ = false;  // 已知房间丢失 ID 后，禁止采集进 default
  bool dirty_ = false;

  std::string pendingStartBuzz_;
  std::string pendingSuccessBuzz_;
};

}  // namespace lh::openvr
