#include "telemetry_server.hpp"

#include <cctype>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <nlohmann/json.hpp>

#include "lh/telemetry.hpp"
#include "lh/version.hpp"

#ifdef _WIN32
#include <process.h>
#define LH_GETPID _getpid
#else
#include <unistd.h>
#define LH_GETPID getpid
#endif

namespace lh::openvr {
namespace {
using json = nlohmann::json;

const char* RoleName(DeviceRole role) {
  switch (role) {
    case DeviceRole::Hmd: return "hmd";
    case DeviceRole::Controller: return "controller";
    case DeviceRole::Tracker: return "tracker";
    case DeviceRole::BaseStation: return "base";
  }
  return "tracker";
}

const char* ResultName(TrackingResult result) {
  switch (result) {
    case TrackingResult::CalibratingInProgress: return "calibrating";
    case TrackingResult::CalibratingOutOfRange: return "calibrating, out of range";
    case TrackingResult::RunningOk: return "ok";
    case TrackingResult::RunningOutOfRange: return "out of range";
    default: return "uninitialized";
  }
}

const char* StateName(TrackingState state) {
  switch (state) {
    case TrackingState::Disconnected: return "disconnected";
    case TrackingState::Uninitialized: return "uninitialized";
    case TrackingState::Acquiring: return "acquiring";
    case TrackingState::Tracking: return "tracking";
    case TrackingState::Coasting: return "coasting";
    case TrackingState::Lost: return "lost";
  }
  return "uninitialized";
}

std::string BaseName(uint32_t id) {
  char text[16];
  std::snprintf(text, sizeof text, "LHB-%08X", id);
  return text;
}

json Vec(const std::array<double, 3>& v) { return json::array({v[0], v[1], v[2]}); }

bool IsNullClass(const std::string& cls) {
  if (cls.size() != 4) return false;
  return std::tolower(static_cast<unsigned char>(cls[0])) == 'n' &&
         std::tolower(static_cast<unsigned char>(cls[1])) == 'u' &&
         std::tolower(static_cast<unsigned char>(cls[2])) == 'l' &&
         std::tolower(static_cast<unsigned char>(cls[3])) == 'l';
}
}  // namespace

bool TelemetryServer::Start(int port, std::string host, std::string* error) {
  if (thread_.joinable() || port <= 0) return false;
  listener_ = net::ListenLoopback(port, error);
  if (listener_ == net::kInvalid) return false;
  host_ = std::move(host);
  stop_ = false;
  thread_ = std::thread([this] { Main(); });
  return true;
}

void TelemetryServer::Stop() {
  stop_ = true;
  wake_.notify_all();
  if (thread_.joinable()) thread_.join();
  std::lock_guard lock(mutex_);
  for (auto& c : clients_) net::Close(c.socket);
  clients_.clear();
  clientCount_.store(0, std::memory_order_release);
  pendingState_.reset();
  pendingLogs_.clear();
  net::Close(listener_);
  listener_ = net::kInvalid;
}

void TelemetryServer::Broadcast(const std::string& line) {
  for (auto& c : clients_) {
    if (c.out.size() > kMaxQueued) continue;  // dropped on the next write pass
    c.out += line;
  }
  if (!clients_.empty()) wake_.notify_all();
}

void TelemetryServer::UpdateClientCount() {
  // A pose queued just before the last viewer left would suppress the idle wait forever.
  if (clients_.empty()) pendingState_.reset();
  clientCount_.store(clients_.size(), std::memory_order_release);
}

void TelemetryServer::Log(double time, LogLevel level, const std::string& serial, const std::string& text) {
  if (!thread_.joinable()) return;
  {
    std::lock_guard lock(mutex_);
    if (pendingLogs_.size() >= kBacklog) pendingLogs_.pop_front();
    pendingLogs_.push_back({nextEventSeq_++, time, level, serial, text});
  }
  wake_.notify_one();
}

void TelemetryServer::PublishState(double time, const SessionSnapshot& snapshot, const std::vector<DeviceUpdate>& updates,
                                   const std::vector<Session::Receiver>& receivers, const RoomStatus& room,
                                   const std::vector<DoormanRepeaterStatus>& doormanDongles,
                                   const TelemetryExtra& extra) {
  if (!thread_.joinable() || !HasClients()) return;
  // Hand off raw C++ snapshot to TelemetryServer::Main() so JSON construction/dumping
  // never runs on the pose-submission thread.
  PendingState st;
  st.time = time;
  st.snapshot = snapshot;
  st.updates = updates;
  st.receivers = receivers;
  st.room = room;
  st.doormanDongles = doormanDongles;
  st.extra = extra;
  {
    std::lock_guard lock(mutex_);
    if (clients_.empty()) return;
    st.seq = nextEventSeq_++;
    st.nextClient = nextClient_;
    pendingState_ = std::move(st);
  }
  wake_.notify_one();
}

namespace {
std::string DumpJson(const json& j) {
  return j.dump(-1, ' ', false, json::error_handler_t::replace);
}

json BuildStateBaseJson(double time, const SessionSnapshot& snapshot, const std::vector<DeviceUpdate>& updates,
                        const std::vector<Session::Receiver>& receivers, const RoomStatus& room,
                        const std::vector<DoormanRepeaterStatus>& doormanDongles, const TelemetryExtra& extra,
                        bool includeFaceConfig) {
  json bases = json::array();
  for (const auto& b : snapshot.bases) {
    const auto& p = b.worldFromBase.position;
    const auto& q = b.worldFromBase.orientation;
    bases.push_back({{"serial", b.serial}, {"channel", b.channel}, {"mode", b.mode}, {"lh2", b.lh2}, {"channelObservedAt", b.channelObservedAt}, {"seen", b.seen}, {"placed", b.known},
                     {"origin", b.origin}, {"locked", b.locked}, {"observations", b.observations},
                     {"sigma", b.sigma}, {"learned", b.known && b.learned},
                     {"status", !b.seen && !b.known ? "not seen" : !b.known ? "not placed" : b.learned ? "learned" : "learning"},
                     {"p", json::array({p[0], p[1], p[2]})}, {"q", json::array({q[0], q[1], q[2], q[3]})},
                     {"faults", b.faults}});
  }
  int learned = 0, seenBases = 0;
  for (const auto& b : snapshot.bases) { seenBases += b.seen; learned += b.seen && b.known && b.learned; }
  json devices = json::array();
  for (const auto& d : snapshot.devices) {
    if (d.info.role == DeviceRole::BaseStation) continue;
    const DeviceUpdate* u = nullptr;
    for (const auto& x : updates) if (x.serial == d.info.serial) u = &x;
    const DevicePose& pose = u ? u->pose : d.pose;
    const auto& p = pose.worldFromHead.position;
    const auto& q = pose.worldFromHead.orientation;
    json coverage = json::array();
    int seeing = 0;
    for (const auto& c : pose.coverage) {
      coverage.push_back({{"base", BaseName(c.base)}, {"frames", c.frames}, {"sensors", c.sensors}});
      seeing += c.frames > 0;
    }
    json inFilter = json::array();
    for (uint32_t b : pose.bases) inFilter.push_back(BaseName(b));
    const auto battery = u ? u->batteryPercent : d.info.batteryPercent;
    const bool hidden = IsNullClass(d.info.deviceClass) || extra.hiddenSerials.count(d.info.serial) > 0;
    devices.push_back({{"serial", d.info.serial}, {"role", RoleName(d.info.role)}, {"model", d.info.model},
                       {"hand", d.info.controllerRole}, {"connected", u ? u->connected : d.info.connected},
                       {"enabled", d.info.enabled}, {"hidden", hidden}, {"imuDisabled", d.info.imuDisabled},
                       {"battery", battery ? json(*battery) : json(nullptr)},
                       {"charging", u ? u->charging : d.info.charging}, {"state", StateName(pose.state)},
                       {"valid", pose.valid}, {"p", json::array({p[0], p[1], p[2]})},
                       {"q", json::array({q[0], q[1], q[2], q[3]})}, {"v", Vec(pose.velocity)},
                       {"primary", pose.primaryBase ? BaseName(pose.primaryBase) : ""}, {"bases", inFilter},
                       {"coverage", coverage}, {"basesSeen", seeing}, {"result", ResultName(pose.result)}});
  }
  json rx = json::array();
  for (const auto& r : receivers) {
    json e = {{"serial", r.serial}, {"connected", r.connected}, {"kind", r.kind}, {"linked", r.linked},
              {"kBytesPerSec", r.kBytesPerSec}, {"framesPerSec", r.framesPerSec}};
    if (r.slot >= 0) {   // a Doorman Dongle slot
      e["slot"] = r.slot; e["paired"] = r.paired; e["loss"] = r.lossPercent; e["drops"] = r.dropsPerSec;
      e["rssi"] = {r.rssiDongle, r.rssiDevice};
      if (r.firmware) { e["firmware"] = r.firmware; e["firmwareOld"] = r.firmwareOld; }
      if (r.radio) { e["radio"] = r.radio; e["radioOld"] = r.radioOld; e["radioIncompatible"] = r.radioIncompatible; }
      if (r.update != "none") {
        e["update"] = r.update; e["updateProgress"] = r.updateProgress;
        if (!r.updateError.empty()) e["updateError"] = r.updateError;
      }
      if (r.viaRepeaterPerSec >= 0) {   // a main with repeaters in use
        e["viaRepeater"] = r.viaRepeaterPerSec; e["viaRepeaterShare"] = r.viaRepeaterPercent;
        if (r.lossAlonePercent >= 0) e["lossAlone"] = r.lossAlonePercent;
      }
    }
    rx.push_back(std::move(e));
  }
  json dongles = json::array();   // Doorman Dongles whose firmware has repeaters
  for (const auto& p : doormanDongles) {
    char base[12];
    std::snprintf(base, sizeof base, "%08X", unsigned(p.netBase));
    json e = {{"serial", p.serial}, {"role", p.role == 1 ? "repeater" : "main"}, {"storedRole", p.storedRole}, {"wiredPolling", p.wiredPolling},
              {"netBase", base}, {"board", p.board}, {"auto", p.autoRole}, {"autoMask", p.autoMask},
              {"pairing", p.pairing}};
    if (p.haveRepeaterEnabled) e["repeaterEnabled"] = p.repeaterEnabled;
    if (p.role == 0) {
      json reps = json::array();
      for (const auto& x : p.repeaters)
        reps.push_back({{"id", x.id}, {"answering", x.answering}, {"lastAnswer", x.lastAnswer},
                        {"asksPerSec", x.asksPerSec}, {"answersPerSec", x.answersPerSec}, {"wireless", x.wireless},
                        {"serial", x.serial}, {"hardwareId", x.hardwareId}, {"board", x.board}, {"firmware", x.firmware}, {"state", x.state},
                        {"hearsMainRssi", x.hearsMainRssi}, {"heardRssi", x.heardRssi}});
      e["repeaterMask"] = p.mask; e["repeaters"] = reps; e["relaying"] = p.relaying; e["uselessFor"] = p.uselessFor;
    } else {
      std::snprintf(base, sizeof base, "%08X", unsigned(p.mainBase));
      json heard = json::array();
      for (size_t i = 0; i < p.heardPerSec.size(); ++i)
        if (p.heardPerSec[i] > 0) heard.push_back({{"slot", i}, {"perSec", p.heardPerSec[i]}, {"rssi", p.heardRssi[i]}});
      e["repeaterId"] = p.id; e["mainBase"] = base; e["main"] = p.mainSerial; e["following"] = p.following;
      e["mainRssi"] = p.mainRssi; e["heard"] = heard; e["state"] = p.state;
    }
    if (p.haveChannelStats) {
      e["channelMask"] = p.channelMask;
      e["homeMask"] = p.homeMask;
      e["hopAutoDropNow"] = p.hopAutoDropNow;
      e["hopAutoDropTotal"] = p.hopAutoDropTotal;
      e["hopLoss"] = p.hopLoss;
      e["hopAutoDropCount"] = p.hopAutoDropCount;
      e["hopAutoDropSec"] = p.hopAutoDropSec;
    }
    dongles.push_back(std::move(e));
  }
  json hmdJson = nullptr;
  if (extra.hmd.has_value()) {
    const auto& h = *extra.hmd;
    hmdJson = {
        {"connected", h.connected},
        {"serial", h.serial},
        {"model", h.model},
        {"manufacturer", h.manufacturer},
        {"trackingSystem", h.trackingSystem},
        {"nativeLighthouse", h.nativeLighthouse},
        {"battery", h.battery ? json(*h.battery) : json(nullptr)},
        {"charging", h.charging},
        {"activity", h.activity},
        {"standby", h.standby},
        {"ipdMm", h.ipdMm ? json(*h.ipdMm) : json(nullptr)},
        {"refreshHz", h.refreshHz ? json(*h.refreshHz) : json(nullptr)},
        {"renderWidth", h.renderWidth ? json(*h.renderWidth) : json(nullptr)},
        {"renderHeight", h.renderHeight ? json(*h.renderHeight) : json(nullptr)},
        {"wireless", h.wireless ? json(*h.wireless) : json(nullptr)},
        {"displayLatencyMs", h.displayLatencyMs ? json(*h.displayLatencyMs) : json(nullptr)},
        {"registeredDeviceType", h.registeredDeviceType},
        {"driverVersion", h.driverVersion},
        {"resourceRoot", h.resourceRoot},
        {"valid", h.valid},
        {"result", h.result},
        {"p", json::array({h.p[0], h.p[1], h.p[2]})},
        {"q", json::array({h.q[0], h.q[1], h.q[2], h.q[3]})},
        {"v", json::array({h.v[0], h.v[1], h.v[2]})},
    };
  }
  json extDevices = json::array();
  for (const auto& ed : extra.externalDevices) {
    extDevices.push_back({
        {"id", ed.id},
        {"serial", ed.serial},
        {"role", ed.role},
        {"hand", ed.hand},
        {"model", ed.model},
        {"manufacturer", ed.manufacturer},
        {"trackingSystem", ed.trackingSystem},
        {"connected", ed.connected},
        {"battery", ed.battery ? json(*ed.battery) : json(nullptr)},
        {"charging", ed.charging},
        {"valid", ed.valid},
        {"p", json::array({ed.p[0], ed.p[1], ed.p[2]})},
        {"q", json::array({ed.q[0], ed.q[1], ed.q[2], ed.q[3]})},
    });
  }
  SpaceCalibTelemetry calibState = extra.spaceCalib;
  if (calibState.roomId.empty() && !snapshot.roomId.empty()) calibState.roomId = snapshot.roomId;
  const json spaceCalibJson = SpaceCalibrator::TelemetryToJson(calibState);
  const json faceTrackingJson = extra.faceTracking
      ? lh::face::TelemetryToJson(*extra.faceTracking, includeFaceConfig)
      : json(nullptr);

  return json{{"type", "state"}, {"t", time},
              {"room", {{"id", snapshot.roomId}, {"settled", room.settled}, {"epoch", room.epoch}, {"settleSigma", room.settleSigma},
                        {"resets", room.resets}, {"learned", learned}, {"seen", seenBases}}},
              {"bases", bases}, {"devices", devices}, {"receivers", rx}, {"dongles", dongles},
              {"hmd", hmdJson}, {"externalDevices", extDevices}, {"spaceCalib", spaceCalibJson},
              {"faceTracking", faceTrackingJson}};
}

std::string AppendSettingsField(const std::string& baseDump, const std::string& settingsJson, uint64_t settingsRev) {
  if (baseDump.size() < 2 || baseDump.back() != '}') return baseDump + "\n";
  return baseDump.substr(0, baseDump.size() - 1) + ",\"settingsRev\":" + std::to_string(settingsRev) +
         ",\"settings\":" + settingsJson + "}\n";
}

std::string AppendDeltaRevOnly(const std::string& baseDump, uint64_t settingsRev) {
  if (baseDump.size() < 2 || baseDump.back() != '}') return baseDump + "\n";
  return baseDump.substr(0, baseDump.size() - 1) + ",\"settingsRev\":" + std::to_string(settingsRev) + "}\n";
}
}  // namespace

void TelemetryServer::SetSettings(std::string text) {
  // Fast path: avoid re-parsing + re-dumping when caller passes a valid JSON object string unchanged.
  if (text.size() < 2 || text.front() != '{' || text.back() != '}') {
    const json j = json::parse(text, nullptr, false);
    if (!j.is_object()) return;
    text = DumpJson(j);
  }
  std::lock_guard lock(mutex_);
  if (text == settings_) return;
  settings_ = std::move(text);
  ++settingsRev_;
}

std::vector<TelemetryServer::Command> TelemetryServer::TakeCommands() {
  // Keep idle pose submissions independent of the socket and JSON work under
  // mutex_. Both changes to the hint are serialized with the queue itself.
  if (!commandsPending_.load(std::memory_order_acquire)) return {};
  std::lock_guard lock(mutex_);
  std::vector<Command> out;
  out.swap(commands_);
  commandsPending_.store(false, std::memory_order_release);
  return out;
}

void TelemetryServer::Reply(uint64_t client, const std::string& text) {
  std::lock_guard lock(mutex_);
  for (auto& c : clients_)
    if (c.id == client && c.out.size() <= kMaxQueued) {
      c.out += text + "\n";
      wake_.notify_all();
    }
}

void TelemetryServer::Main() {
  while (!stop_) {
    std::optional<PendingState> toSerialize;
    std::deque<PendingLog> logsBatch;
    std::string settingsCopy;
    uint64_t settingsRevCopy = 0;
    {
      std::unique_lock lock(mutex_);
      // Drain logs queued BEFORE any new client accepts so backlog contains pre-connect logs.
      if (!pendingLogs_.empty() && !pendingState_.has_value()) {
        logsBatch.swap(pendingLogs_);
      }
    }

    auto formatLog = [](const PendingLog& lg) {
      return json{{"type", "log"}, {"t", lg.time}, {"level", LogLevelName(lg.level)},
                  {"serial", lg.serial}, {"text", lg.text}}
                 .dump(-1, ' ', false, json::error_handler_t::replace) + "\n";
    };

    if (!logsBatch.empty()) {
      std::vector<std::string> lines;
      lines.reserve(logsBatch.size());
      for (const auto& lg : logsBatch) lines.push_back(formatLog(lg));
      logsBatch.clear();
      std::lock_guard lock(mutex_);
      for (const auto& line : lines) {
        backlog_.push_back(line);
        while (backlog_.size() > kBacklog) backlog_.pop_front();
        Broadcast(line);
      }
    }

    {
      std::unique_lock lock(mutex_);
      for (unsigned accepts = 0; accepts < 16; ++accepts) {
        const net::Socket s = net::Accept(listener_);
        if (s == net::kInvalid) break;
        if (clients_.size() >= 16) { net::Close(s); continue; }
        Client c;
        c.socket = s;
        c.out = json{{"type", "hello"}, {"protocol", telemetry::kProtocolVersion}, {"name", "xjbhouse"}, {"version", lh::kVersion}, {"host", host_},
                     {"pid", int(LH_GETPID())}, {"deltaSupported", true}}.dump() + "\n";
        for (const auto& line : backlog_) c.out += line;
        c.id = nextClient_++;
        clients_.push_back(std::move(c));
      }
      for (auto it = clients_.begin(); it != clients_.end();) {
        bool drop = it->out.size() > kMaxQueued;
        // Read first so a newly connected client's `{"type":"caps","delta":true}` takes effect promptly.
        char chunk[4096];
        for (int reads = 0; !drop && reads < 16; ++reads) {
          const long n = net::RecvSome(it->socket, chunk, sizeof chunk);
          if (n < 0) drop = true;
          if (n <= 0) break;
          it->in.append(chunk, size_t(n));
        }
        size_t start = 0;
        for (size_t nl; !drop && (nl = it->in.find('\n', start)) != std::string::npos; start = nl + 1) {
          if (nl - start > kMaxCommand || commands_.size() >= kMaxPending) { drop = true; break; }
          std::string line = it->in.substr(start, nl - start);
          if (line.find("\"caps\"") != std::string::npos) {
            const json cj = json::parse(line, nullptr, false);
            if (cj.is_object() && cj.value("type", "") == "caps") {
              it->delta = cj.value("delta", false);
              continue;
            }
          }
          commands_.push_back({it->id, std::move(line)});
          commandsPending_.store(true, std::memory_order_release);
        }
        it->in.erase(0, start);
        if (it->in.size() > kMaxCommand) drop = true;
        if (drop) { net::Close(it->socket); it = clients_.erase(it); }
        else ++it;
      }
      UpdateClientCount();
      if (!pendingLogs_.empty()) {
        logsBatch.swap(pendingLogs_);
      }
      if (pendingState_.has_value()) {
        toSerialize = std::move(pendingState_);
        pendingState_.reset();
        settingsCopy = settings_;
        settingsRevCopy = settingsRev_;
      }
    }

    // Format logs in strict sequence order relative to `toSerialize` so PublishState + Log never reorder.
    std::vector<std::string> logsBeforeState;
    std::vector<std::string> logsAfterState;
    for (const auto& lg : logsBatch) {
      if (toSerialize.has_value() && lg.seq > toSerialize->seq) {
        logsAfterState.push_back(formatLog(lg));
      } else {
        logsBeforeState.push_back(formatLog(lg));
      }
    }

    if (toSerialize.has_value() || !logsBeforeState.empty() || !logsAfterState.empty()) {
      std::string slimBase;
      std::string fullFaceBase;
      json baseJson;
      json faceConfigObj;
      bool hasFace = false;
      uint64_t curFaceRev = faceConfigRev_;
      if (toSerialize.has_value()) {
        hasFace = toSerialize->extra.faceTracking.has_value();
        if (hasFace) {
          faceConfigObj = lh::face::ConfigToJson(toSerialize->extra.faceTracking->config);
          const std::string cfgDump = DumpJson(faceConfigObj);
          if (cfgDump != lastFaceConfigDump_) {
            lastFaceConfigDump_ = cfgDump;
            ++faceConfigRev_;
          }
        }
        curFaceRev = faceConfigRev_;
        baseJson = BuildStateBaseJson(toSerialize->time, toSerialize->snapshot, toSerialize->updates,
                                      toSerialize->receivers, toSerialize->room, toSerialize->doormanDongles,
                                      toSerialize->extra, /*includeFaceConfig=*/false);
        if (hasFace && baseJson["faceTracking"].is_object()) {
          baseJson["faceTracking"]["configRev"] = curFaceRev;
        }
        slimBase = DumpJson(baseJson);
      }

      auto getFullFaceBase = [&]() -> const std::string& {
        if (fullFaceBase.empty()) {
          if (hasFace && baseJson["faceTracking"].is_object()) {
            baseJson["faceTracking"]["config"] = faceConfigObj;
          }
          fullFaceBase = DumpJson(baseJson);
        }
        return fullFaceBase;
      };

      std::string lineSlimNoSettings;
      std::string lineSlimWithSettings;
      std::string lineFullNoSettings;
      std::string lineFullWithSettings;

      std::lock_guard lock(mutex_);
      for (const auto& line : logsBeforeState) {
        backlog_.push_back(line);
        while (backlog_.size() > kBacklog) backlog_.pop_front();
        Broadcast(line);
      }
      if (toSerialize.has_value()) {
        for (auto& c : clients_) {
          if (c.id >= toSerialize->nextClient || c.out.size() > kMaxQueued) continue;
          const bool needSettings = !c.delta || c.sentSettingsRev != settingsRevCopy;
          const bool needFaceCfg = hasFace && (!c.delta || c.sentFaceConfigRev != curFaceRev);
          const std::string* chosen = nullptr;
          if (!needFaceCfg && !needSettings) {
            if (lineSlimNoSettings.empty()) lineSlimNoSettings = AppendDeltaRevOnly(slimBase, settingsRevCopy);
            chosen = &lineSlimNoSettings;
          } else if (!needFaceCfg && needSettings) {
            if (lineSlimWithSettings.empty()) lineSlimWithSettings = AppendSettingsField(slimBase, settingsCopy, settingsRevCopy);
            chosen = &lineSlimWithSettings;
          } else if (needFaceCfg && !needSettings) {
            if (lineFullNoSettings.empty()) lineFullNoSettings = AppendDeltaRevOnly(getFullFaceBase(), settingsRevCopy);
            chosen = &lineFullNoSettings;
          } else {
            if (lineFullWithSettings.empty()) lineFullWithSettings = AppendSettingsField(getFullFaceBase(), settingsCopy, settingsRevCopy);
            chosen = &lineFullWithSettings;
          }
          c.out += *chosen;
          if (needSettings) c.sentSettingsRev = settingsRevCopy;
          if (needFaceCfg) c.sentFaceConfigRev = curFaceRev;
        }
      }
      for (const auto& line : logsAfterState) {
        backlog_.push_back(line);
        while (backlog_.size() > kBacklog) backlog_.pop_front();
        Broadcast(line);
      }
    }

    {
      std::unique_lock lock(mutex_);
      for (auto it = clients_.begin(); it != clients_.end();) {
        bool drop = it->out.size() > kMaxQueued;
        while (!drop && !it->out.empty()) {
          const long n = net::SendSome(it->socket, it->out.data(), it->out.size());
          if (n < 0) drop = true;
          else if (n == 0) break;
          else it->out.erase(0, size_t(n));
        }
        if (drop) { net::Close(it->socket); it = clients_.erase(it); }
        else ++it;
      }
      UpdateClientCount();
      if (!pendingState_.has_value() && pendingLogs_.empty() && !stop_) {
        wake_.wait_for(lock, std::chrono::milliseconds(20));
      }
    }
  }
}

}  // namespace lh::openvr
