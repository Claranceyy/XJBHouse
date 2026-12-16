#pragma once

#include <array>
#include <atomic>
#include <cstdint>
#include <functional>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include <nlohmann/json.hpp>

#include "openvr/face_tracking_osc.hpp"
#include "openvr/face_tracking_types.hpp"
#include "openvr/pico_eye_proto.hpp"

namespace lh::face {

// Adaptive 1€ (One-Euro) low-pass filter: jitter-free at rest, near-zero lag on fast saccades.
class OneEuroFilter1D {
 public:
  void Reset();
  float Filter(float x, double dtSec, float minCutoff, float beta, float dCutoff = 1.0f);

 private:
  bool initialized_ = false;
  float xPrev_ = 0.0f;
  float dxPrev_ = 0.0f;
};

struct EyeGazePair {
  bool leftValid = false;
  bool rightValid = false;
  float leftX = 0.0f;      // [-1, 1], +X = right
  float leftY = 0.0f;      // [-1, 1], +Y = up
  float rightX = 0.0f;
  float rightY = 0.0f;
  bool hasOpenness = false;
  float leftOpen = 1.0f;   // [0, 1], 1 = open, 0 = closed
  float rightOpen = 1.0f;
  bool hasDilation = false;
  float dilation = 0.5f;   // [0, 1] normalized pupil dilation
  bool hasRawVec = false;
  float leftVecUnity[3]{0.0f, 0.0f, 1.0f};   // +Z forward (VRChat / Unity /tracking/eye/LeftRightVec)
  float rightVecUnity[3]{0.0f, 0.0f, 1.0f};
};

// Binary-exact Virtual Desktop shared memory FaceState ("VirtualDesktop.BodyState").
// Matches guygodin/VirtualDesktop.VRCFaceTracking FaceState.cs + Pose.cs + Quaternion.cs.
struct VdQuaternion {
  float x = 0.0f;
  float y = 0.0f;
  float z = 0.0f;
  float w = 1.0f;
};

struct VdVector3 {
  float x = 0.0f;
  float y = 0.0f;
  float z = 0.0f;
};

struct VdPose {
  VdQuaternion orientation{};
  VdVector3 position{};
};

struct VdFaceState {
  uint8_t faceFlags = 0;
  uint8_t isEyeFollowingBlendshapesValid = 0;
  uint8_t pad0[2]{};
  float expressionWeights[70]{};
  float expressionConfidences[2]{};
  uint8_t leftEyeIsValid = 0;
  uint8_t rightEyeIsValid = 0;
  uint8_t pad1[2]{};
  VdPose leftEyePose{};
  VdPose rightEyePose{};
  float leftEyeConfidence = 0.0f;
  float rightEyeConfidence = 0.0f;
};

static_assert(sizeof(VdPose) == 28, "VdPose must match 7 floats (28 bytes)");
static_assert(sizeof(VdFaceState) == 360, "VdFaceState must match VirtualDesktop.BodyState layout (360 bytes)");

// Converts a Virtual Desktop / OpenXR eye orientation quaternion to normalized Cartesian gaze [-1, 1].
void VdQuaternionToGaze(const VdQuaternion& q, float* outGazeX, float* outGazeY);

// Computes all derived/combined Unified Expressions v2 parameters from primary UE channels.
void FinalizeDerivedUeParams(std::array<float, kUeCount>& out);

// Maps 70 OpenXR XR_FB_face_tracking2 weights (Quest Pro / VD / Steam Link) + eye gaze to UE v2.
void MapFbFace2ToUe(
    const float fb[70],
    uint8_t faceFlags,
    const EyeGazePair& eye,
    std::array<float, kUeCount>& out);

// Maps 52 PICO wire-order blendshapes (PICO 4 Pro / PICO Space Pro / PICO Connect 29765) to UE v2.
void MapPico52ToUe(
    const float pico[52],
    const EyeGazePair* nativeEye,
    std::array<float, kUeCount>& out);

// Maps 52 standard Apple ARKit blendshapes (LiveLinkFace / MeowFace / /xjb/arkit52) to UE v2.
void MapArkit52ToUe(
    const float arkit[52],
    const EyeGazePair* nativeEye,
    std::array<float, kUeCount>& out);

// Decodes PICO Connect (Header16 >= 908 bytes) or headerless (BodyOnly == 892 bytes) UDP packets.
bool DecodePicoUdpPacket(const uint8_t* data, size_t len, std::array<float, 52>& outShapes);

// Decodes Apple LiveLinkFace v6 UDP binary packets (default port 11111).
bool DecodeLiveLinkUdpPacket(
    const uint8_t* data,
    size_t len,
    std::array<float, 52>& outArkit,
    EyeGazePair* outEye);

// Decodes Android MeowFace JSON UDP packets (default port 21412).
bool DecodeMeowFaceUdpPacket(
    const uint8_t* data,
    size_t len,
    std::array<float, 52>& outArkit,
    EyeGazePair* outEye);

// Converts a PICO Connect 20.x native 3D eye sample into normalized EyeGazePair + Unity +Z rays.
// Pure physical normalization (zero expressive enhancement or smoothing).
bool PicoEyeSampleToGazePair(const PicoEyeSample& sample, EyeGazePair& out);

// History-backed blink gaze hold & rebound handoff stabilizer for avatar/OSC eye gaze.
// Suppresses Bell's phenomenon upward spikes during blink entry/exit with hysteresis,
// fast-drop rollback, 60 ms rebound blend, 1500 ms long-close sleep release, and
// 160 ms intentional half-lidded release (never freezes gaze when squinting/peeking).
class BlinkGazeHoldFilter {
 public:
  static constexpr size_t kHistory = 64;

