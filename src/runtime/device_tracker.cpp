#include "device_tracker.hpp"
#include "mixed_light.hpp"

#include "tracking/lighthouse_model.hpp"

#include <algorithm>
#include <bit>
#include <chrono>
#include <set>
#include <cmath>
#include <cstdlib>
#include <cstdio>
#include <limits>

namespace lh::runtime {
namespace {
// A normal sweep only needs a bit per diode. Preserve both original counts
// for unusual sensor IDs: rejection diagnostics exclude negative IDs.
struct SensorCounts { int nonnegative, total; };

SensorCounts CountSensors(const OpticalFrame& frame) {
  uint64_t mask = 0;
  for (const auto& sample : frame.samples) {
    if (unsigned(sample.sensor) >= 64) {
      std::set<int> ids;
      for (const auto& s : frame.samples) ids.insert(s.sensor);
      return {int(std::distance(ids.lower_bound(0), ids.end())), int(ids.size())};
    }
    mask |= uint64_t{1} << sample.sensor;
  }
  const int count = std::popcount(mask);
  return {count, count};
}

// How well a device must know a base relative to another before the room takes it (and so
// places a new base). Not stock: 4x stock's variances (0x1a98e8, 0x1a96c8: 8 mm, 0.2 deg),
// 16 mm and 0.4 deg. The room solver refines a placement from then on, so waiting for stock's
// certainty only kept a new base out of the room: in a 1.0 + 2.0 room one 2.0 station took
// 18.9 s to place (2.0 s now), the final room within 3 mm and 0.1 deg (one base 18 mm). Every
// replay as good or better (fastmotion3/5: 6/11 losses -> 2/5); 16x placed bases 3-5 cm off.
constexpr double kRelationshipTranslationVariance = 4 * 6.4e-05;
constexpr double kRelationshipRotationVariance = 4 * 1.2184696791468344e-05;
constexpr double kOutOfRangeAge = 0.25;                         // 0x1a9bc8 (status flag 8)
// Prior variance (trace) for room-map bases entering a filter. Tuned on the static
// controller recording: 1e-6 -> 0.34 mm std, 4e-4 -> 0.13 mm, 1e-3 -> 0.10 mm.
constexpr double kAltPriorVariance = 4e-4;
// The floor for the other bases' rotation (rad^2) once both bases of the pair are locked in the room
// (or the origin): 1e-5, 0.1 deg per axis. kAltPriorVariance, the position floor (12 mm per axis), was
// used for rotation too: 0.66 deg per axis let a weakly lit frame (5-8 sensor rows) explain its
// mismatch by turning a whole base 1-2 deg, over the alternate-base limit: the frame was refused and
// the device twitched between bases (a seat under a base: refusals 149 -> 5, jumps > 5 cm 27 -> 2;
// vrchat-01 in its locked room: refusals 448 -> 72, reacquires 14 -> 4). Still 7x the room's own
// uncertainty, so the filter keeps refining. A room still being learned keeps the loose floor: its
// poses aren't sure yet (fastmotionindex, learning its room, went 216 -> 415 jumps > 2 cm with it).
constexpr double kAltRotFloorLocked = 1e-5;
double AltRotFloor(const RoomBase* a, const RoomBase* b) {
  const auto sure = [](const RoomBase* x) { return x && (x->origin || RoomMap::Locked(*x)); };
  return sure(a) && sure(b) ? kAltRotFloorLocked : kAltPriorVariance;
}
constexpr int kRejectStreak = 20;  // ~0.3 s of a base's well-lit frames all rejected
// Reacquire throttling (not stock). A reacquire is a hard reset, so repeating it every
// few hundred ms turns one bad stretch into a permanent ping-pong, and the reset cannot
// fix what it rejected. Exponential from the base, capped, so a device still recovers -
// just at a rate that cannot hide the underlying fault. See device_tracker.hpp.
constexpr double kReacquireBackoffBase = 0.5;     // s: floor after a settled stretch
constexpr double kReacquireBackoffMax = 8.0;      // s: cap
constexpr double kReacquireSameBaseWindow = 2.0;  // s: never restart on the same base sooner
constexpr double kReacquireSettle = 10.0;         // s: quiet that clears the burst count
// Consecutive light pulses timestamped behind the filter that mean a new epoch
// (~0.5 s of light from one base).
constexpr int kBackwardPulseReset = 1000;
// Optical rows beyond this many sigmas are left out of an update (DirectFilter::gateSigma).
constexpr double kGateSigma = 4.0;

Eigen::Isometry3d BaseFromImu(const double* x) {
  Eigen::Isometry3d t = Eigen::Isometry3d::Identity();
  t.translation() = Eigen::Vector3d(x[0], x[1], x[2]);
  t.linear() = Eigen::Quaterniond(x[9], x[10], x[11], x[12]).normalized().toRotationMatrix();
  return t;
}

std::array<double, 2> RoomTilt(const RoomBase& base) {
  return TiltFromUp(base.worldFromBase.rotation().transpose() * Eigen::Vector3d::UnitY());
}
}  // namespace

DeviceTracker::DeviceTracker(std::string id, TrackedObjectModel model, RoomMap* room, DeviceRole role)
    : id_(std::move(id)), model_(std::move(model)), room_(room), role_(role), source_(model_.sensorType, {}, !model_.sensorTypeKnown) {
  imuModel_ = std::make_shared<const TrackedObjectModel>(model_.InImuFrame());
  ResetFilter();
  // While LH1 pulses are being sorted (1.0 and 2.0 stations together), the pose helps.
  source_.SetPoseView([this](int sensor, double t, ExpectedHit* out) { return filter_->ExpectedHits(sensor, t, out); });
}

void DeviceTracker::SetImuDisabled(bool on) {
  imuDisabled_ = on;
  if (filter_) filter_->SetImuDisabled(on);
  if (on) {
    still_ = false;
    quietSince_.reset();
    heldPose_.reset();
  }
}

void DeviceTracker::ApplyFilterMode() {
  // LH_STOCK_FILTER: the verified stock behaviour (including 20 ms inertial lag and no PredictNow),
  // kept intact for legacy A/B replay comparisons.
  // UI independent slider mode:
  //  - `antiFlyLevel == 0` disables non-stock EKF gates/slow-state holds/handover while keeping 120 ms LH2 lag + PredictNow;
  //  - HMD, controllers and calibration-reference trackers (`IsStyleExempt()`) bypass anti-jitter smoothing, still-hold, and anti-overshoot.
  static const bool envStock = std::getenv("LH_STOCK_FILTER") != nullptr;
  const bool disablePatches = envStock || (tuning_.useSliderTuning ? (tuning_.antiFlyLevel <= 1e-4) : tuning_.stockFilter);
  const double gateSigma = disablePatches ? 0.0 : (tuning_.useSliderTuning ? std::max(0.0, tuning_.gateSigmaOverride) : kGateSigma);
  predictOutput_ = !envStock;
  inertialLag_ = envStock ? 0.02 : 0.12;
  if (tuning_.useSliderTuning) {
    const bool bypassSmooth = IsStyleExempt() || tuning_.antiJitterLevel <= 1e-4 || tuning_.mode == OutputSmoothingMode::Off;
    smoothOutput_ = !envStock && !bypassSmooth;
    holdStill_ = !envStock && !IsStyleExempt() && tuning_.antiJitterLevel >= 20.0;
    if (filter_) {
      filter_->SetImprovements(!disablePatches, gateSigma, !disablePatches);
      filter_->SetAntiFlyThresholds(tuning_.frameRejectMove, tuning_.blindMaxSpeed, tuning_.blindFade);
    }
  } else {
    smoothOutput_ = !disablePatches;
    holdStill_ = !disablePatches && !IsStyleExempt();
    if (filter_) {
      filter_->SetImprovements(!disablePatches, gateSigma, !disablePatches);
      filter_->SetAntiFlyThresholds(direct::DirectFilter::kFrameRejectMove, LighthouseDirect::kBlindMaxSpeed, LighthouseDirect::kBlindFade);
    }
  }
  if (!smoothOutput_) {
    offsetP_.setZero();
    offsetQ_.setIdentity();
    recoverySpanP_ = 0.0;
    recoverySpanQ_ = 0.0;
    coastAnchor_.reset();
    heldPose_.reset();
  } else if (!holdStill_) {
    heldPose_.reset();
  }
}

void DeviceTracker::ResetFilter() {
  ++lightDiag_.resets;
  filter_ = std::make_unique<LighthouseDirect>(model_);
  refusedLit_ = 0;
  calibratedAt_ = 0;
  ApplyFilterMode();
  filter_->SetImuDisabled(imuDisabled_);
  filter_->SetMixedLightScatter(mixedScatter_[0], mixedScatter_[1], mixedScatter_[2], mixedScatter_[3]);
  for (const auto& [serial, base] : bases_) filter_->OnBaseConfig(base.first, base.second);
  roomRevision_ = ~uint64_t{0};
  calibratedLogged_ = false;
  frameBuffer_.clear(); keyframes_.clear();
  lastKeyframe_ = -1e300;
  lastFrame_.clear(); preferLocatedSince_.reset();
  altSlotSync_ = {};
  backwardPulses_ = 0;
  rejectStreak_.clear();
  disagreeing_.clear();
  altEpochs_.clear();
  loosened_.clear();
}

void DeviceTracker::OnBaseConfig(const BaseConfig& config, const BaseDynamicState& dynamic) {
  bases_[config.serial] = {config, dynamic};
  filter_->OnBaseConfig(config, dynamic);
}

void DeviceTracker::OnImu(const ImuSample& sample) {
  if (latestImu_ && sample.time < *latestImu_) return;
  latestImu_ = sample.time;
  if (!imuDisabled_) TrackStillness(sample);
  source_.OnImu(sample);
}

void DeviceTracker::OnPulse(const LightPulse& pulse) {
  source_.OnLightPulse(pulse);
  // Light that keeps arriving with timestamps well behind the filter is a new epoch
  // (device or receiver power cycle). No light at all is an occlusion, which the
  // filter's own 2 s optical timeout handles.
  if (filter_->Bootstrapped() && pulse.time < filter_->Time() - 0.1) ++backwardPulses_;
  else backwardPulses_ = 0;
}

bool DeviceTracker::IsLh2Frame(const OpticalFrame& frame) const {
  if (frame.baseSerial) {
    const auto it = bases_.find(frame.baseSerial);
    if (it != bases_.end() && (it->second.first.model != 1 || it->second.second.sobChannel >= 0)) return true;
  }
  // SobDisambiguator frames carry no sync flash (nominalSyncWidth == 0) and channel periods 18.48..19.98 ms.
  return frame.nominalSyncWidth == 0 && frame.idealPeriod > 0.018 && frame.idealPeriod < 0.0205;
}

double DeviceTracker::Now() const { return latestImu_.value_or(filter_->Time()); }

void DeviceTracker::Process() {
  const auto processStart = std::chrono::steady_clock::now();
  ImuSample imu;
  while (source_.PopImu(&imu)) { filter_->OnImu(imu); ++lightDiag_.imu; }
  OpticalFrame frame;
  while (source_.PopFrame(&frame)) { ++framesHandled_; HandleFrame(frame); }
  // Without light the filter runs on the IMU up to `inertialLag_` behind the newest
  // sample. Stock keeps it 20 ms behind because its output is the filter state; ours
  // predicts to now from the queued IMU (UpdateOutput), so the filter can wait for
  // late optical frames (20-25 ms typical, a tail past 50 ms) instead of having
  // already passed them: those were dropped, ~1% of all frames.
  if (!imuDisabled_ && latestImu_ && filter_->Bootstrapped()) filter_->AdvanceInertial(*latestImu_ - inertialLag_);
  std::string text;
  while (source_.PopLog(&text)) {
    while (!text.empty() && text.back() == '\n') text.pop_back();
    Log(text);
  }
  SyncRoom();
  CheckHealth();
  UpdateOutput();
  const double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - processStart).count();
  lightDiag_.processMaxMs = std::max(lightDiag_.processMaxMs, ms);
  lightDiag_.processSumMs += ms;
  ++lightDiag_.processCalls;
  LogLightDiagnostics(false);
}

