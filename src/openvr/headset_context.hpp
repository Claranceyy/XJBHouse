#pragma once

#include "calibration_settings.hpp"
#include "common/headset_profiles.hpp"
#include "host_frame.hpp"
#include "platform/platform.hpp"

#include <chrono>

namespace lh::openvr {

// Used only on the driver thread. No disk access or JSON work while the same
// headset remains connected. A profile transition is also a calibration write barrier.
class HeadsetContext {
  using Json = nlohmann::json;
 public:
  void Start(const std::filesystem::path& settings) {
    *this = HeadsetContext{};
    path_ = settings;
    generation_ = std::chrono::steady_clock::now().time_since_epoch().count();
  }
  bool Enabled() const { return !path_.empty(); }
  bool Ready() const { return !Enabled() || (connected_ && !id_.empty() && ready_); }
  bool Bound() const { return !Enabled() || !id_.empty(); }
  bool CanApply() const { return !Enabled() || (ready_ && !id_.empty()); }
  const std::string& Id() const { return id_; }
  const std::string& Token() const { return token_; }

  Json Status(const SessionSnapshot& room) const {
    auto result = status_;
    result["connected"] = connected_;
    result["token"] = token_;
    result["moved"] = room.layoutMoved;
    result["relearned"] = room.layoutRelearned;
    if (!room.layoutError.empty()) result["layoutError"] = room.layoutError;
    if (!failure_.empty()) result["error"] = failure_;
    return result;
  }

  // Debounce the metadata published during SteamVR startup. Never use a missing
  // serial as permission to inherit the previously connected headset's layout.
  template<class Runtime>
  bool Observe(double now, bool present, const std::string& serial, const std::string& model,
               const std::string& system, Runtime& runtime, CalibrationSettings& store,
               SpaceCalibrator& calibration, HostFrame& host) {
    if (!Enabled()) return false;
    if (!present) {
      if (connected_) {
        disconnectedAt_ = now;
        runtime.SetAutomaticRoomRelearn(false);
      }
      connected_ = false;
      return false;
    }
    const bool again = !connected_;
    connected_ = true;
    if (again || serial != serial_ || model != model_ || system != system_) {
      serial_ = serial;
      model_ = model;
      system_ = system;
      auto next = headsets::Identity::From(serial, model, system);
      if (next.key != identity_.key || (again && now - disconnectedAt_ > 1.0 && status_.value("manual", false))) {
        runtime.SetAutomaticRoomRelearn(false);
        identity_ = std::move(next);
        due_ = now + (identity_.reliable ? 0.30 : 1.5);
        ready_ = false;
        retryAt_ = 0;
        failure_.clear();
        status_ = Empty();
        BumpToken();
      } else if (again && Ready()) {
        runtime.SetAutomaticRoomRelearn(status_.value("automatic", false));
      }
    }
    if (ready_ || now < retryAt_) return false;
    try {
      if (!id_.empty()) {
        // Retire the outgoing transform immediately, even if the next device
        // will require the player to choose between indistinguishable profiles.
        store.Stop(calibration);
        Bind({}, false, {}, nullptr, runtime, store, calibration, host);
        return true;
      }
      if (now < due_) return false;
      return Select("detect", "", "", false, runtime, store, calibration, host);
    } catch (const std::exception& ex) {
      failure_ = ex.what();
      retryAt_ = now + 5;
      return false;
    }
  }

  template<class Runtime>
  bool Command(const Json& cmd, Runtime& runtime, CalibrationSettings& store,
               SpaceCalibrator& calibration, HostFrame& host) {
    if (!Enabled() || !connected_ || !ready_ || token_.empty() || cmd.value("token", "") != token_)
      throw std::invalid_argument("Headset changed. Refresh and try again.");
    const auto action = cmd.value("action", "");
    const auto code = cmd.value("profileId", "");
    if ((action != "create" && action != "choose" && action != "edit") ||
        (action == "edit" && (id_.empty() || code != id_)))
      throw std::invalid_argument("Invalid headset selection");
    return Select(action, code, cmd.value("name", ""), cmd.value("automatic", false),
                  runtime, store, calibration, host);
  }

 private:
  static Json Empty() {
    return {{"id",""},{"name",""},{"choices", Json::array()},{"manual",false},{"automatic",false}};
  }
  void BumpToken() {
    token_ = id_ + "/" + std::to_string(++generation_);
  }
  template<class Runtime>
  bool Select(const std::string& action, const std::string& code, const std::string& name, bool automatic,
              Runtime& runtime, CalibrationSettings& store, SpaceCalibrator& calibration, HostFrame& host) {
    if (!id_.empty() && action != "edit") store.Stop(calibration);
    headsets::Choice choice;
    Json saved;
    std::filesystem::path dir;
    std::string last;
    settings::Update(path_, [&](Json& root) {
      last = headsets::LastId(root);
      choice = headsets::Select(root, identity_, action, code, name, automatic);
      if (!choice.id.empty() && choice.id != id_) {
        dir = headsets::Prepare(path_.parent_path(), choice);
        saved = headsets::Calibration(root, choice.id);
        if (!saved.is_null() && !saved.is_object()) throw std::runtime_error("Invalid headset calibration");
      }
      return choice.created || action == "edit" || last != headsets::LastId(root);
    });
    const bool changed = choice.id != id_;
    const bool enabled = choice.status.value("automatic", false);
    if (changed) {
      try {
        Bind(choice.id, enabled, dir, saved, runtime, store, calibration, host);
      } catch (...) {
        // Loading a broken map must not point offline edits at a failed selection.
        if (last != choice.id) settings::Update(path_, [&](Json& root) {
          if (headsets::LastId(root) != choice.id) return false;
          root["headsetProfiles"]["last"] = last;
          return true;
        });
        throw;
      }
    } else runtime.SetAutomaticRoomRelearn(enabled);
    status_ = std::move(choice.status);
    ready_ = true;
    failure_.clear();
    if (changed || action == "detect") BumpToken();
    return changed;
  }

  template<class Runtime>
  void Bind(const std::string& next, bool automatic, const std::filesystem::path& dir,
            const Json& saved, Runtime& runtime, CalibrationSettings& store,
            SpaceCalibrator& calibration, HostFrame& host) {
    HostFrame frame;
    SpaceCalibrator fresh;
    CalibrationSettings writes;
    writes.Reset(path_, next);
    if (!next.empty()) {
      frame.Load(platform::PathUtf8(dir / "hostframe.json"));
      if (saved.is_object()) fresh.LoadFromJson(saved);
      writes.Observe(saved);
    }
    std::string why;
    if (!runtime.SwitchRoomMap(next.empty() ? "" : platform::PathUtf8(dir / "roommap.json"), automatic, &why))
      throw std::runtime_error(why.empty() ? "Headset layout switch failed" : why);
    calibration = std::move(fresh);
    store = std::move(writes);
    host = std::move(frame);
    id_ = next;
  }

  std::filesystem::path path_;
  headsets::Identity identity_;
  std::string serial_, model_, system_, id_, token_, failure_;
  Json status_ = Empty();
  bool connected_ = false, ready_ = false;
  uint64_t generation_ = 0;
  double disconnectedAt_ = -1e300, due_ = 0, retryAt_ = -1e300;
};
}  // namespace lh::openvr