  struct Result {
    bool holding = false;
    bool blending = false;
    bool hasOutput = false;
    float yawDeg = 0.0f;
    float pitchDeg = 0.0f;
    float vergenceHalfDeg = 0.0f;
  };

  void Reset();

  Result Process(
      int64_t nowMs,
      float openness,
      bool hasOpenness,
      bool hasLiveGaze,
      float liveYawDeg,
      float livePitchDeg,
      float liveVergenceHalfDeg,
      bool enabled = true,
      float blinkEnterThreshold = 0.22f);

 private:
  struct Sample {
    int64_t tsMs = 0;
    float openness = 1.0f;
    bool valid = false;
    float yawDeg = 0.0f;
    float pitchDeg = 0.0f;
    float vergenceHalfDeg = 0.0f;
  };

  void Push(const Sample& sample);
  float MaxOpenness(int64_t nowMs, int64_t windowMs) const;
  const Sample* LastOpen(float floorOpenness) const;

  std::array<Sample, kHistory> history_{};
  size_t head_ = 0;
  size_t count_ = 0;

  bool holding_ = false;
  bool everDeepClosed_ = false;
  int64_t holdStartMs_ = 0;
  int64_t reopenMs_ = 0;
  float heldBaseline_ = 1.0f;
  bool blocked_ = false;
  Sample held_{};

  bool blending_ = false;
  int64_t blendStartMs_ = 0;
  Sample blendFrom_{};
};

// Stateful PICO Space Pro eye fusion & stabilizer for OSC / VRChat / UI output
// (SteamVR OpenVR `/eyetracking` ETFR passthrough remains pure 1:1 native).
// Fuses UDP 29765 smooth analog EyeBlinkL/R (eliminating native protobuf 0/1 quantization)
// with native 3D binocular gaze, wink symmetric-collapse latch, divergence clamp,
// epipolar pitch alignment, single-eye gaze borrowing, blink gaze hold, and pupil NaN hold.
struct PicoSpaceProEyeInput {
  const PicoEyeSample* nativeEye = nullptr;
  bool nativeFresh = false;
  const std::array<float, 52>* picoShapes = nullptr;
  bool shapesFresh = false;
  int64_t nowMs = 0;
};

struct PicoSpaceProEyeOutput {
  bool eyeValid = false;
  EyeGazePair gaze{};
  bool holdingBlinkGaze = false;
};

class PicoSpaceProEyeProcessor {
 public:
  void Reset();
  PicoSpaceProEyeOutput Process(const PicoSpaceProEyeInput& in);

 private:
  void ResetTemporalState();

  bool hasTime_ = false;
  int64_t lastNowMs_ = 0;

  // PICO Wink symmetric-collapse latch + asymmetric fast-close / smooth-open eyelid filter
  bool blinkInit_ = false;
  float filtBlinkL_ = 0.0f;
  float filtBlinkR_ = 0.0f;
  bool winkLatchArmed_ = false;
  float latchedBlinkL_ = 0.0f;
  float latchedBlinkR_ = 0.0f;