// Every 10 s while light was dropped late or tracking was reset in the window, else every 60 s.
void DeviceTracker::LogLightDiagnostics(bool force) {
  auto& d = lightDiag_;
  const double now = std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count();
  if (d.since < 0) { d.since = now; return; }
  const double span = now - d.since;
  const bool troubled = d.late > 0 || d.resets > 0;
  if (!force && !(span >= (troubled ? 10 : 60))) return;
  if (d.frames || d.imu) {
    std::vector<float> b = d.behindImuMs;
    float p50 = 0, p95 = 0, mx = 0;
    if (!b.empty()) {
      std::sort(b.begin(), b.end());
      p50 = b[b.size() / 2]; p95 = b[std::min(b.size() - 1, b.size() * 95 / 100)]; mx = b.back();
    }
    char text[400];
    std::snprintf(text, sizeof text,
                  "light diagnostics (%.0f s): %d frames, %d used, %d too late for the filter (up to %.0f ms behind it), %d not used "
                  "otherwise, %d tracking resets; light behind the IMU median %.0f ms, p95 %.0f ms, max %.0f ms; %d IMU samples; "
                  "processing %.2f ms per pass, max %.1f ms",
                  span, d.frames, d.used, d.late, d.lateMaxMs, d.other, d.resets, p50, p95, mx, d.imu,
                  d.processCalls ? d.processSumMs / d.processCalls : 0.0, d.processMaxMs);
    Log(text);
  }
  d = {};
  d.since = now;
}

// runtime::ForeignSweeps on a 1.0 frame: each sample against where the pose puts the frame's station's sweep.
void DeviceTracker::DropForeignSweeps(OpticalFrame* f) {
  constexpr double kTwoPi = 6.283185307179586;
  std::vector<size_t> order(f->samples.size());
  for (size_t i = 0; i < order.size(); ++i) order[i] = i;
  std::sort(order.begin(), order.end(), [&](size_t a, size_t b) { return f->samples[a].time < f->samples[b].time; });
  std::vector<runtime::SweepSample> sweep;
  sweep.reserve(order.size());
  for (const size_t i : order) {
    const OpticalSample& s = f->samples[i];
    runtime::SweepSample x;
    x.time = s.time;
    ExpectedHit expected[PulseSorter::kMaxExpected];
    const int n = filter_->ExpectedHits(s.sensor, s.time + 0.5 * s.width, expected);
    for (int k = 0; k < n; ++k)
      if (!expected[k].lh2 && expected[k].base == f->baseSerial && expected[k].axis == f->axis) {
        x.residual = std::remainder(s.angle - expected[k].angle, kTwoPi);
        x.judged = true;
      }
    sweep.push_back(x);
  }
  const std::vector<bool> drop = runtime::ForeignSweeps(sweep);
  std::vector<bool> dropSample(f->samples.size(), false);
  size_t dropped = 0;
  for (size_t j = 0; j < order.size(); ++j)
    if (drop[j]) dropSample[order[j]] = true, ++dropped;
  if (!dropped) return;
  std::vector<OpticalSample> kept;
  kept.reserve(f->samples.size() - dropped);
  for (size_t i = 0; i < f->samples.size(); ++i)
    if (!dropSample[i]) kept.push_back(f->samples[i]);
  f->samples = std::move(kept);
  foreignSweepSamples_ += dropped;
}

