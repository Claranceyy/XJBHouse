#pragma once

#include <algorithm>
#include <set>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>
#include <nlohmann/json.hpp>
#include "common/slimevr_flash.hpp"

namespace xjb::bridge {
enum class OtaKind { Tracker, Repeater, Receiver };
struct OtaTarget {
  OtaKind kind;
  std::string receiver;
  int slot = -1;
  std::string pairId;
  std::string deviceSerial;
  int board = -1;
};

// The control manager adds OHDG- to the USB serial. Never match just half of a hardware ID here.
inline bool OtaUsbSerialMatches(const std::string& raw, const std::string& expected) {
  const auto id = lh::slimevr_flash::NormalizeSerial(raw);
  return !id.empty() && id == lh::slimevr_flash::NormalizeSerial(expected);
}

inline OtaTarget ReadTrackerTarget(const nlohmann::json& value, int slotCount) {
  OtaTarget s{OtaKind::Tracker, value.value("serial", std::string{}), value.value("slot", -1),
              value.value("pairId", std::string{}), value.value("deviceSerial", std::string{})};
  if (s.receiver.empty() || s.slot < 0 || s.slot >= slotCount || (s.pairId.empty() && s.deviceSerial.empty()))
    throw std::runtime_error("缺少有效的接收器、槽位或 TK 身份，请刷新设备列表");
  return s;
}

// Rebuild phase order at the bridge. A stale or malformed list must fail before the first write.
inline std::vector<OtaTarget> ReadOtaBatch(const nlohmann::json& values, int slots, int repeaters) {
  if (!values.is_array() || values.empty()) throw std::runtime_error("请选择至少一台可升级设备");
  std::set<std::pair<std::string, int>> tkSlots, relaySlots;
  std::set<std::string> tkPairs, receiverIds;
  std::vector<OtaTarget> targets;
  for (const auto& value : values) {
    const auto kind = value.at("kind").get<std::string>();
    if (kind == "tracker") {
      auto s = ReadTrackerTarget(value, slots);
      if (!tkSlots.emplace(s.receiver, s.slot).second || (!s.pairId.empty() && !tkPairs.insert(s.pairId).second))
        throw std::runtime_error("升级列表中有重复槽位或 TK 绑定");
      targets.push_back(std::move(s));
    } else {
      OtaTarget s{OtaKind::Receiver, value.at("serial").get<std::string>(), -1, {}, {}, -1};
      s.board = value.at("board").get<int>();
      if (s.receiver.empty() || s.board < 0) throw std::runtime_error("接收器身份或板型不完整");
      if (kind == "repeater") {
        s.kind = OtaKind::Repeater;
        s.slot = value.at("satId").get<int>();
        s.deviceSerial = value.at("deviceSerial").get<std::string>();
        if (s.deviceSerial.size() != 16 || s.deviceSerial.find_first_not_of("0123456789ABCDEF") != std::string::npos)
          throw std::runtime_error("未确认无线中继器的完整硬件序列号，请刷新设备列表");
        if (s.slot < 0 || s.slot >= repeaters || !relaySlots.emplace(s.receiver, s.slot).second)
          throw std::runtime_error("中继器身份或槽位无效");
      } else if (kind != "receiver") throw std::runtime_error("无法识别的升级目标");
      const auto& id = s.kind == OtaKind::Receiver ? s.receiver : s.deviceSerial;
      if (!receiverIds.insert(lh::slimevr_flash::NormalizeSerial(id)).second) throw std::runtime_error("同一接收器出现在多个升级目标中");
      targets.push_back(std::move(s));
    }
  }
  std::stable_sort(targets.begin(), targets.end(), [](const auto& a, const auto& b) { return a.kind < b.kind; });
  return targets;
}
// Each step returns only after its hardware worker has relinquished the device.
template<class Execute>
void ExecuteOtaBatch(const std::vector<OtaTarget>& targets, Execute execute) {
  for (size_t i = 0; i < targets.size(); ++i) {
    const auto& t = targets[i];
    try {
      execute(t, i);
    } catch (const std::exception& e) {
      const std::string route = t.kind == OtaKind::Receiver ? t.receiver :
          t.receiver + " · " + (t.kind == OtaKind::Tracker ? "S" : "中继槽 ") + std::to_string(t.slot);
      throw std::runtime_error(route + "：" + e.what() + "。后续未执行 " +
                               std::to_string(targets.size() - i - 1) + " 台");
    }
  }
}
} // namespace xjb::bridge