  // 3D gaze blink-hold & smooth vergence state
  BlinkGazeHoldFilter blinkGazeHold_{};
  float lastGeomVergenceHalfDeg_ = 0.0f;
  bool vergenceFilterInit_ = false;
  float filtVergenceHalfDeg_ = 0.0f;

  // Pupil diameter blink/NaN hold + smoothing
  bool hasPupil_ = false;
  float filtPupilMm_ = 4.0f;
};

// Combines an optional eye-region UE snapshot with an optional face/mouth UE snapshot.
void MixDualSourceUe(
    const std::array<float, kUeCount>* eyeUe,
    const std::array<float, kUeCount>* faceUe,
    std::array<float, kUeCount>& out);

// Pure phase-tracking deadline pacer for FaceTrackingEngine OSC emission.
// Decouples input consumption from rate limiting: incoming frames mark `pending`,
// jittered frames within ±20% of `maxSendHz` (~±2.2ms at 90Hz) emit immediately
// without dropping or ratcheting phase, deferred frames flush on deadline, and
// long-term emission rate stays strictly <= maxSendHz even under dual-stream floods.
struct FrameSendPacer {
  using Clock = std::chrono::steady_clock;

  bool initialized = false;
  bool pending = false;
  Clock::time_point nextSend{};

  void Reset() {
    initialized = false;
    pending = false;
    nextSend = Clock::time_point{};
  }

  void MarkPending() { pending = true; }

  static Clock::duration IntervalForHz(int maxSendHz) {
    const int hz = std::clamp(maxSendHz, 30, 120);
    return std::chrono::duration_cast<Clock::duration>(
        std::chrono::duration<double>(1.0 / static_cast<double>(hz)));
  }

  static Clock::duration JitterSlackForHz(int maxSendHz) {
    return IntervalForHz(maxSendHz) / 5;
  }

  bool TryConsume(Clock::time_point now, int maxSendHz, bool forceSync) {
    if (!pending && !forceSync) return false;
    const auto interval = IntervalForHz(maxSendHz);
    const auto slack = interval / 5;
    if (!initialized || forceSync) {
      initialized = true;
      pending = false;
      nextSend = now + interval;
      return true;
    }
    if (now + slack >= nextSend) {
      pending = false;
      if (now > nextSend + slack) {
        nextSend = now + interval;
      } else {
        nextSend += interval;
      }
      return true;
    }
    return false;
  }

  int64_t PendingWaitUs(Clock::time_point now, int maxSendHz) const {
    if (!pending) return -1;
    if (!initialized) return 0;
    const auto slack = JitterSlackForHz(maxSendHz);
    if (now + slack >= nextSend) return 0;
    const auto rem = nextSend - now;
    return std::max<int64_t>(0, std::chrono::duration_cast<std::chrono::microseconds>(rem).count());
  }
};

// Main background engine hosted inside driver_lighthouse.
// Zero blocking on OpenVR RunFrame/Main threads; all I/O and OSC emission happen on worker thread.
class FaceTrackingEngine {
 public:
  FaceTrackingEngine();
  ~FaceTrackingEngine();

  FaceTrackingEngine(const FaceTrackingEngine&) = delete;
  FaceTrackingEngine& operator=(const FaceTrackingEngine&) = delete;

  void Start(const FaceTrackingConfig& initialConfig);
  void Stop();

  void UpdateConfig(const FaceTrackingConfig& cfg);
  FaceTrackingConfig Config() const;

  using SteamVrEyeGazeSink = std::function<void(const PicoOpenVrGazeSample&)>;
  using SteamVrEyeGazeStatusFn = std::function<bool()>;
  // level: 0=Info, 1=Warn, 2=Error
  using LogCallback = std::function<void(int level, const std::string& text)>;

  // Optional SteamVR-only pure native `/eyetracking` passthrough sink (registered by driver_lighthouse).
  // Never registered in XJBXR (XJBMocap reads OpenXR eye gaze natively for ETFR).
  void SetSteamVrEyeGazeSink(SteamVrEyeGazeSink sink, SteamVrEyeGazeStatusFn statusFn = nullptr);
  void SetLogCallback(LogCallback cb);

  void SetHmdContext(
      const std::string& model,
      const std::string& trackingSystem,
      const std::string& activity);