void DeviceTracker::HandleFrame(const OpticalFrame& incoming) {
  if (room_->Conflicted(incoming.baseSerial)) return;
  // Not stock (runtime/rotor_reference.hpp): sorted 2.0 hits less their rotor's offset, where a device in
  // LH2 mode measures it at that moment.
  OpticalFrame referenced;
  const OpticalFrame* in = &incoming;
  if (incoming.baseSerial &&
      std::any_of(incoming.samples.begin(), incoming.samples.end(), [](const OpticalSample& s) { return (s.flags2 & kSampleSorted) != 0; })) {
    ++sortedFrames_;
    double time = std::numeric_limits<double>::infinity();
    for (const auto& s : incoming.samples) time = std::min(time, s.time + 0.5 * s.width);
    double radians = 0;
    if (rotorOffset_ && rotorOffset_(incoming.baseSerial, time, &radians)) {
      referenced = incoming;
      for (auto& s : referenced.samples)
        if (s.flags2 & kSampleSorted) {
          s.angle -= radians;
          s.flags2 |= kSampleReferenced;
        }
      in = &referenced;
      ++referencedFrames_;
    }
    if (sortedFrames_ % 6000 == 0 && referencedFrames_ > 0) {
      char text[112];
      std::snprintf(text, sizeof text, "rotor reference: %.0f %% of %llu frames of sorted hits corrected so far",
                    100.0 * double(referencedFrames_) / double(sortedFrames_), static_cast<unsigned long long>(sortedFrames_));
      Log(text);
    }
  }
  const OpticalFrame& original = *in;
  // A 1.0 frame (only those have a sync width class) while 2.0 light is about: 2.0 sweeps out first, while
  // the device turns slowly enough for its pose to judge them (runtime::kSweepMaxTurn).
  OpticalFrame checked;
  const auto& x = filter_->Filter().x;
  const bool check = lh1SweepCheck_ && original.nominalSyncWidth > 0 && filter_->Bootstrapped() &&
                     Eigen::Vector3d(x[13], x[14], x[15]).norm() < runtime::kSweepMaxTurn;
  if (check) {
    checked = original;
    DropForeignSweeps(&checked);
  }
  const OpticalFrame& frame = check ? checked : original;
  const bool wasTracking = filter_->Bootstrapped();

  if (frame.baseSerial) lastFrame_[frame.baseSerial] = frame.syncTime;
  // Frames carry the time between their base's sweeps in idealPeriod (1/60 stock).
  sweepInterval_ = frame.idealPeriod > 0 ? frame.idealPeriod : sweepInterval_;
  lh2_ |= IsLh2Frame(frame);
  multiRoom_ |= frame.idealPeriod > 0.02;  // multi-station frames carry N/60
  filter_->SetSweepInterval(sweepInterval_);
  if (!wasTracking && avoidBase_ && frame.baseSerial == avoidBase_->first) {
    // Reacquiring after an inconsistent pose: the other base first (up to 1 s).
    if (Now() < avoidBase_->second) return;
    avoidBase_.reset();
  }
  if (!wasTracking && frame.baseSerial && !room_->Base(frame.baseSerial)) {
    // Bootstrapping on an unlocated base gives no world pose until the room learns
    // it; if a located base is in view, wait for its sweeps instead.
    // Wait at most 1 s: a located base that is visible but too weak to bootstrap on
    // must not block tracking altogether.
    bool locatedVisible = false;
    for (const auto& [base, time] : lastFrame_)
      locatedVisible |= base != frame.baseSerial && room_->Base(base) && frame.syncTime - time < 0.3;
    if (locatedVisible) {
      if (!preferLocatedSince_) preferLocatedSince_ = frame.syncTime;
      if (frame.syncTime - *preferLocatedSince_ < 1.0) return;
    }
  } else if (wasTracking) {
    preferLocatedSince_.reset();
    avoidBase_.reset();
  }
  if (wasTracking && frame.baseSerial != 0) {
    // A located base enters the filter with its room-map pose instead of waiting
    // for the stock secondary bootstrap (which needs 260 updates and a fresh solve).
    bool inFilter = false;
    for (int slot = 0; slot < 4; ++slot) inFilter |= filter_->BaseSerial(slot) == frame.baseSerial;
    const RoomBase* primary = room_->Base(filter_->BaseSerial(0));
    const RoomBase* alt = room_->Base(frame.baseSerial);
    if (!inFilter && primary && alt && alt->positionVariance < 0.01) {
      const Eigen::Isometry3d altFromPrimary = alt->worldFromBase.inverse() * primary->worldFromBase;
      // The room pose is a starting point, not a constraint: the filter keeps refining
      // the relative pose with its own measurements. Locking it to the room (tiny
      // variance) measurably increases pose jitter (see ai/driver/lh_runtime.md).
      // With every slot taken, a base lighting three sensors or more takes a dark one's place (SlotToGiveUp).
      uint32_t replaced = 0;
      if (filter_->AddKnownAltBase(frame.baseSerial, altFromPrimary,
                                   std::max(alt->positionVariance + primary->positionVariance, kAltPriorVariance),
                                   std::max(alt->rotationVariance + primary->rotationVariance, AltRotFloor(alt, primary)),
                                   frame.samples.size() >= 3, &replaced)) {
        char text[128];
        if (replaced)
          std::snprintf(text, sizeof text, "added base %08X from the room map in place of %08X, which gave no light",
                        frame.baseSerial, replaced);
        else
          std::snprintf(text, sizeof text, "added base %08X from the room map", frame.baseSerial);
        Log(text);
      }
    }
  }
  const int rejectsBefore = filter_->Filter().rejectCount;
  const double lastOpticalBefore = filter_->LastOpticalTime();
  // (diagnostics: the frame's light time, against the filter's and the newest IMU's, before the update)
  // The time the filter takes it at (its first hit): a 2.0 frame's sync is its revolution's start, about
  // 10 ms before its second plane's light, which counted second-plane frames of one station as too late
  // behind another's.
  double lightTime = 0;
  for (const auto& s : frame.samples) lightTime = lightTime > 0 ? std::min(lightTime, s.time + 0.5 * s.width) : s.time + 0.5 * s.width;
  const double filterBefore = filter_->Time();
  const bool wasBootstrapped = filter_->Bootstrapped();
  LighthouseDirect::RecoveryEvidence recovery;
  filter_->OnFrame(frame, &recovery);
  const bool usedLight = filter_->LastOpticalTime() != lastOpticalBefore;
  ++lightDiag_.frames;
  if (latestImu_ && lightTime > 0) lightDiag_.behindImuMs.push_back(float((*latestImu_ - lightTime) * 1000));
  if (usedLight) ++lightDiag_.used;
  else if (wasBootstrapped && lightTime > 0 && lightTime < filterBefore) {
    ++lightDiag_.late;
    lightDiag_.lateMaxMs = std::max(lightDiag_.lateMaxMs, (filterBefore - lightTime) * 1000);
  } else ++lightDiag_.other;
  // A late sweep is skipped by PredictTo before it can supply rejection evidence.
  if (usedLight) {
    refusedLit_ = 0;
  } else if (recovery.rejectedRows >= 4) {
    ++refusedLit_;
  }
  const auto lit = frame.baseSerial && (wasTracking || usedLight) ? CountSensors(frame) : SensorCounts{};
  if (frame.baseSerial && wasTracking) {
    if (lit.nonnegative >= 4) {
      int& streak = rejectStreak_[{frame.baseSerial, frame.axis & 1}];
      if (filter_->Filter().rejectCount != rejectsBefore) {
        ++streak;
        // Say why the light is being refused, once per streak. Without this a log can
        // only report "keeps rejecting" (report 2026-11-09: 1092 reacquires in 399 s,
        // and nothing to distinguish a bad calibration from a reflection from a moved
        // base). The limits themselves are unchanged; only the reason is recorded.
        if (streak == kRejectStreak) {
          const auto& f = filter_->Filter();
          // An alternate base's limit says which slot tripped and how large the refused
          // correction was: 1.02 deg against a 1 deg limit is a threshold problem, 40 deg is
          // a pair that does not fit, and the two want opposite fixes. Position prints in
          // cm, rotation in deg. The correction is the whole refused step, not the excess.
          char tail[96] = "";
          if (f.lastRejectSlot >= 0 && f.lastRejectLimit > 0) {
            const auto u = direct::RejectUnitsFor(f.lastRejectReason);
            std::snprintf(tail, sizeof tail, "; %08X: correction %.2f %s, limit %.2f %s",
                          filter_->BaseSerial(f.lastRejectSlot + 1), f.lastRejectOver * u.scale, u.unit,
                          f.lastRejectLimit * u.scale, u.unit);
          } else if (f.lastRejectSlot < 0 && f.lastRejectLimit > 0) {
            // A scalar limit (IMU rotation, gravity, angular rate): the reason says which
            // one refused the frame, and the value says how far over it was - which is
            // the difference between a threshold problem (2.1 deg against a 2 deg limit)
            // and a pair that does not fit at all (40 deg). Without this the value was
            // recorded and never reached the log.
            const auto u = direct::RejectUnitsFor(f.lastRejectReason);
            std::snprintf(tail, sizeof tail, "; correction %.2f %s, limit %.2f %s",
                          f.lastRejectOver * u.scale, u.unit, f.lastRejectLimit * u.scale, u.unit);
          }
          char text[256];
          std::snprintf(text, sizeof text, "base %08X: %d well-lit frames rejected in a row (%s, %d sensor rows%s)",
                        frame.baseSerial, streak, direct::RejectReasonName(f.lastRejectReason), f.lastRejectRows, tail);
          Log(text);
        }
      } else if (usedLight) {
        streak = 0;
        if (rejectStreak_[{frame.baseSerial, (frame.axis & 1) ^ 1}] == 0) disagreeing_[frame.baseSerial] = 0;
      }
    }
  }
  if (frame.baseSerial && usedLight) {
    lastUsed_[frame.baseSerial] = frame.syncTime;
    recentUsed_[frame.baseSerial].Add(frame.syncTime, lit.total);
  }
  if (!wasTracking && filter_->Bootstrapped()) OnAcquired();
  int filterBases = 0;
  for (int slot = 0; slot < 4; ++slot) filterBases += filter_->BaseSerial(slot) != 0;
  const size_t roomBases = (room_ && room_->Active()) ? room_->Active()->bases.size() : 0;
  // LH2 channels all have idealPeriod = 887000..959000 / 48e6 < 0.02 s, so enable primary-dark
  // handover whenever LH2 multi-base tracking is active or the active room has > 2 bases.
  multiRoom_ |= roomBases > 2 || (lh2_ && (filterBases >= 2 || lastFrame_.size() >= 2 || roomBases >= 2));
  CollectKeyframe(frame);
}

void DeviceTracker::CollectKeyframe(const OpticalFrame& frame) {
  if (imuDisabled_ || !filter_->Bootstrapped() || frame.baseSerial == 0) { frameBuffer_.clear(); return; }
  // An LH1 frame (only those have a sync width class) whose light may hold unsorted 2.0 sweeps.
  if (frame.nominalSyncWidth > 0 && !lh1Keyframes_) { frameBuffer_.clear(); return; }
  const auto& f = filter_->Filter();
  const uint32_t primary = filter_->BaseSerial(0);
  // Light in the filter lately. Mixing light (both kinds together), measured from this frame's own time, not
  // the newest IMU sample's: the sorted light comes ~65 ms behind the IMU (held back for the 2.0 stations'
  // batched reports), so no keyframe was ever taken of it, and a 1.0 station too weakly seen to bootstrap on,
  // which only the room solver could place, never was (four 2.0 stations and two 1.0: the second 1.0 one).
  // 2.0 light alone comes as late: measured the same way, or a 2.0 room's solver never got a keyframe, its bases
  // were placed only by one device's filter at a time (live: one locked 25 cm off, its light refused by every
  // device; bases called off stuck at 141 mm for good, waiting on solves that never came).
  double frameAt = frame.syncTime;
  for (const auto& s : frame.samples) frameAt = std::min(frameAt > 0 ? frameAt : s.time, s.time);
  const bool late = mixedScatter_[0] > 0 || (frame.nominalSyncWidth == 0 && !lh2KeyframesOff_);
  const double lightAt = late ? frameAt : Now();
  if (f.updateCount < 110 || std::abs(lightAt - filter_->LastOpticalTime()) > 0.05) { frameBuffer_.clear(); return; }
  if (!frameBuffer_.empty() && frameBuffer_.back().primary != primary) frameBuffer_.clear();
  // Pose of the device at time t from the filter state right now (the same
  // extrapolation the filter's residuals use, 0x376380).
  auto poseAt = [&](double t) {
    double pos[3], q[4];
    model::ExtrapolatePose(f.x, t - filter_->Time(), pos, q);
    Eigen::Isometry3d pose = Eigen::Isometry3d::Identity();
    pose.linear() = Eigen::Quaterniond(q[0], q[1], q[2], q[3]).normalized().toRotationMatrix();
    pose.translation() = Eigen::Vector3d(pos[0], pos[1], pos[2]);
    return pose;
  };
  // Same sample hygiene as the filter's gather step (0x35b380).
  int counts[2][32]{};
  for (const auto& s : frame.samples)
    if (s.sensor >= 0 && s.sensor < 32 && s.axis >= 0 && s.axis < 2) ++counts[s.axis][s.sensor];
  double frameTime = 1e300;
  for (const auto& s : frame.samples) frameTime = std::min(frameTime, s.time + 0.5 * s.width);
  BufferedFrame bf{frameTime, frame.baseSerial, frame.axis, primary, poseAt(frameTime), {}};
  for (const auto& s : frame.samples) {
    if (s.sensor < 0 || s.sensor >= 32 || s.axis < 0 || s.axis > 1 || counts[s.axis][s.sensor] != 1) continue;
    const int idx = imuModel_->IndexOf(s.sensor);
    if (idx < 0 || !std::isfinite(s.angle) || !std::isfinite(s.time)) continue;
    if (!(1.0610329539459692e-6 <= s.width && s.width <= 0.00013262911924324613)) continue;
    const Eigen::Isometry3d pose = poseAt(s.time + 0.5 * s.width);
    KeySample k;
    k.sample = s;
    k.point = pose * Eigen::Vector3d(imuModel_->points[size_t(idx)].data());
    k.normal = pose.rotation() * Eigen::Vector3d(imuModel_->normals[size_t(idx)].data());
    bf.samples.push_back(k);
  }
  if (bf.samples.size() < 3) return;
  frameBuffer_.push_back(std::move(bf));
  while (!frameBuffer_.empty() && frameBuffer_.back().time - frameBuffer_.front().time > 0.05) frameBuffer_.pop_front();
  // Newest sweep per base and axis only, so a keyframe spans less than one LH1 cycle.
  std::map<std::pair<uint32_t, int>, const BufferedFrame*> newest;
  for (const auto& b : frameBuffer_) newest[{b.base, b.axis}] = &b;
  std::map<uint32_t, std::array<int, 2>> hits;
  for (const auto& [key, b] : newest) hits[key.first][size_t(key.second & 1)] += int(b->samples.size());
  int complete = 0;
  for (const auto& [base, h] : hits) complete += h[0] >= 4 && h[1] >= 4;
  if (complete < 2) return;
  // Mixing, only to place a base the room hasn't yet: refining placed ones on this light moved a well-placed
  // 1.0 station 7 cm and called it knocked (its light then refused by every device, 24 cm off).
  if (mixedScatter_[0] > 0) {
    bool unplaced = false;
    // Or one the room has stopped trusting for a while (RoomMap::Stuck: relearning, or called off at 141 mm): only
    // a solve places it again, and without one it stayed unlearned for good (a user's 2.0 station, every session).
    for (const auto& [base, h] : hits)
      unplaced |= h[0] >= 4 && h[1] >= 4 && (!room_->Base(base) || room_->Stuck(base));
    if (!unplaced) return;
  }
  const Eigen::Vector3d v(f.x[3], f.x[4], f.x[5]), w(f.x[13], f.x[14], f.x[15]);
  // Very fast motion makes the per-sample poses less certain than the samples.
  if (filter_->Time() - lastKeyframe_ < 0.1 || v.norm() > 2.0 || w.norm() > 6.0) return;
  const BufferedFrame& ref = frameBuffer_.back();
  const Eigen::Isometry3d deviceFromPrimary = ref.primaryFromDevice.inverse();
  auto k = std::make_shared<Keyframe>();
  k->device = id_;
  k->time = ref.time;
  k->primary = primary;
  k->speed = v.norm();
  k->rate = w.norm();
  k->primaryFromDevice = ref.primaryFromDevice;
  // Not stock: a device that switched on moments ago may not vote a base moved. Its first
  // seconds' light can be credited to the wrong base (multi-station slots still settling, IMU
  // not calibrated): two controllers switched on 10 s apart "saw" a base 205 mm / 15 deg
  // away, the room relearned it there and then two more bases, and the headset jumped and
  // tilted at every handover. Counted from the device's first lock, not its last reacquire:
  // a really moved base keeps devices reacquiring, and then no device would ever vote.
  // (vrchat-01, fastmotionindex against a newer room: the moves seen 13 s later instead of
  // early false ones; ms4-01's knock unchanged; out of bounds 29 -> 16.)
  k->settled = f.updateCount >= 201 && firstTrackedAt_ > 0 && Now() - firstTrackedAt_ >= kVoteSettle;
  for (const auto& [key, b] : newest) {
    if (hits[key.first][0] < 4 || hits[key.first][1] < 4) continue;
    auto& out = k->samples[key.first];
    for (KeySample ks : b->samples) {
      ks.point = deviceFromPrimary * ks.point;
      ks.normal = deviceFromPrimary.rotation() * ks.normal;
      out.push_back(ks);
    }
  }
  keyframes_.push_back(std::move(k));
  lastKeyframe_ = filter_->Time();
  frameBuffer_.clear();
}

