#include "bridge_commands.hpp"
#include "bridge_runtime.hpp"
#include "common/doorman_channel_settings.hpp"
#include "common/driver_settings.hpp"
#include "common/headset_profiles.hpp"
#include "common/tracking_tuning_settings.hpp"
#include "openvr/face_tracking_types.hpp"

#include <algorithm>
#include <cctype>
#include <cmath>

namespace xjb::bridge {
namespace {
json NormalizeSpaceCalibSavedJson(json sc) {
  if (!sc.is_object()) sc = json::object();
  if (!sc.contains("enabled") || !sc["enabled"].is_boolean()) sc["enabled"] = true;
  if (!sc.contains("autoApply") || !sc["autoApply"].is_boolean()) sc["autoApply"] = true;
  if (!sc.contains("speed") || !sc["speed"].is_string()) {
    sc["speed"] = "normal";
  } else {
    const std::string spd = sc["speed"].get<std::string>();
    if (spd != "fast" && spd != "normal" && spd != "slow") sc["speed"] = "normal";
  }
  if (!sc.contains("refSerial") || !sc["refSerial"].is_string()) sc["refSerial"] = "hmd";
  if (!sc.contains("targetSerial") || !sc["targetSerial"].is_string()) sc["targetSerial"] = "";
  if (!sc.contains("continuous") || !sc["continuous"].is_boolean()) sc["continuous"] = false;
  if (!sc.contains("contTrackerSerial") || !sc["contTrackerSerial"].is_string()) sc["contTrackerSerial"] = "";
  if (!sc.contains("hideHeadTracker") || !sc["hideHeadTracker"].is_boolean()) sc["hideHeadTracker"] = false;
  return sc;
}

json PatchSpaceCalib(json sc, const json& params) {
  sc = NormalizeSpaceCalibSavedJson(std::move(sc));
  // Classify legacy rooms under their ORIGINAL mode before applying an offline mode switch.
  if (!sc.contains("continuousRooms")) {
    sc["continuousRooms"] = json::object();
    if (sc.at("continuous").get<bool>() && sc.contains("rooms") && sc["rooms"].is_object()) {
      sc["continuousRooms"].swap(sc["rooms"]);
      for (auto& slot : sc["continuousRooms"]) {
        if (slot.is_object() && !slot.contains("trackerSerial")) slot["trackerSerial"] = sc["contTrackerSerial"];
      }
    }
  }
  for (const char* bKey : {"enabled", "autoApply", "continuous", "hideHeadTracker"}) {
    if (params.contains(bKey) && params[bKey].is_boolean()) {
      sc[bKey] = params[bKey].get<bool>();
    }
  }
  for (const char* sKey : {"refSerial", "targetSerial", "contTrackerSerial"}) {
    if (params.contains(sKey) && params[sKey].is_string()) {
      sc[sKey] = params[sKey].get<std::string>();
    }
  }
  if (params.contains("speed") && params["speed"].is_string()) {
    const std::string spd = params["speed"].get<std::string>();
    if (spd == "fast" || spd == "normal" || spd == "slow") {
      sc["speed"] = spd;
    }
  }
  return sc;
}

lh::face::FaceTrackingConfig FaceConfig(const json& section) {
  lh::face::FaceTrackingConfig cfg{};
  if (section.is_object()) lh::face::ConfigFromJson(section, cfg);
  return cfg;
}

json GetJsonObject(const json& root, const char* key) {
  if (!root.is_object()) return json::object();
  const auto it = root.find(key);
  return it != root.end() && it->is_object() ? *it : json::object();
}

std::string GetJsonString(const json& obj, const char* key, const std::string& fallback = {}) {
  if (!obj.is_object()) return fallback;
  const auto it = obj.find(key);
  return it != obj.end() && it->is_string() ? it->get<std::string>() : fallback;
}

json ReadTrackingSavedJson(const json& root) {
  return lh::tracking_settings::ReadSaved(root);
}

void PatchTrackingSavedRoot(json& root, const json& params) {
  if (!root.is_object()) root = json::object();
  const std::string action = GetJsonString(params, "action", "set_global");
  const json& patch = (params.contains("tuning") && params["tuning"].is_object()) ? params["tuning"] : params;
  const auto key = GetJsonString(params, "key");
  const auto value = params.value("value", json{});
  if (action == "set_global") {
    if (!lh::tracking_settings::PatchGlobal(root, patch, key, value))
      throw std::invalid_argument("No tracking tuning values provided");
    return;
  }
  const auto ser = lh::tracking_settings::NormalizeSerial(GetJsonString(params, "serial"));
  if (ser.empty()) throw std::invalid_argument("Missing device serial");
  if (action == "clear_device") {
    if (!root.contains("deviceTuning") || !root["deviceTuning"].is_object()) return;
    auto& devices = root["deviceTuning"];
    if (ser == "*") devices = json::object();
    else for (auto it = devices.begin(); it != devices.end();) {
      if (lh::tracking_settings::NormalizeSerial(it.key()) == ser) it = devices.erase(it);
      else ++it;
    }
    return;
  }
  if (action == "set_device") {
    if (!lh::tracking_settings::PatchDevice(root, ser, patch, key, value))
      throw std::invalid_argument("No tracking tuning values provided");
    return;
  }
  throw std::invalid_argument("Unknown tracking tuning action");
}

json PatchFaceConfig(const json& section, const json& params) {
  auto cfg = FaceConfig(section);
  const std::string action = GetJsonString(params, "action");
  if (action == "set_tuning") {
    const std::string scope = GetJsonString(params, "scope", "global");
    const json& patch = params.contains("tuning") && params["tuning"].is_object() ? params["tuning"] : params;
    if (scope == "avatar") {
      const std::string avId = GetJsonString(params, "avatarId");
      if (!avId.empty()) {
        auto it = cfg.avatarOverrides.find(avId);
        if (it == cfg.avatarOverrides.end()) {
          lh::face::FaceTuningParams tp = cfg.globalTuning;
          lh::face::TuningFromJson(patch, tp);
          cfg.avatarOverrides[avId] = tp;
        } else {
          lh::face::TuningFromJson(patch, it->second);
        }
      }
    } else {
      lh::face::TuningFromJson(patch, cfg.globalTuning);
    }
  } else if (action == "clear_avatar_override") {
    const std::string avId = GetJsonString(params, "avatarId");
    if (!avId.empty()) cfg.avatarOverrides.erase(avId);
  } else if (action == "reset_tuning") {
    const std::string scope = GetJsonString(params, "scope", "global");
    const std::string avId = GetJsonString(params, "avatarId");
    if (scope == "avatar" && !avId.empty()) {
      cfg.avatarOverrides[avId] = lh::face::FaceTuningParams{};
    } else {
      cfg.globalTuning = lh::face::FaceTuningParams{};
    }
  } else if (action == "set_paused") {
    const auto pIt = params.find("paused");
    cfg.paused = (pIt != params.end() && pIt->is_boolean()) ? pIt->get<bool>() : !cfg.paused;
  } else if (action == "set_custom_rules" && params.contains("customRules") && params["customRules"].is_array()) {
    cfg.customRules.clear();
    for (const auto& item : params["customRules"]) {
      lh::face::FaceCustomRule r;
      if (lh::face::CustomRuleFromJson(item, r)) cfg.customRules.push_back(std::move(r));
    }
  } else {
    const json& src = params.contains("config") && params["config"].is_object() ? params["config"] : params;
    std::string reason;
    if (action != "set_config") throw std::invalid_argument("未知的面捕设置操作");
    if (!lh::face::ApplyConfigPatch(src, cfg, &reason)) throw std::invalid_argument(reason);
  }
  return lh::face::ConfigToJson(cfg);
}
}  // namespace

char* SettingsCommand(const std::string& method, const json& params) {
  const auto path = lh::doorman_channels::DriverSettingsPath();
  if (method.starts_with("tracking.")) {
    if (method == "tracking.get_saved_config") {
      return Ok(ReadTrackingSavedJson(lh::settings::Read(path)));
    }
    json result;
    lh::settings::Update(path, [&](json& root) {
      PatchTrackingSavedRoot(root, params);
      result = ReadTrackingSavedJson(root);
      return true;
    });
    return Ok(std::move(result));
  }
  const bool face = method.starts_with("facetracking.");
  auto readSection = [&](const json& root) -> json {
    if (face) return GetJsonObject(root, "faceTracking");
    return lh::headsets::Calibration(root, lh::headsets::LastId(root));
  };
  auto withProfile = [&](json value, const json& root) {
    if (!face) {
      auto id = lh::headsets::LastId(root);
      value["profileId"] = id;
      value["profileName"] = id.empty() ? "" : root.at("headsetProfiles").at("items").at(id).value("name", id);
    }
    return value;
  };
  if (method.ends_with(".get_saved_config")) {
    const auto root = lh::settings::Read(path);
    const json section = readSection(root);
    return Ok(face ? lh::face::ConfigToJson(FaceConfig(section)) : withProfile(NormalizeSpaceCalibSavedJson(section), root));
  }
  json result;
  lh::settings::Update(path, [&](json& root) {
    const json section = readSection(root);
    result = face ? PatchFaceConfig(section, params) : PatchSpaceCalib(section, params);
    if (face) root["faceTracking"] = result;
    else {
      const auto id = lh::headsets::LastId(root);
      if (params.contains("profileId") && params.at("profileId") != id)
        throw std::invalid_argument("Headset profile changed. Refresh and try again.");
      lh::headsets::WritableCalibration(root, id) = result;
      result = withProfile(result, root);
    }
    return true;
  });
  return Ok(std::move(result));
}
}  // namespace xjb::bridge