  FaceTrackingTelemetry SnapshotTelemetry() const;

  // Handles JSON telemetry commands (`cmd == "faceTracking"`).
  // Returns true on success; sets *configDirtyOut = true if settings.json should be persisted.
  bool HandleCommand(
      const nlohmann::json& j,
      std::string* errorOut,
      bool* configDirtyOut);

 private:
  void WorkerLoop();
  void EnsureSockets(const FaceTrackingConfig& cfg);
  void CloseInputSockets();
  void CloseOutSocket();
  void OpenWakeSocket();
  void CloseWakeSocket();
  void SignalWake();
  void DrainWakeSocket();
  void TryOpenVirtualDesktop();
  void CloseVirtualDesktop();
  bool PollVirtualDesktop(
      bool& outEyeValid,
      bool& outFaceValid,
      std::array<float, kUeCount>& outUe);
  bool DrainSteamLinkUdp(
      bool& outEyeValid,
      bool& outFaceValid,
      std::array<float, kUeCount>& outUe);
  bool DrainPicoUdp(
      bool& outEyeValid,
      bool& outFaceValid,
      std::array<float, kUeCount>& outUe);
  bool DrainCustomOscUdp(
      bool& outEyeValid,
      bool& outFaceValid,
      std::array<float, kUeCount>& outUe);
  bool DrainLiveLinkUdp(
      bool& outEyeValid,
      bool& outFaceValid,
      std::array<float, kUeCount>& outUe);
  bool DrainMeowFaceUdp(
      bool& outEyeValid,
      bool& outFaceValid,
      std::array<float, kUeCount>& outUe);
  bool DrainBabbleUdp(
      bool& outEyeValid,
      bool& outFaceValid,
      std::array<float, kUeCount>& outUe);
  void ProcessAndSendFrame(
      const FaceTrackingConfig& cfg,
      const std::string& sourceTag,
      const std::string& eyeSourceTag,
      const std::string& faceSourceTag,
      bool eyeValid,
      bool faceValid,
      const std::array<float, kUeCount>& rawUe,
      const EyeGazePair* nativeEyeVec,
      double dtSec,
      double processStartUs);
  void SyncDiscoveredOscTargets();
  static void OnPicoNativeEyeSampleStatic(
      const PicoEyeSample& sample,
      const PicoOpenVrGazeSample& openVrSample,
      bool hasValidGaze,
      void* userData);
  void OnPicoNativeEyeSample(
      const PicoEyeSample& sample,
      const PicoOpenVrGazeSample& openVrSample,
      bool hasValidGaze);
  void EmitSteamVrEyeGaze(const PicoOpenVrGazeSample& sample);
  void EmitLog(int level, const std::string& text) const;
  void SendOscUdp(const std::string& host, int port, const uint8_t* data, size_t len);
  void HandleAvatarChange(const std::string& avatarId);
  bool CheckVrcftConflict();

  mutable std::mutex cfgMu_;
  FaceTrackingConfig cfg_{};
  uint64_t cfgVersion_ = 1;
  bool reloadAvatarRequested_ = false;
  bool forceFullSyncRequested_ = false;

  mutable std::mutex hmdMu_;
  std::string hmdModel_;
  std::string hmdTrackingSystem_;
  std::string hmdActivity_ = "unknown";

  mutable std::mutex telMu_;
  FaceTrackingTelemetry tel_{};

  std::atomic<bool> stop_{false};
  std::atomic<bool> running_{false};
  std::thread worker_;

  // Worker-thread-only state (never accessed concurrently outside worker_)
  OscQueryServer oscQuery_;
  AvatarOscTable avatarTable_;
  OscBundleWriter bundleWriter_;

  std::array<OneEuroFilter1D, kUeCount> filters_{};
  std::array<float, kUeCount> steamLinkUe_{};
  std::array<float, 70> steamLinkFb_{};
  EyeGazePair steamLinkEye_{};
  bool steamLinkHasFb_ = false;
  bool steamLinkHasEye_ = false;

  std::array<float, kUeCount> customOscUe_{};
  bool customHasEye_ = false;
  bool customHasFace_ = false;
  std::string customPluginName_;

  std::array<float, kUeCount> babbleUe_{};
  float babbleTongueLeft_ = 0.0f;
  float babbleTongueRight_ = 0.0f;
  float babbleTongueUp_ = 0.0f;
  float babbleTongueDown_ = 0.0f;