std::vector<std::shared_ptr<const Keyframe>> DeviceTracker::TakeKeyframes() {
  std::vector<std::shared_ptr<const Keyframe>> out;
  out.swap(keyframes_);
  return out;
}

void DeviceTracker::OnAcquired() {
  acquiredAt_ = Now();
  if (firstTrackedAt_ <= 0) firstTrackedAt_ = Now();
  if (carry_ && !carry_->CalibrationHealthy()) {
    Log("discarding invalid cached IMU calibration before reacquisition");
    carry_.reset();
  }
  const auto& f = filter_->Filter();
  const uint32_t primary = filter_->BaseSerial(0);
  const RoomBase* base = room_->Base(primary);
  if (carry_ || base) {
    LighthouseDirect::Seed seed;
    seed.base = primary;
    seed.time = filter_->Time();
    seed.baseFromImu = BaseFromImu(f.x);
    seed.velocity = Eigen::Vector3d(f.x[3], f.x[4], f.x[5]);
    seed.angularVelocity = Eigen::Vector3d(f.x[13], f.x[14], f.x[15]);
    seed.positionVariance = f.P(0, 0);
    seed.rotationVariance = f.P(9, 9);
    seed.velocityVariance = f.P(3, 3);
    if (base) {
      seed.tilt = RoomTilt(*base);
      seed.tiltVariance = std::max(base->rotationVariance, 1e-6);
    } else {
      seed.tilt = {f.x[16], f.x[17]};
      seed.tiltVariance = f.P(16, 16);
    }
    seed.carry = carry_ ? &*carry_ : nullptr;
    seed.calibrated = carry_ && carry_->updateCount > 200;
    filter_->SeedPose(seed);
    calibratedLogged_ = seed.calibrated;
  }
  updatesAtAcquire_ = filter_->Filter().updateCount;
  acquiredWithCarry_ = carry_.has_value();
  char text[200];
  std::snprintf(text, sizeof text, "----- %s base %08X distance %.2fm%s%s -----", hadTrack_ ? "REACQUIRED" : "BOOTSTRAPPED",
                primary, BaseFromImu(f.x).translation().norm(), base ? " (located)" : "",
                carry_ ? " (calibration carried over)" : "");
  Log(text);
  hadTrack_ = true;
}

