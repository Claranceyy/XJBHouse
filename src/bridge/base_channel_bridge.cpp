#include "bridge_commands.hpp"
#include "bridge_runtime.hpp"
#include "base_channels.hpp"
#include "system.hpp"

namespace xjb::bridge {

char* BaseChannelCommand(const std::string& method, const json& params) {
  lh::platform::FirmwareFlashLock writeLease;
  if ((method == "ble.set_base_channel" || method == "ble.auto_resolve_channels") && !writeLease.TryAcquire())
    return Err("设备维护中，请等待完成后再修改基站信道");
  if (method == "ble.set_base_channel") {
    if (!openhouse::overlay::HaveBaseChannelBackend()) {
      return Err("未加载蓝牙基站控制组件 lighthouse.dll / liblighthouse.so");
    }
    openhouse::overlay::BaseChannelChange change;
    change.serial = params.value("serial", std::string{});
    change.from = params.value("from", 0);
    change.to = params.value("to", 1);
    auto disc = openhouse::overlay::DiscoverBaseChannel(change);
    if (!disc.error.empty()) return Err(disc.error);
    if (!disc.write) return Err("未能建立基站 BLE 写入通道");
    const std::string writeErr = disc.write();
    if (!writeErr.empty()) return Err(writeErr);
    return Ok({{"serial", change.serial}, {"to", change.to}});
  }

  if (method == "ble.auto_resolve_channels" || method == "ble.plan_channels") {
    const bool planOnly = method == "ble.plan_channels";
    if (!planOnly && !openhouse::overlay::HaveBaseChannelBackend()) {
      return Err("未加载蓝牙基站控制组件 lighthouse.dll / liblighthouse.so");
    }
    openhouse::viewer::State st;
    st.time = params.value("time", 100.0);
    if (params.contains("bases") && params["bases"].is_array()) {
      for (const auto& jb : params["bases"]) {
        openhouse::viewer::Base b;
        b.serial = jb.value("serial", std::string{});
        if (jb.contains("channel")) {
          if (jb["channel"].is_string()) b.channel = jb["channel"].get<std::string>();
          else if (jb["channel"].is_number_integer()) b.channel = std::to_string(jb["channel"].get<int>());
        }
        b.lh2 = jb.value("lh2", true);
        b.seen = jb.value("seen", true);
        b.channelObservedAt = jb.value("channelObservedAt", st.time - 1.0);
        st.bases.push_back(std::move(b));
      }
    }
    const auto moves = openhouse::overlay::ResolveBaseChannels(st);
    if (moves.empty()) return Ok({{"moved", json::array()}, {"message", "当前所有 2.0 基站信道均无冲突"}});
    json moved = json::array();
    for (const auto& mv : moves) {
      moved.push_back({{"serial", mv.serial}, {"from", mv.from}, {"to", mv.to}});
      if (planOnly) continue;
      auto disc = openhouse::overlay::DiscoverBaseChannel(mv);
      if (!disc.error.empty()) return Err(mv.serial + ": " + disc.error);
      if (!disc.write) return Err(mv.serial + ": 无法写入基站信道");
      const std::string werr = disc.write();
      if (!werr.empty()) return Err(mv.serial + ": " + werr);
    }
    return Ok({{"moved", moved}});
  }
  return Err("Unknown bridge method: " + method);
}
}  // namespace xjb::bridge