  intptr_t sockSteamLink_ = -1;
  int boundSteamLinkPort_ = 0;
  intptr_t sockPico_ = -1;
  int boundPicoPort_ = 0;
  intptr_t sockCustomOsc_ = -1;
  int boundCustomOscPort_ = 0;
  bool boundCustomOscLan_ = false;
  intptr_t sockLiveLink_ = -1;
  int boundLiveLinkPort_ = 0;
  intptr_t sockMeowFace_ = -1;
  int boundMeowFacePort_ = 0;
  intptr_t sockBabble_ = -1;
  int boundBabblePort_ = 0;
  intptr_t sockOut_ = -1;
  std::string lastBindError_;

  // Loopback self-wake socket so native SDK eye callbacks, Stop(), and config updates
  // wake WorkerLoop's select() immediately instead of waiting on polling timeouts.
  std::mutex wakeMu_;
  intptr_t sockWake_ = -1;
  uint16_t wakePort_ = 0;
  std::atomic<bool> wakeSignaled_{false};

  // Per-port bind retry backoff (prevents 125-250/s bind() thrash when occupied)
  struct UdpRetryState {
    int lastFailedPort = 0;
    bool lastFailedLoopback = false;
    int64_t nextRetryMs = 0;
  };
  UdpRetryState retrySteamLink_{};
  UdpRetryState retryPico_{};
  UdpRetryState retryCustomOsc_{};
  UdpRetryState retryLiveLink_{};
  UdpRetryState retryMeowFace_{};
  UdpRetryState retryBabble_{};

#ifdef _WIN32
  bool wsaStarted_ = false;
#endif

  // Virtual Desktop MMF handles (Windows HANDLE stored as void* for cross-platform header)
  void* vdMapHandle_ = nullptr;
  const VdFaceState* vdView_ = nullptr;
  void* vdEventHandle_ = nullptr;
  uint64_t vdLastHash_ = 0;
  bool vdEventStuckSignaled_ = false;

  // VRChat native eye delta state
  float lastNativePitchL_ = -999.0f;
  float lastNativeYawL_ = -999.0f;
  float lastNativePitchR_ = -999.0f;
  float lastNativeYawR_ = -999.0f;
  float lastNativeVec_[6]{-999.0f, -999.0f, -999.0f, -999.0f, -999.0f, -999.0f};
  bool lastNativeWasVec_ = false;
  float lastNativeClosed_ = -999.0f;
  bool hasSentNativeEye_ = false;

  // Discovered OSCQuery peer targets (worker-thread-only)
  struct DiscoveredTarget {
    std::string serviceName;
    uint16_t oscPort = 0;
    AvatarOscTable table;
  };
  uint64_t syncedOscClientsGen_ = 0;
  std::vector<DiscoveredTarget> discoveredTargets_;

  // PICO UDP 29765 last shapes (also fused for EyeWide/EyeSquint alongside native 3D eye)
  std::array<float, 52> lastPicoShapes_{};
  bool hasLastPicoShapes_ = false;
  int64_t lastPicoShapesMs_ = 0;

  // PICO Space Pro native 3D eye sample handoff (written on PICO RPC thread, read on worker_)
  mutable std::mutex picoNativeMu_;
  PicoEyeSample latestPicoNative_{};
  bool latestPicoNativeValid_ = false;
  int64_t latestPicoNativeMs_ = 0;
  uint64_t picoNativeSeq_ = 0;
  PicoEyeSample lastConsumedPicoNative_{};
  bool hasConsumedPicoNative_ = false;
  PicoSpaceProEyeProcessor picoEyeProcessor_{};
  EyeGazePair workerPicoNativeEye_{};
  bool workerHasPicoNativeEye_ = false;

  // Optional SteamVR `/eyetracking` pure native passthrough sink
  mutable std::mutex steamVrSinkMu_;
  SteamVrEyeGazeSink steamVrEyeSink_;
  SteamVrEyeGazeStatusFn steamVrEyeStatusFn_;
  std::atomic<bool> steamVrEyeForwardEnabled_{false};

  mutable std::mutex logMu_;
  LogCallback logCb_;

  // Pending avatar change from OscQueryServer thread
  std::mutex pendingAvatarMu_;
  std::string pendingAvatarId_;
  bool hasPendingAvatar_ = false;
};

}  // namespace lh::face
