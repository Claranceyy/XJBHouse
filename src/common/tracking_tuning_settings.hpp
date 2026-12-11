#pragma once

// Shared interpretation of tracking settings for the live driver and offline bridge.
// Migrate the old prediction slider to its overshoot-damping portion. Any obsolete
// acceleration controls are ignored: the runtime now reports full acceleration.
#include <algorithm>
#include <array>
#include <cctype>
#include <cmath>
#include <string>
#include <string_view>
#include <nlohmann/json.hpp>

namespace lh::tracking_settings {
using json = nlohmann::json;
inline constexpr std::array<const char*, 3> kKeys{
    "overshootLevel", "antiJitterLevel", "antiFlyLevel"};
inline bool IsKey(std::string_view key) {
  return key == "predictionLevel" ||
      std::any_of(kKeys.begin(), kKeys.end(), [&](const char* k) { return key == k; });
}
inline std::string NormalizeSerial(std::string s) {
  while (!s.empty() && std::isspace(static_cast<unsigned char>(s.front()))) s.erase(s.begin());
  while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back()))) s.pop_back();
  for (char& c : s) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
  return s;
}
inline double Number(const json& j, const char* key, double fallback) {
  if (!j.is_object()) return fallback;
  const auto it = j.find(key);
  if (it == j.end() || !it->is_number()) return fallback;
  const double x = it->get<double>();
  return std::isfinite(x) ? x : fallback;
}
inline double Percent(const json& j, const char* key, double fallback) {
  return std::clamp(Number(j, key, fallback), 0.0, 100.0);
}
inline json Defaults(bool stock, bool smoothingOff = false) {
  return {{"overshootLevel", 0},
          {"antiJitterLevel", stock || smoothingOff ? 0 : 50}, {"antiFlyLevel", stock ? 0 : 50}};
}
inline json ReadEntry(const json& j, json fallback) {
  const double pred = Percent(j, "predictionLevel", -1);
  // A missing legacy key must not replace inherited independent values.
  if (j.is_object() && j.contains("predictionLevel") && j["predictionLevel"].is_number()) {
    fallback["overshootLevel"] = std::clamp(100.0 - 2.0 * pred, 0.0, 100.0);
  }
  json out = json::object();
  for (const auto* k : kKeys) out[k] = Percent(j, k, fallback.at(k).get<double>());
  return out;
}
inline json ReadGlobal(const json& root) {
  const bool stock = root.is_object() && root.contains("stockFilter") &&
                     root["stockFilter"].is_boolean() && root["stockFilter"].get<bool>();
  const bool smoothingOff = std::lround(std::clamp(Number(root, "smoothingMode", 0), 0.0, 3.0)) == 3;
  return ReadEntry(root, Defaults(stock, smoothingOff));
}
inline json ReadSaved(const json& root) {
  json global = ReadGlobal(root);
  json devices = json::object();
  if (root.is_object()) {
    const auto it = root.find("deviceTuning");
    if (it != root.end() && it->is_object()) {
      for (const auto& [raw, value] : it->items()) {
        const auto serial = NormalizeSerial(raw);
        if (!serial.empty() && value.is_object()) devices[serial] = ReadEntry(value, global);
      }
    }
  }
  global["deviceTuning"] = std::move(devices);
  return global;
}
// Patch only the supplied settings, using the effective values before editing.
// Legacy prediction patches change only damping; explicit new keys take precedence.
inline bool PatchValues(json& entry, const json& patch, const std::string& singleKey = {},
                        const json& singleValue = nullptr) {
  json values = patch.is_object() ? patch : json::object();
  if (IsKey(singleKey) && singleValue.is_number()) values[singleKey] = singleValue;
  bool changed = false;
  if (values.contains("predictionLevel") && values["predictionLevel"].is_number()) {
    const double pred = Percent(values, "predictionLevel", 50.0);
    entry["overshootLevel"] = std::clamp(100.0 - 2.0 * pred, 0.0, 100.0);
    changed = true;
  }
  for (const auto* k : kKeys) {
    if (values.contains(k) && values[k].is_number()) {
      entry[k] = std::round(Percent(values, k, entry.at(k).get<double>()));
      changed = true;
    }
  }
  return changed;
}
inline bool PatchGlobal(json& root, const json& patch, const std::string& key = {},
                        const json& value = nullptr) {
  json global = ReadGlobal(root);
  if (!PatchValues(global, patch, key, value)) return false;
  if (!root.is_object()) root = json::object();
  for (const auto* k : kKeys) root[k] = global[k];
  root.erase("accelerationLevel");
  return true;
}
inline bool PatchDevice(json& root, const std::string& serial, const json& patch,
                        const std::string& key = {}, const json& value = nullptr) {
  if (serial.empty()) return false;
  json global = ReadGlobal(root);
  json saved = ReadSaved(root);
  const auto it = saved["deviceTuning"].find(serial);
  json entry = it == saved["deviceTuning"].end() ? global : *it;
  if (!PatchValues(entry, patch, key, value)) return false;
  if (!root.is_object()) root = json::object();
  if (!root.contains("deviceTuning") || !root["deviceTuning"].is_object()) root["deviceTuning"] = json::object();
  auto& devices = root["deviceTuning"];
  for (auto it = devices.begin(); it != devices.end();) {
    if (NormalizeSerial(it.key()) == serial) it = devices.erase(it);
    else ++it;
  }
  devices[serial] = std::move(entry);
  return true;
}
}  // namespace lh::tracking_settings
