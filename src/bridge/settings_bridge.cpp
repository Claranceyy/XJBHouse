#include "bridge_commands.hpp"
#include "bridge_runtime.hpp"
#include "common/doorman_channel_settings.hpp"
#include "common/driver_settings.hpp"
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

std::string NormalizeSerialKey(std::string s) {
  while (!s.empty() && std::isspace(static_cast<unsigned char>(s.front()))) s.erase(s.begin());
  while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back()))) s.pop_back();
  for (char& c : s) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
  return s;
}

int ClampPctInt(double v) {
  return int(std::lround(std::clamp(std::isfinite(v) ? v : 50.0, 0.0, 100.0)));
}

json ReadTrackingSavedJson(const json& root) {
  const bool legacyStock = root.is_object() && root.contains("stockFilter") && root["stockFilter"].is_boolean() &&
                           root["stockFilter"].get<bool>();
  auto numRoot = [&](const char* k, double fb) {
    if (!root.is_object()) return ClampPctInt(fb);
    const auto it = root.find(k);
    return ClampPctInt(it != root.end() && it->is_number() ? it->get<double>() : fb);
  };
  const int gp = numRoot("predictionLevel", legacyStock ? 100.0 : 50.0);
  const int gj = numRoot("antiJitterLevel", legacyStock ? 0.0 : 50.0);
  const int gf = numRoot("antiFlyLevel", legacyStock ? 0.0 : 50.0);
  json dtOut = json::object();
  if (root.is_object()) {
    if (const auto dt = root.find("deviceTuning"); dt != root.end() && dt->is_object()) {
      for (const auto& [rawSer, val] : dt->items()) {
        if (!val.is_object()) continue;
        const std::string ser = NormalizeSerialKey(rawSer);
        if (ser.empty()) continue;
        auto numEntry = [&](const char* k, int fb) {
          const auto it = val.find(k);
          return it != val.end() && it->is_number() ? ClampPctInt(it->get<double>()) : fb;
        };
        dtOut[ser] = {
            {"predictionLevel", numEntry("predictionLevel", gp)},
            {"antiJitterLevel", numEntry("antiJitterLevel", gj)},
            {"antiFlyLevel", numEntry("antiFlyLevel", gf)},
        };
      }
    }
  }
  return {
      {"predictionLevel", gp},
      {"antiJitterLevel", gj},
      {"antiFlyLevel", gf},
      {"deviceTuning", std::move(dtOut)},
  };
}

void PatchTrackingSavedRoot(json& root, const json& params) {
  if (!root.is_object()) root = json::object();
  const json cur = ReadTrackingSavedJson(root);
  const std::string action = GetJsonString(params, "action", "set_global");
  const json& patch = (params.contains("tuning") && params["tuning"].is_object()) ? params["tuning"] : params;
  if (action == "set_global") {
    for (const char* k : {"predictionLevel", "antiJitterLevel", "antiFlyLevel"}) {
      if (patch.contains(k) && patch[k].is_number()) root[k] = ClampPctInt(patch[k].get<double>());
    }
    const std::string singleKey = GetJsonString(params, "key");
    if ((singleKey == "predictionLevel" || singleKey == "antiJitterLevel" || singleKey == "antiFlyLevel") &&
        params.contains("value") && params["value"].is_number()) {
      root[singleKey] = ClampPctInt(params["value"].get<double>());
    }
    return;
  }
  const std::string ser = NormalizeSerialKey(GetJsonString(params, "serial"));
  if (ser.empty()) throw std::invalid_argument("缺少设备序列号");
  json dtMap = cur["deviceTuning"];
  if (action == "clear_device") {
    if (ser == "*") dtMap = json::object();
    else dtMap.erase(ser);
    root["deviceTuning"] = std::move(dtMap);
    return;
  }
  if (action == "set_device") {
    json entry = dtMap.contains(ser) && dtMap[ser].is_object()
        ? dtMap[ser]
        : json{{"predictionLevel", cur["predictionLevel"]},
               {"antiJitterLevel", cur["antiJitterLevel"]},
               {"antiFlyLevel", cur["antiFlyLevel"]}};
    for (const char* k : {"predictionLevel", "antiJitterLevel", "antiFlyLevel"}) {
      if (patch.contains(k) && patch[k].is_number()) entry[k] = ClampPctInt(patch[k].get<double>());
    }
    const std::string singleKey = GetJsonString(params, "key");
    if ((singleKey == "predictionLevel" || singleKey == "antiJitterLevel" || singleKey == "antiFlyLevel") &&
        params.contains("value") && params["value"].is_number()) {
      entry[singleKey] = ClampPctInt(params["value"].get<double>());
    }
    dtMap[ser] = std::move(entry);
    root["deviceTuning"] = std::move(dtMap);
    return;
  }
  throw std::invalid_argument("未知的定位参数设置操作");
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
  const char* key = face ? "faceTracking" : "spaceCalibration";
  if (method.ends_with(".get_saved_config")) {
    const auto root = lh::settings::Read(path);
    const json section = GetJsonObject(root, key);
    return Ok(face ? lh::face::ConfigToJson(FaceConfig(section)) : NormalizeSpaceCalibSavedJson(section));
  }
  json result;
  lh::settings::Update(path, [&](json& root) {
    const json section = GetJsonObject(root, key);
    result = face ? PatchFaceConfig(section, params) : PatchSpaceCalib(section, params);
    root[key] = result;
    return true;
  });
  return Ok(std::move(result));
}
}  // namespace xjb::bridge