void DeviceTracker::SyncRoom() {
  if (!filter_->Bootstrapped()) {
    // Bootstrap tilt for located bases.
    if (room_->Revision() != roomRevision_) {
      roomRevision_ = room_->Revision();
      for (const auto& b : room_->Bases()) filter_->SetRecordedTilt(b.serial, RoomTilt(b), std::max(b.rotationVariance, 1e-6));
    }
    return;
  }
  const auto& f = filter_->Filter();
  const uint32_t primary = filter_->BaseSerial(0);
  const bool calibrated = f.updateCount > 200;
  if (calibrated && !calibratedLogged_) {
    calibratedLogged_ = true;
    char text[160];
    std::snprintf(text, sizeof text, "----- CALIBRATED base %08X at pitch %.2f deg roll %.2f deg -----", primary,
                  f.x[16] * 57.29577951308232, f.x[17] * 57.29577951308232);
    Log(text);
  }
  // The origin is set as soon as a device tracks a base (tilt from the base's own
  // accelerometer or a recorded tilt), then re-levelled when the filter's tilt
  // estimate becomes clearly better, instead of waiting for "CALIBRATED".
  if (room_->Active() && room_->Empty()) {
    // The base's accelerometer (OOTX) is within ~0.5 deg of the calibrated tilt;
    // the filter's early tilt is not (initial variance ~1 rad^2).
    const auto base = bases_.find(primary);
    const auto& g = base != bases_.end() ? base->second.second.accelDir : std::array<float, 3>{};
    const Eigen::Vector3d up(g[0], g[1], g[2]);
    if (up.norm() > 0.5) room_->EstablishOrigin(primary, TiltFromUp(up), 1.5e-4);
    else if (calibrated && !imuDisabled_) room_->EstablishOrigin(primary, {f.x[16], f.x[17]}, f.P(16, 16));
  }
  // Not stock: the room's first level from a device (a new room's, or a reset's, whose level is
  // only its origin base's accelerometer so far). The filter's tilt just after it counts as
  // calibrated is often degrees off while claiming a tenth of one (after a room reset, a headset
  // 3 s in re-levelled the room by 6.5 deg at "0.07 deg"; two controllers at the same moment
  // disagreed with it by 5 deg), and a level that sure kept every later, better one out. That
  // first one is offered after 20 s of calibrated tracking, no surer than 0.25 deg; once the room
  // has a device's level, refining it goes on as before (held back there too, the level stopped
  // following the devices, and tracking in a stored room got worse).
  if (calibrated && calibratedAt_ == 0) calibratedAt_ = Now();
  if (calibrated && !imuDisabled_ && primary == room_->Origin()) {
    const RoomBase* origin = room_->Base(primary);
    // Exactly the accelerometer's (or SteamVR's) variance: no device has levelled it yet. A room
    // loosened later (a base power-cycled, relearned) isn't a first level.
    const bool firstLevel = origin && std::abs(origin->rotationVariance - RoomMap::kImportedLevelVariance) < 1e-9;
    // Only while the device turns slowly: in spins and swings its tilt estimate is held or off by many degrees,
    // and averaged into the room's level even at small weight it changed tracking in fast-motion replays.
    // (The room still turns toward its level every call: it glides.)
    constexpr double kCalmTurn = 0.5;   // rad/s, ~30 deg/s
    const bool calm = std::sqrt(f.x[13] * f.x[13] + f.x[14] * f.x[14] + f.x[15] * f.x[15]) < kCalmTurn;
    if (!firstLevel) room_->RefineOriginTilt(primary, {f.x[16], f.x[17]}, calm ? f.P(16, 16) : 1.0, filter_->Time());
    else if (Now() - calibratedAt_ >= kLevelAfter)
      room_->RefineOriginTilt(primary, {f.x[16], f.x[17]}, std::max(f.P(16, 16), kTiltFloor), filter_->Time());
  }
  // Room-solver bases are the joint estimate from every device: keep the filter's
  // alternate-base states on them where the room knows better. Also when the filter
  // keeps rejecting a base's light: its own view of that base is wrong, and since a
  // rejected frame teaches it nothing it would stay wrong (the left controller of
  // session-post rejected 14 % of A101B835's frames for 50 s while the room was still
  // under the old fixed 5 mm confidence gate).
  for (int s = 0; s < 3; ++s) {
    const uint32_t serial = filter_->BaseSerial(s + 1);
    auto& sync = altSlotSync_[size_t(s)];
    if (!serial || sync.primary != primary || sync.alt != serial) {
      sync = {primary, serial, ~uint64_t{0}, -1e300};
    }
  }
  const RoomBase* p = room_->Base(primary);
  for (const auto& e : filter_->AltEstimates()) {
    int slotIdx = -1;
    for (int s = 0; s < 3; ++s)
      if (filter_->BaseSerial(s + 1) == e.serial) { slotIdx = s; break; }
    if (slotIdx < 0) continue;
    AltSlotSync& sync = altSlotSync_[size_t(slotIdx)];
    const RoomBase* a = room_->Base(e.serial);
    // The origin is never "solved" (the solver measures every other base against
    // it), but a filter whose alternate base is the origin still needs the solved
    // primary's correction: without it the left controller of session-ms-01 rejected
    // a third of that base's frames for two minutes.
    // A base of the pair knocked and being relearned: the room's relationship is
    // stale and the filter's own, held confidently, makes it reject the base's light
    // (ms4-01: a third of the knocked origin's frames, for minutes, the controller
    // too still for the solver to gather keyframes). Loosen it once (5 cm, 2 deg) so
    // the filter relearns the pair from the light itself.
    const bool relearning = (p && p->relearn) || (a && a->relearn) ||
                            (room_->OriginRelearning() && ((p && p->origin) || (a && a->origin)));
    // For 10 s from the knock: then the filter has walked there, and taking oversized
    // steps any longer lets misattributed frames (a round change) drag it away.
    const auto since = loosened_.find(e.serial);
    filter_->SetAltBaseRelearn(e.serial, relearning && (since == loosened_.end() || Now() - since->second < 10));
    if (!relearning) {
      loosened_.erase(e.serial);
    } else {
      sync.revision = ~uint64_t{0};
      if (loosened_.emplace(e.serial, Now()).second) {
        filter_->SetKnownAltBase(e.serial, e.altFromPrimary, 3 * 0.05 * 0.05, 3 * 0.035 * 0.035);
        char text[128];
        std::snprintf(text, sizeof text, "base %08X or %08X relearning in the room: loosened their relationship", primary, e.serial);
        Log(text);
      }
      continue;  // the room's relationship is stale until re-placed
    }
    const auto placed = [](const RoomBase* x) { return x && (x->solved || x->origin); };
    if (!placed(p) || !placed(a) || !(p->solved || a->solved)) continue;
    const double roomVariance = p->positionVariance + a->positionVariance;
    const double roomSigma = std::sqrt(roomVariance / 3);
    int& streak0 = rejectStreak_[{e.serial, 0}];
    int& streak1 = rejectStreak_[{e.serial, 1}];
    const int streak = std::max(streak0, streak1);
    // Allow syncing origin pairs once locked, settled/learned, or converged within 25 mm
    // (while still holding back unrefined 30-200 mm initial guesses unless light is rejected).
    if (p->origin || a->origin) {
      const RoomBase* other = p->origin ? a : p;
      const int obs = std::max(other->observations, other->storedObservations);
      const bool settled = (RoomMap::Locked(*other) || obs >= BaseStationState::kLearnedObservations) &&
                           other->positionVariance <= BaseStationState::kLearnedLockedSigma * BaseStationState::kLearnedLockedSigma;
      if (!RoomMap::Locked(*other) && !settled && roomSigma >= 0.025 && streak < kRejectStreak) continue;
    }
    const Eigen::Isometry3d target = a->worldFromBase.inverse() * p->worldFromBase;
    const double dp = (target.translation() - e.altFromPrimary.translation()).norm();
    const double dr = Eigen::AngleAxisd(target.rotation().transpose() * e.altFromPrimary.rotation()).angle();
    const bool revChanged = sync.revision != room_->Revision();
    const bool drifted = roomSigma < 0.015 && Now() - sync.lastDriftSync >= 1.0 && (dp > 0.003 || dr > 0.0017);
    if (!revChanged && streak < kRejectStreak && !drifted) continue;
    sync.revision = room_->Revision();
    sync.lastDriftSync = Now();
    // Either base re-placed by the room since (moved, knocked): this device's view of
    // the pair is from before; take the room's at once.
    const std::pair<uint32_t, uint32_t> epochs{p->epoch, a->epoch};
    const auto [known, inserted] = altEpochs_.try_emplace(e.serial, epochs);
    const bool replaced = !inserted && known->second != epochs;
    known->second = epochs;
    bool apply;
    if (replaced) {
      apply = dp >= 2e-4 || dr >= 5e-4;
      if (dp > 0.002 || dr > 0.0005) {
        char text[160];
        std::snprintf(text, sizeof text, "base %08X or %08X re-placed in the room: their relationship taken (%.1f mm, %.2f deg)",
                      primary, e.serial, dp * 1e3, dr * 57.2958);
        Log(text);
      }
    } else if (streak >= kRejectStreak) {
      // Only where the room clearly disagrees with the filter: otherwise the light is
      // rejected for some other reason (a reflection, a bad calibration).
      const bool clearlyOff = dp > 0.01 || dr > 0.0087;
      apply = dp >= 2e-4 || dr >= 8.7e-4;
      // The filter already agrees with a confident room and still rejects the
      // light: the device's pose is what's wrong (session-post: a left controller
      // bootstrapped on E236DC40 into a pose its A101B835 light never fit, rejected
      // for 40 s while it drifted, until it ran out of bounds).
      // Held off by the reacquire backoff: do not even queue another (see its use site).
      if (!clearlyOff && roomSigma < 0.005 && ++disagreeing_[e.serial] >= 2 && Now() >= reacquireBlockedUntil_)
        reacquireOn_ = e.serial;
      else if (clearlyOff)
        disagreeing_[e.serial] = 0;
      streak0 = streak1 = 0;
    } else {
      // Tighten deadzone to 0.2 mm / ~0.05 deg (0.5 deg caused ~3.5 cm offset at 4 m
      // between upper-body and lower-body trackers seeing different subsets of bases).
      apply = dp >= 2e-4 || dr >= 8.7e-4;
      if (apply) disagreeing_[e.serial] = 0;
    }
    if (apply)
      filter_->SetKnownAltBase(e.serial, target, std::max(roomVariance, kAltPriorVariance),
                               std::max(p->rotationVariance + a->rotationVariance, AltRotFloor(p, a)));
  }
  if (!calibrated || imuDisabled_) return;
  for (const auto& e : filter_->AltEstimates()) {
    if (e.translationVariance < kRelationshipTranslationVariance && e.rotationVariance < kRelationshipRotationVariance)
      room_->Observe(id_, primary, e.serial, e.altFromPrimary, e.translationVariance, e.rotationVariance, filter_->Time());
  }
}

