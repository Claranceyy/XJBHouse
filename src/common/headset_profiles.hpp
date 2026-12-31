#pragma once

#include <nlohmann/json.hpp>
#include <algorithm>
#include <cctype>
#include <cstdio>
#include <filesystem>
#include <stdexcept>
#include <string>

namespace lh::headsets {
using Json = nlohmann::json;

inline std::string Normalize(std::string s) {
  auto space = [](unsigned char c) { return c <= 32; };
  s.erase(s.begin(), std::find_if_not(s.begin(), s.end(), space));
  s.erase(std::find_if_not(s.rbegin(), s.rend(), space).base(), s.end());
  for (char& c : s) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
  return s;
}

struct Identity {
  std::string key;
  std::string model;
  bool reliable = false;

  static Identity From(const std::string& serial, const std::string& model, const std::string& system) {
    auto id = Normalize(serial);
    if (id == "unknown" || id == "none" || id == "n/a" || id == "hmd" ||
        id.find_first_not_of("0- ") == std::string::npos) id.clear();
    // Include the driver and model. Some streamers reuse one serial for different models.
    // Neither the driver serial nor any UI text ever becomes part of a file path.
    return {Json::array({Normalize(system), Normalize(model), id}).dump(-1, ' ', false, Json::error_handler_t::replace),
            model.empty() ? "HMD" : model, !id.empty()};
  }
};

inline bool ValidId(const std::string& id) {
  return id.size() == 6 && id.front() == 'H' && id.find_first_not_of("0123456789", 1) == std::string::npos;
}

inline std::string LastId(const Json& root) {
  const auto it = root.find("headsetProfiles");
  if (it == root.end() || !it->is_object()) return {};
  const auto id = it->value("last", "");
  return ValidId(id) && it->contains("items") && it->at("items").contains(id) ? id : "";
}

inline const Json& Calibration(const Json& root, const std::string& id) {
  static const Json empty = nullptr;
  const auto group = root.find("headsetCalibrations");
  if (!id.empty() && (group == root.end() || !group->is_object())) return empty;
  const auto& obj = id.empty() ? root : *group;
  auto it = obj.find(id.empty() ? "spaceCalibration" : id);
  return it == obj.end() ? empty : *it;
}

inline Json& WritableCalibration(Json& root, const std::string& id) {
  if (id.empty()) return root["spaceCalibration"];
  if (!ValidId(id)) throw std::invalid_argument("Invalid headset profile");
  return root["headsetCalibrations"][id];
}

struct Choice {
  std::string id;
  Json status;
  bool created = false;
  bool migrate = false;
};

// Only entries matching this SteamVR identity can be selected. When two headsets
// present the same properties, the user must choose at the next connection.
inline Choice Select(Json& root, const Identity& device, const std::string& action = "detect",
                     std::string id = {}, const std::string& name = {}, bool automatic = false) {
  if (device.key.empty()) throw std::invalid_argument("No headset");
  if (!root.contains("headsetProfiles")) root["headsetProfiles"] = Json::object();
  auto& index = root.at("headsetProfiles");
  if (!index.is_object()) throw std::runtime_error("Invalid headset profile index");
  if (!index.contains("items")) index["items"] = Json::object();
  auto& items = index.at("items");
  if (!items.is_object()) throw std::runtime_error("Invalid headset profile list");
  Json matches = Json::array();
  for (const auto& [code, entry] : items.items()) {
    if (!ValidId(code) || !entry.is_object() || entry.value("key", "").empty())
      throw std::runtime_error("Invalid headset profile entry");
    if (entry.value("key", "") == device.key) matches.push_back(code);
  }
  Choice result;
  if (action == "detect") {
    id = device.reliable && matches.size() == 1 ? matches.front().get<std::string>() : "";
  } else if (action != "create" && action != "choose" && action != "edit") {
    throw std::invalid_argument("Unknown headset profile action");
  }
  if (action == "create" || action == "edit") {
    if (Normalize(name).empty() || name.size() > 120 || std::any_of(name.begin(), name.end(), [](unsigned char c){return c < 32;}))
      throw std::invalid_argument("Invalid headset profile name");
  }
  if (action == "create" || (action == "detect" && matches.empty() && device.reliable)) {
    if (items.size() >= 256) throw std::runtime_error("Headset profile limit reached");
    char code[16];
    for (int i = 1;; ++i) {
      std::snprintf(code, sizeof code, "H%05d", i);
      if (!items.contains(code)) break;
    }
    id = code;
    result.created = true;
    result.migrate = items.empty();
    items[id] = {{"key", device.key}, {"name", action == "create" ? name : device.model}, {"automatic", false}};
    matches.push_back(id);
    if (result.migrate && Calibration(root, "").is_object()) {
      const Json legacy = Calibration(root, "");
      WritableCalibration(root, id) = legacy;
    }
  }
  const bool choose = !id.empty();
  if ((action != "detect" || choose) && std::find(matches.begin(), matches.end(), id) == matches.end())
    throw std::invalid_argument("Headset profile does not match");
  if (action == "edit") {
    items[id]["name"] = name;
    items[id]["automatic"] = automatic;
  }
  Json options = Json::array();
  for (const auto& match : matches) {
    const auto code = match.get<std::string>();
    options.push_back({{"id", code}, {"name", items.at(code).value("name", code)}});
  }
  if (choose) index["last"] = id;
  result.id = id;
  result.status = {{"id", id}, {"name", choose ? items.at(id).value("name", id) : ""},
                   {"automatic", choose && items.at(id).value("automatic", false)},
                   {"manual", !device.reliable || matches.size() > 1}, {"choices", std::move(options)}};
  return result;
}

inline std::filesystem::path Prepare(const std::filesystem::path& folder, const Choice& choice) {
  if (!ValidId(choice.id)) throw std::invalid_argument("Invalid headset profile path");
  const auto dir = folder / "headsets" / choice.id;
  std::filesystem::create_directories(dir);
  // Copy once, leaving the original files available to old drivers.
  if (choice.migrate) {
    for (const auto* file : {"roommap.json", "roommap.json.before-reset.json", "hostframe.json"}) {
      if (!std::filesystem::is_regular_file(folder / file)) continue;
      auto tmp = dir / (std::string(file) + ".migrating");
      std::filesystem::copy_file(folder / file, tmp, std::filesystem::copy_options::overwrite_existing);
      if (!std::filesystem::exists(dir / file)) std::filesystem::rename(tmp, dir / file);
      else std::filesystem::remove(tmp);
    }
  }
  return dir;
}
}  // namespace lh::headsets