void DeviceTracker::CheckHealth() {
  if (!filter_->Bootstrapped()) return;
  {
    const auto& f = filter_->Filter();
    // Every 100 optical updates of calm tracking (about 2 s), the calibration is kept.
    if (f.holdSlowStates || f.updateCount < 200 || !f.CalibrationHealthy()) calmUpdates_ = f.updateCount;
    else if (f.updateCount >= calmUpdates_ + 100) { calm_ = f; calmUpdates_ = f.updateCount; }
  }
  // The stock 0x358300 check assumes device timestamps advance. After a power
  // cycle the receiver can still deliver a new epoch's light pulses whose ticks
  // are behind the last optical time, so elapsed device time never grows; once a
  // sustained run of such light has arrived, start over in the new epoch.
  // (This used to compare the newest pulse with the filter time, which the inertial
  // advance passes 50 ms into any occlusion: every hidden device was reset after
  // 0.5 s, its calibration thrown away, instead of the stock 2 s with carry-over.)
  const bool stale = backwardPulses_ >= kBackwardPulseReset / 4;
  if (backwardPulses_ >= kBackwardPulseReset) {
    Log("no forward light timestamps since reset; restarting acquisition");
    const auto& f = filter_->Filter();
    if (f.updateCount > 200 && f.CalibrationHealthy()) carry_ = f;  // the IMU's calibration outlives the epoch
    ResetFilter();
    return;
  }
  // Not stock: the primary base dark while another base in the filter is lit. Its
  // frames keep coming as alternate-base updates, but with the primary unseen the
  // device pose and the alternate base's pose relative to the primary drift together
  // unconstrained (captures/ms-n2-all: a still controller ran off at 1.4 m/s). Start
  // over on the visible base instead; the IMU calibration is kept and the output
  // stage smooths the switch (reacquired in ~70 ms there).
  // Multi-station rooms only: on vrchat-01 (stock, 2 bases) switching fired 47 times
  // and the bases' room poses disagreeing by centimetres made each a jump (spikes > 5
  // cm 0 -> 13); the stock path rides those stretches out better there.
  static const bool envStock = std::getenv("LH_STOCK_FILTER") != nullptr;
  const bool stock = envStock || (tuning_.useSliderTuning ? (tuning_.antiFlyLevel <= 1e-4) : tuning_.stockFilter);
  if (reacquireOn_) {
    const uint32_t on = reacquireOn_, primary = filter_->BaseSerial(0);
    reacquireOn_ = 0;
    disagreeing_.clear();
    if (!stock) {
      const double now = Now();
      if (now - lastReacquireAt_ > kReacquireSettle) reacquireBurst_ = 0;
      const int shift = std::min(reacquireBurst_, 5);
      const double backoff = std::min(kReacquireBackoffMax, kReacquireBackoffBase * double(1u << shift));
      const bool sameBase = on == lastReacquireOn_;
      const double holdOff = sameBase ? std::max(backoff, kReacquireSameBaseWindow) : backoff;
      char text[176];
      std::snprintf(text, sizeof text,
                    "base %08X's light keeps contradicting the pose from %08X: reacquiring on %08X (attempt %d)",
                    on, primary, on, reacquireBurst_ + 1);
      Log(text);
      if (contradictions_.size() < 16) contradictions_.emplace_back(primary, on);
      const auto& f = filter_->Filter();
      if (f.updateCount > 200 && f.CalibrationHealthy()) carry_ = f;
      ResetFilter();
      avoidBase_ = std::make_pair(primary, now + 1.0);
      switchedAt_ = now;
      lastReacquireOn_ = on;
      lastReacquireAt_ = now;
      reacquireBlockedUntil_ = now + holdOff;
      ++reacquireBurst_;
      return;
    }
  }
  if (!stock && multiRoom_) {
    const uint32_t primary = filter_->BaseSerial(0);
    // Well-lit frames (>= 4 sensors) the filter used in the last 0.5 s, and the last
    // one: a base glimpsed on 1-2 sensors anchors nothing. Count the 0.5 s window up to
    // the base's newest well-lit sweep so SobDisambiguator's ~50-90 ms hold does not
    // truncate LH2 sweep counts, and allow up to 0.2 s behind Now() for LH2 hold.
    const double primaryLast = recentUsed_[primary].LastLit();
    uint32_t visible = 0;
    int bestLit = 0;
    const double maxDark = lh2_ ? 0.2 : 0.1;
    for (int slot = 1; slot < 4; ++slot) {
      const uint32_t b = filter_->BaseSerial(slot);
      const RoomBase* candidate = b ? room_->Base(b) : nullptr;
      if (!candidate || candidate->relearn) continue;
      const auto& light = recentUsed_[b];
      if (Now() - light.LastLit() >= maxDark) continue;
      // Half its sweeps in the last 0.5 s (a weakly lit base fails to reacquire on).
      const double sweeps = 0.5 / std::max(sweepInterval_ * 0.5, 1.0 / 120);
      const int n = light.WellLitCount();
      if (n >= 0.4 * sweeps && n > bestLit) {
        bestLit = n;
        visible = b;
      }
    }
    if (primary && visible && Now() - acquiredAt_ > 1.0 && Now() - primaryLast > 0.5) {
      char text[128];
      std::snprintf(text, sizeof text, "primary base %08X dark for %.0f ms, switching to base %08X", primary,
                    std::min(9999.0, (Now() - primaryLast) * 1000), visible);
      Log(text);
      const auto f = filter_->Filter();
      const double fTime = filter_->Time();
      const auto altEstimates = filter_->AltEstimates();
      const auto pendingImu = filter_->PendingImu();
      const std::array<uint32_t, 3> prevAlts = {filter_->BaseSerial(1), filter_->BaseSerial(2), filter_->BaseSerial(3)};
      if (f.updateCount > 200 && f.CalibrationHealthy()) carry_ = f;
      // Hand the pose over to the new base through the room map instead of losing
      // tracking until it bootstraps again. Prefer the filter's active altFromPrimary
      // for `visible` so nullspace drift accumulated while `primary` was dark is
      // cancelled in `visible`'s frame; UpdateOutput() glides any world-pose step.
      const RoomBase* from = room_->Base(primary);
      const RoomBase* to = room_->Base(visible);
      std::optional<LighthouseDirect::Seed> seed;
      if (to) {
        const LighthouseDirect::AltEstimate* altEst = nullptr;
        for (const auto& e : altEstimates)
          if (e.serial == visible) { altEst = &e; break; }
        if (altEst || from) {
          const Eigen::Isometry3d toFromPrimary =
              altEst ? altEst->altFromPrimary : (to->worldFromBase.inverse() * from->worldFromBase);
          LighthouseDirect::Seed s;
          s.base = visible;
          s.time = fTime;
          s.baseFromImu = toFromPrimary * BaseFromImu(f.x);
          s.velocity = toFromPrimary.linear() * Eigen::Vector3d(f.x[3], f.x[4], f.x[5]);
          s.angularVelocity = Eigen::Vector3d(f.x[13], f.x[14], f.x[15]);
          const double extraPosVar = altEst ? altEst->translationVariance / 3
                                            : (from->positionVariance + to->positionVariance);
          const double extraRotVar = altEst ? altEst->rotationVariance / 3
                                            : (from->rotationVariance + to->rotationVariance);
          s.positionVariance = std::max(f.P(0, 0) + extraPosVar, 1e-6);
          s.rotationVariance = std::max(f.P(9, 9) + extraRotVar, 1e-6);
          s.velocityVariance = std::max(f.P(3, 3), 1e-6);
          s.tilt = RoomTilt(*to);
          s.tiltVariance = std::max(to->rotationVariance, 1e-6);
          seed = s;
        }
      }
      ResetFilter();
      switchedAt_ = Now();
      handedOverAt_ = Now();
      if (seed) {
        const bool useCarry = carry_ && carry_->CalibrationHealthy();
        seed->carry = useCarry ? &*carry_ : nullptr;
        seed->calibrated = useCarry && carry_->updateCount > 200;
        if (filter_->SeedPose(*seed)) {
          for (uint32_t b : prevAlts) {
            if (!b || b == visible) continue;
            const RoomBase* alt = room_->Base(b);
            if (!alt || alt->relearn || alt->positionVariance >= 0.01) continue;
            const Eigen::Isometry3d altFromNewPrimary = alt->worldFromBase.inverse() * to->worldFromBase;
            filter_->AddKnownAltBase(b, altFromNewPrimary,
                                     std::max(alt->positionVariance + to->positionVariance, kAltPriorVariance),
                                     std::max(alt->rotationVariance + to->rotationVariance, AltRotFloor(alt, to)),
                                     false);
          }
          for (const auto& imu : pendingImu)
            if (imu.time >= seed->time) filter_->OnImu(imu);
          acquiredAt_ = Now();
          acquiredWithCarry_ = useCarry;
          calibratedLogged_ = seed->calibrated;
          updatesAtAcquire_ = filter_->Filter().updateCount;
          std::snprintf(text, sizeof text, "handed over to base %08X through the room map", visible);
          Log(text);
        } else {
          avoidBase_ = std::make_pair(primary, Now() + 1.0);
        }
      } else {
        avoidBase_ = std::make_pair(primary, Now() + 1.0);
      }
      return;
    }
  }
  // Not stock: light keeps arriving, well lit, and none of it fits the pose for 0.5 s:
  // the filter is wrong, not the light. Reacquiring then (with the calm calibration)
  // takes 0.1-0.4 s; waiting for the 2 s no-light timeout, the device coasted that long
  // or ran out of bounds first (fastmotion3 + fastmotion5: fly-aways 2 -> 0, coasting
  // about 5 -> 0.5 %; testswing drops out more, 37 -> 29 % valid, but with fewer jumps
  // and rotation spikes: what it lost was tracking on a wrong pose).
  const double refusedResetSec = tuning_.useSliderTuning ? std::clamp(tuning_.refusedLightReset, 0.2, 2.0) : kRefusedLightReset;
  if (!stock && refusedLit_ >= 8 && Now() - filter_->LastOpticalTime() > refusedResetSec) {
    Log("light keeps arriving but none fits the pose: reacquiring");
    if (calm_) carry_ = calm_;
    ResetFilter();
    return;
  }
  const std::string reason = filter_->HealthCheck(stale ? filter_->Time() + 0.25 : Now());
  if (reason.empty()) return;
  Log(reason);
  const auto& f = filter_->Filter();
  if (f.CalibrationHealthy()) {
    // Lost light (occlusion, fast spin): the calibration is fine. One that hasn't
    // converged yet keeps the carried one it started from, so a device that drops out
    // again shortly after reacquiring doesn't recalibrate from zero.
    // Out of bounds is a fly-away: the filter put the error into its IMU biases on the
    // way, and reacquiring with them made it refuse the light and fly off again, over
    // and over, until the device was held still (fastmotion: 17 such resets). Dropping
    // the calibration helped (11), but a fresh filter can't calibrate while the device
    // keeps moving (fastmotion3: resets every 2-3 s): reacquire with the calibration
    // from the last calm stretch instead.
    if (reason.find("out of bounds") != std::string::npos) {
      if (calm_) carry_ = calm_;
      else carry_.reset();
    } else if (f.updateCount > 200) {
      carry_ = f;
    }
    // Not stock: kept that way, a carried calibration the light doesn't fit never goes. Each
    // acquisition from it refused the light, lost it before converging, and carried the same one
    // into the next: four trackers lost every 2-3 s for minutes, while a replay of their light
    // from a fresh start tracked throughout. A few such losses in a row and it's dropped.
    const bool quickLoss = acquiredWithCarry_ && f.updateCount < updatesAtAcquire_ + 200;
    carryStrikes_ = quickLoss ? carryStrikes_ + 1 : 0;
    if (carryStrikes_ >= kCarryStrikes && carry_) {
      Log("lost again soon after every reacquisition with its carried IMU calibration: starting from a fresh one");
      carry_.reset();
      calm_.reset();
      carryStrikes_ = 0;
    }
  } else {
    // Never reseed the very calibration rejected by HealthCheck: that creates
    // an immediate fail -> carry -> reacquire -> fail loop.
    carry_.reset();
    char details[192];
    const double alignment = std::sqrt(f.x[28]*f.x[28] + f.x[29]*f.x[29] + f.x[30]*f.x[30]);
    std::snprintf(details, sizeof details, "discarding rejected IMU calibration (gravity=%.6g alignment=%.3f deg updates=%llu)",
                  f.x[18], alignment * 57.29577951308232, static_cast<unsigned long long>(f.updateCount));
    Log(details);
  }
  ResetFilter();
}

TrackerOutput DeviceTracker::RawOutput(Eigen::Vector3d* rawWorldAccel) const {
  TrackerOutput out;
  if (rawWorldAccel) rawWorldAccel->setZero();
  out.deviceTime = filter_->Time();
  if (!filter_->Bootstrapped()) {
    out.state = hadTrack_ ? TrackingState::Lost : TrackingState::Uninitialized;
    return out;
  }
  const auto& f = filter_->Filter();
  out.primary = filter_->BaseSerial(0);
  out.bases.reserve(4);
  for (int slot = 0; slot < 4; ++slot)
    if (filter_->BaseSerial(slot)) out.bases.push_back(filter_->BaseSerial(slot));
  out.coverage.reserve(recentUsed_.size());
  const double now = Now();
  for (const auto& [base, recent] : recentUsed_) {
    const auto c = recent.Coverage(base, now);
    if (c.frames) out.coverage.push_back(c);
  }
  out.updates = f.updateCount - std::min(f.updateCount, updatesAtAcquire_);
  const RoomBase* base = room_->Base(out.primary);
  if (!base) {
    out.state = TrackingState::Acquiring;
    out.result = TrackingResult::CalibratingInProgress;
    return out;
  }
  Eigen::Isometry3d baseFromImu = BaseFromImu(f.x);
  Eigen::Vector3d velocity(f.x[3], f.x[4], f.x[5]), omega(f.x[13], f.x[14], f.x[15]);
  Eigen::Vector3d acceleration(f.x[6], f.x[7], f.x[8]);
  out.filterPosition = base->worldFromBase * baseFromImu.translation();
  out.filterTime = filter_->Time();
  if (predictOutput_) {
    // 抑过冲去程软阻尼/限幅仅对普通非豁免设备生效，HMD、手柄与空间校准基准追踪器严格豁免以防晕动与校准相位滞后；
    // 独立力度滑条控制过冲抑制，不需要改变加速度上报或位姿平滑。
    const bool enableAnti = tuning_.useSliderTuning
                                ? (!IsStyleExempt() && tuning_.antiOvershootStrength > 0.0)
                                : (smoothOutput_ && tuning_.mode == OutputSmoothingMode::AntiOvershoot && !IsStyleExempt());
    const double antiStrength = enableAnti ? tuning_.antiOvershootStrength : 0.0;
    const auto now = filter_->PredictNow(antiStrength);
    out.deviceTime = now.time;
    baseFromImu.translation() = Eigen::Vector3d(now.p);
    baseFromImu.linear() = Eigen::Quaterniond(now.q[0], now.q[1], now.q[2], now.q[3]).toRotationMatrix();
    velocity = Eigen::Vector3d(now.v);
    omega = Eigen::Vector3d(now.w);
    acceleration = Eigen::Vector3d(now.a);
  }
  out.worldFromImu = base->worldFromBase * baseFromImu;
  out.velocity = base->worldFromBase.rotation() * velocity;
  Eigen::Vector3d worldAccel = Eigen::Vector3d::Zero();
  if (!imuDisabled_) worldAccel = base->worldFromBase.rotation() * acceleration;
  if (rawWorldAccel) *rawWorldAccel = worldAccel;
  if (!imuDisabled_) {
    if (tuning_.useSliderTuning || (reportAcceleration_ && (!tuning_.stockFilter || IsHmdDevice()))) {
      out.acceleration = worldAccel;
    }
  }
  out.angularVelocity = out.worldFromImu.rotation() * omega;
  const double age = Now() - filter_->LastOpticalTime();
  out.valid = true;
  if (age <= kOutOfRangeAge) {
    out.state = TrackingState::Tracking;
    out.result = TrackingResult::RunningOk;
  } else {
    out.state = TrackingState::Coasting;
    out.result = TrackingResult::RunningOutOfRange;
  }
  return out;
}

// What the host sees, from the filter's pose (RawOutput), with two things the stock
// driver doesn't do:
//  * a discontinuity of the filter's pose (an optical correction after drift, a
//    reacquisition, a room-map change) becomes an offset that decays over kSmoothTau
//    instead of a step; motion passes through untouched, so nothing lags;
//  * without light, the position follows the last velocity, decaying over
//    kCoastTau, instead of 2 s of free inertial integration (live: 71 cm of drift,
//    snapped back when light returned). Orientation stays the IMU's.
void DeviceTracker::UpdateOutput() {
  Eigen::Vector3d rawWorldAccel = Eigen::Vector3d::Zero();
  TrackerOutput raw = RawOutput(&rawWorldAccel);
  // A deliberate primary switch (CheckHealth) reacquires within ~0.1 s: hold the last
  // pose as coasting meanwhile instead of telling the host the device is lost.
  if (!raw.valid && output_.valid && switchedAt_ && Now() - *switchedAt_ < 0.5) {
    output_.state = TrackingState::Coasting;
    output_.result = TrackingResult::RunningOutOfRange;
    output_.velocity.setZero();
    output_.angularVelocity.setZero();
    output_.acceleration.setZero();
    lastSmoothAt_ = Now();  // the glide afterwards starts from this held pose, not the gap
    return;
  }
  if (raw.valid) switchedAt_.reset();
  const bool rawBypass = !smoothOutput_ || tuning_.mode == OutputSmoothingMode::Off ||
                         (tuning_.useSliderTuning && IsStyleExempt());
  if (rawBypass || !raw.valid) {
    // Keep a valid raw sample as the starting point if smoothing is switched back on.
    haveSmooth_ = raw.valid;
    if (raw.valid) {
      lastRaw_ = {raw.deviceTime, raw.worldFromImu, raw.velocity, raw.angularVelocity};
      lastSmoothAt_ = Now();
    }
    offsetP_.setZero();
    offsetQ_.setIdentity();
    recoverySpanP_ = 0.0;
    recoverySpanQ_ = 0.0;
    coastAnchor_.reset();
    heldPose_.reset();
    output_ = std::move(raw);
    return;
  }
  constexpr double kCoastTau = 0.12, kCoastAfter = 0.06, kHandoverGlide = 0.25, kHandoverGlideFor = 0.5;
  constexpr double kCoastGlide = 0.045, kCoastRotGlide = 0.035, kCoastGlideFor = 0.18;
  const bool fastMode = (tuning_.mode == OutputSmoothingMode::FastRecovery ||
                         tuning_.mode == OutputSmoothingMode::AntiOvershoot);
  const double antiStrength =
      (tuning_.mode == OutputSmoothingMode::AntiOvershoot && !IsStyleExempt()) ? tuning_.antiOvershootStrength : 0.0;
  const Eigen::Vector3d p = raw.worldFromImu.translation();
  const Eigen::Quaterniond q(raw.worldFromImu.rotation());
  if (!haveSmooth_) {
    haveSmooth_ = true;
    offsetP_.setZero();
    offsetQ_.setIdentity();
    recoverySpanP_ = 0.0;
    recoverySpanQ_ = 0.0;
  } else {
    const double dt = raw.deviceTime - lastRaw_.deviceTime;
    if (dt >= 0 && dt < 0.25) {
      // The glide runs on output time: dt is filter time, and across a reacquire or RF gap it
      // spans the whole dark gap, so a 41 cm correction went 37 % through in one frame
      // (vrchat-01: an 18 cm step). When exiting coastAnchor_, also extrapolate from the
      // decayed host velocity over output step rather than pre-coast raw velocity over dt.
      const double step = std::clamp(Now() - lastSmoothAt_, 0.0, dt);
      const double motionDt = coastAnchor_.has_value() ? step : dt;
      const Eigen::Vector3d prevVel = coastAnchor_.has_value() ? output_.velocity : lastRaw_.velocity;
      // Where the last raw pose was heading; what it can't explain is a jump. The mean of
      // the two velocities, so acceleration within the step (a head starting to turn)
      // reads as motion rather than as a jump.
      const Eigen::Vector3d expectP = lastRaw_.worldFromImu.translation() + 0.5 * (prevVel + raw.velocity) * motionDt;
      const Eigen::Vector3d rot = 0.5 * (lastRaw_.angularVelocity + raw.angularVelocity) * motionDt;
      const Eigen::Quaterniond expectQ = (rot.norm() > 1e-12 ? Eigen::Quaterniond(Eigen::AngleAxisd(rot.norm(), rot.normalized()))
                                                             : Eigen::Quaterniond::Identity()) * Eigen::Quaterniond(lastRaw_.worldFromImu.rotation());
      const Eigen::Vector3d jumpP = p - expectP;
      const Eigen::Quaterniond jumpQ = q * expectQ.conjugate();
      // Which jumps glide depends on speed. Near still, all of them: the light's small
      // corrections otherwise show at once, and a nearby cockpit shimmers (live, head
      // held still: 79 steps/s, median 0.05 mm, max 0.42 mm, all under the 2 mm that
      // used to be needed to glide). Moving, only clear jumps (2 mm, 0.5 deg), as
      // before: small corrections hide in the motion there, and nothing should trail.
      constexpr double kJumpP = 0.002, kJumpQ = 0.0087, kMicroJumpP = 1e-5, kMicroJumpQ = 5e-6;
      auto ramp = [](double x, double lo, double hi) { return std::clamp((x - lo) / (hi - lo), 0.0, 1.0); };
      const double fast = std::max(ramp(raw.velocity.norm(), 0.05, 0.3), ramp(raw.angularVelocity.norm(), 0.15, 1.0));
      const double threshP = imuDisabled_ ? kMicroJumpP : (kMicroJumpP + (kJumpP - kMicroJumpP) * fast);
      const double threshQ = imuDisabled_ ? kMicroJumpQ : (kMicroJumpQ + (kJumpQ - kMicroJumpQ) * fast);
      if (jumpP.norm() > threshP) offsetP_ -= jumpP;
      if (Eigen::AngleAxisd(jumpQ).angle() > threshQ)
        offsetQ_ = offsetQ_ * jumpQ.conjugate();

      if (!fastMode) {
        // ---- Classic（原版 OpenHouse 行为，逐项保持不变）----
        // Corrections over 10 cm glide 2.5x slower (they were jumps of a wrong pose).
        // Even with 0 ms user smoothing, exiting a >60 ms coast or absorbing an unphysical
        // multi-centimeter / multi-degree snap keeps a short floor so limbs do not teleport
        // in one frame, while normal continuous motion stays strictly at the configured 0 ms.
        double tauP = offsetP_.norm() > 0.1 ? 2.5 * smoothPosition_ : smoothPosition_;
        double tauQ = smoothRotation_;
        const double snapRampP = ramp(offsetP_.norm(), 0.03, 0.10);
        if (snapRampP > 0.0) {
          tauP = std::max(tauP, snapRampP * (0.045 + 0.030 * snapRampP));
        }
        const double offsetAngle = offsetQ_.angularDistance(Eigen::Quaterniond::Identity());
        const double snapRampQ = ramp(offsetAngle, 0.08726646, 0.34906585);  // 5 deg .. 20 deg
        if (snapRampQ > 0.0) {
          tauQ = std::max(tauQ, snapRampQ * (0.030 + 0.025 * snapRampQ));
        }
        if (coastAnchor_.has_value() || Now() - coastRecoveredAt_ < kCoastGlideFor) {
          tauP = std::max(tauP, kCoastGlide);
          tauQ = std::max(tauQ, kCoastRotGlide);
        }
        // After a switch of primary base the new base's light moves the pose by what the filter's own view of that
        // base, refined from this device's light, disagrees with the room's (a Beyond in a 4-base room: 12-45 mm).
        // That glides, slowly and whatever the smoothing setting: at 5 ms each switch was a snap of the view, at 60 ms
        // still a wobble (worst kick per switch 2.6 mm median), at 0.25 s 0.9 mm, under the frame-to-frame motion.
        // Holding the filter to the room instead, to avoid the disagreement, made tracking worse everywhere else.
        if (Now() - handedOverAt_ < kHandoverGlideFor) {
          tauP = std::max(tauP, kHandoverGlide);
          tauQ = std::max(tauQ, kHandoverGlide);
        }
        const double keepP = tauP > 0 ? std::exp(-step / tauP) : 0.0;
        const double keepQ = tauQ > 0 ? std::exp(-step / tauQ) : 0.0;
        offsetP_ *= keepP;
        offsetQ_ = Eigen::Quaterniond::Identity().slerp(keepQ, offsetQ_);
      } else {
        // ---- FastRecovery / AntiOvershoot（Beta）：微抖平滑与有限时间确定性收口解耦 ----
        constexpr double kMicroZoneP = 0.006;  // 6 mm: 以下走柔和微抖平滑，以上走有限时间确定性归位
        constexpr double kMicroZoneQ = 0.035;  // ~2 deg
        const double microPosTau = (tuning_.mode == OutputSmoothingMode::AntiOvershoot)
                                       ? tuning_.antiOvershootPosSmoothing
                                       : tuning_.fastPosSmoothing;
        const double microRotTau = (tuning_.mode == OutputSmoothingMode::AntiOvershoot)
                                       ? tuning_.antiOvershootRotSmoothing
                                       : tuning_.fastRotSmoothing;
        double recoveryTime = (tuning_.mode == OutputSmoothingMode::AntiOvershoot)
                                  ? tuning_.antiOvershootRecovery
                                  : tuning_.fastRecovery;
        if (recoveryTime > 0.0 && Now() - handedOverAt_ < kHandoverGlideFor) {
          recoveryTime = std::max(recoveryTime, std::min(0.12, recoveryTime * 2.0));
        }

        // 位置衰减
        const double curP = offsetP_.norm();
        if (curP > kMicroZoneP) recoverySpanP_ = std::max(recoverySpanP_, curP);
        if (recoverySpanP_ > 0.0 || curP > kMicroZoneP) {
          if (recoveryTime <= 1e-6 || curP <= 1e-6) {
            offsetP_.setZero();
            recoverySpanP_ = 0.0;
          } else {
            const double expNext = curP * std::exp(-step / (0.45 * recoveryTime));
            const double minSpeed = std::max(recoverySpanP_, kMicroZoneP) / recoveryTime;
            const double linNext = std::max(0.0, curP - minSpeed * step);
            const double nextP = std::min(expNext, linNext);
            if (nextP <= 1e-6) {
              offsetP_.setZero();
              recoverySpanP_ = 0.0;
            } else {
              offsetP_ *= (nextP / curP);
            }
          }
        } else {
          const double keepP = microPosTau > 0.0 ? std::exp(-step / microPosTau) : 0.0;
          offsetP_ *= keepP;
        }

        // 旋转衰减
        const double curQ = offsetQ_.angularDistance(Eigen::Quaterniond::Identity());
        if (curQ > kMicroZoneQ) recoverySpanQ_ = std::max(recoverySpanQ_, curQ);
        if (recoverySpanQ_ > 0.0 || curQ > kMicroZoneQ) {
          if (recoveryTime <= 1e-6 || curQ <= 1e-6) {
            offsetQ_.setIdentity();
            recoverySpanQ_ = 0.0;
          } else {
            const double expNext = curQ * std::exp(-step / (0.45 * recoveryTime));
            const double minSpeed = std::max(recoverySpanQ_, kMicroZoneQ) / recoveryTime;
            const double linNext = std::max(0.0, curQ - minSpeed * step);
            const double nextQ = std::min(expNext, linNext);
            if (nextQ <= 1e-6) {
              offsetQ_.setIdentity();
              recoverySpanQ_ = 0.0;
            } else {
              offsetQ_ = Eigen::Quaterniond::Identity().slerp(nextQ / curQ, offsetQ_);
            }
          }
        } else {
          const double keepQ = microRotTau > 0.0 ? std::exp(-step / microRotTau) : 0.0;
          offsetQ_ = Eigen::Quaterniond::Identity().slerp(keepQ, offsetQ_);
        }
      }
    } else if (dt >= 0.25 || dt < -0.25) {
      offsetP_.setZero();
      offsetQ_.setIdentity();
      recoverySpanP_ = 0.0;
      recoverySpanQ_ = 0.0;
    }
  }
  lastRaw_ = {raw.deviceTime, raw.worldFromImu, raw.velocity, raw.angularVelocity};
  lastSmoothAt_ = Now();
  TrackerOutput out = std::move(raw);
  Eigen::Vector3d outP = p + offsetP_;
  Eigen::Quaterniond outQ = (offsetQ_ * q).normalized();
  // Still: the pose it came to rest at, whatever few-sensor optics (one base, a side
  // on the sheet) make of it meanwhile (live: 21 cm of depth drift on a bed).
  // 在新模式下，等待未归零的纠偏偏移收口后再锁静止，避免把过冲残余偏移冻在半路。
  const bool allowStillNow =
      !fastMode ||
      (offsetP_.norm() <= 0.002 && offsetQ_.angularDistance(Eigen::Quaterniond::Identity()) <= 0.01);
  if (still_ && holdStill_ && allowHold_ && allowStillNow) {
    if (!heldPose_) heldPose_ = Eigen::Isometry3d(Eigen::Translation3d(outP) * outQ);
    offsetP_ = heldPose_->translation() - p;  // moving off glides from here
    offsetQ_ = (Eigen::Quaterniond(heldPose_->rotation()) * q.conjugate()).normalized();
    out.worldFromImu = *heldPose_;
    out.velocity.setZero();
    out.angularVelocity.setZero();
    out.acceleration.setZero();
    coastAnchor_.reset();
    output_ = std::move(out);
    return;
  }
  heldPose_.reset();
  if (filter_->LastOpticalTime() != lastOpticalSeen_) {
    lastOpticalSeen_ = filter_->LastOpticalTime();
    lastOpticalTaken_ = Now();
  }
  const double dark = std::min(Now() - filter_->LastOpticalTime(), Now() - lastOpticalTaken_);
  // A lone multi-station base sweeps every N revolutions (66 ms at N = 4): that is
  // not darkness yet.
  if (dark > std::max(kCoastAfter, 1.25 * sweepInterval_)) {
    if (!coastAnchor_) {
      coastAnchor_ = CoastAnchor{outP, out.velocity, out.deviceTime, outP, out.velocity, out.deviceTime};
    }
    if (antiStrength > 0.0) {
      // 抑过冲模式（非 HMD）：Coasting 期间实时响应 IMU 反向刹车或静止信号，迅速刹停不再硬滑。
      const double coastDt = std::clamp(out.deviceTime - coastAnchor_->lastTime, 0.0, 0.1);
      const double tauBase = 0.12 - 0.075 * antiStrength;   // s: 0.12 -> 0.045
      const double tauBrake = 0.045 - 0.033 * antiStrength; // s: 0.045 -> 0.012
      const double speed = coastAnchor_->lastVel.norm();
      const double decel = speed > 1e-4 ? (-rawWorldAccel.dot(coastAnchor_->lastVel) / speed) : 0.0;
      const double velRatio = speed > 1e-4 ? (out.velocity.dot(coastAnchor_->lastVel) / (speed * speed)) : 0.0;
      const bool braking = still_ || out.velocity.norm() < 0.15 || decel > 3.0 || velRatio < 0.35;
      const double tau = braking ? tauBrake : tauBase;
      const double decay = coastDt > 0.0 ? std::exp(-coastDt / tau) : 1.0;
      coastAnchor_->lastPos += coastAnchor_->lastVel * (tau * (1.0 - decay));
      coastAnchor_->lastVel *= decay;
      coastAnchor_->lastTime = out.deviceTime;
      outP = coastAnchor_->lastPos;
      out.velocity = coastAnchor_->lastVel;
      out.acceleration.setZero();
      offsetP_ = outP - p;
    } else {
      const double t = std::max(0.0, out.deviceTime - coastAnchor_->time);
      const double decay = std::exp(-t / kCoastTau);
      outP = coastAnchor_->position + coastAnchor_->velocity * kCoastTau * (1 - decay);
      out.velocity = coastAnchor_->velocity * decay;
      out.acceleration.setZero();
      offsetP_ = outP - p;  // so light coming back glides from here
    }
  } else {
    if (coastAnchor_) {
      coastRecoveredAt_ = Now();
      coastAnchor_.reset();
    }
  }
  out.worldFromImu.translation() = outP;
  out.worldFromImu.linear() = outQ.toRotationMatrix();
  if (imuDisabled_) {
    if (out.velocity.norm() < 0.03) out.velocity.setZero();
    if (out.angularVelocity.norm() < 0.08) out.angularVelocity.setZero();
  }
  output_ = std::move(out);
}

// Physically still (lying on a bed or a desk, standing in a charger): the gyro, less
// the filter's bias, below ~0.9 deg/s and the accelerometer within 0.04 m/s^2 of its
// running mean, for 0.5 s. A hand held in the air doesn't get there; any motion
// leaves at once (2x the thresholds).
void DeviceTracker::TrackStillness(const ImuSample& s) {
  constexpr double kGyro = 0.015, kAccel = 0.04, kSettle = 0.5;
  const auto& x = filter_->Filter().x;
  const bool calibrated = filter_->Bootstrapped() && filter_->Filter().updateCount > 200;
  const Eigen::Vector3d bias = calibrated ? Eigen::Vector3d(x[19], x[20], x[21]) : Eigen::Vector3d::Zero();
  const double gyro = (Eigen::Vector3d(s.gyro[0], s.gyro[1], s.gyro[2]) - bias).norm();
  const Eigen::Vector3d a(s.accel[0], s.accel[1], s.accel[2]);
  if (!haveAccelMean_) { accelMean_ = a; haveAccelMean_ = true; }
  const double accel = (a - accelMean_).norm();
  accelMean_ += 0.05 * (a - accelMean_);
  const bool quiet = calibrated && !s.saturated && gyro < kGyro && accel < kAccel;
  const bool moving = !calibrated || s.saturated || gyro > 2 * kGyro || accel > 2 * kAccel;
  if (moving) { quietSince_.reset(); still_ = false; }
  else if (quiet && !quietSince_) quietSince_ = s.time;
  if (quietSince_ && s.time - *quietSince_ > kSettle) still_ = true;
}

std::vector<std::string> DeviceTracker::TakeLogs() {
  std::vector<std::string> out;
  out.swap(logs_);
  return out;
}

}  // namespace lh::runtime
