#include "bridge_commands.hpp"
#include "bridge_runtime.hpp"
#include "ota_batch.hpp"
#include "common/doorman_channel_settings.hpp"
#include "common/dongle_firmware.hpp"
#include "common/radio_image.hpp"
#include "common/slimevr_flash.hpp"
#include "dongle.hpp"
#include "radio.hpp"

#include <array>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <future>
#include <map>
#include <set>

namespace xjb::bridge {
// ---- Dongle Manager Singleton ----
std::mutex g_dongleMutex;
std::mutex g_scanMutex;  // Always acquired outside g_dongleMutex; never acquired inside BackgroundJob thread.
std::unique_ptr<openhouse::dongle::DongleManager> g_dongleManager;

openhouse::dongle::DongleManager& EnsureDongleManager() {
  if (!g_dongleManager) {
    g_dongleManager = std::make_unique<openhouse::dongle::DongleManager>(openhouse::dongle::ControlLockOwner::Bridge);
  }
  return *g_dongleManager;
}

bool PauseAllUsbForJob(int timeoutMs) {
  {
    std::lock_guard lock(g_dongleMutex);
    if (g_dongleManager) {
      g_dongleManager->SetPaused(true);
      g_dongleManager->Poll(openhouse::dongle::Now());
    }
  }
  const bool dropped = openhouse::dongle::DongleManager::WaitUntilDropped(timeoutMs);
  openhouse::installer::ReleaseAllDeviceHandles();
  return dropped;
}

static std::atomic<bool> bridgeClosing{false};

void RequestStopAllDongles() {
  bridgeClosing.store(true);
  std::lock_guard lock(g_dongleMutex);
  if (g_dongleManager) {
    g_dongleManager->RequestStopAll();
  }
}

std::shared_ptr<openhouse::dongle::Dongle> FindDongleBySerial(const std::string& serial) {
  auto& mgr = EnsureDongleManager();
  mgr.Poll(openhouse::dongle::Now());
  const auto& dongles = mgr.Dongles();
  if (serial.empty()) return dongles.size() == 1 ? dongles.front() : nullptr;
  const auto exact = std::find_if(dongles.begin(), dongles.end(), [&](const auto& d) { return d->Serial() == serial; });
  if (exact != dongles.end()) return *exact;
  std::shared_ptr<openhouse::dongle::Dongle> match;
  for (const auto& d : dongles) {
    if (!lh::slimevr_flash::SerialMatches(d->Serial(), serial)) continue;
    if (match) return nullptr;
    match = d;
  }
  return match;
}

std::shared_ptr<openhouse::dongle::Dongle> FindDongleAfterResume(const std::string& serial, int timeoutMs = 1500) {
  {
    std::lock_guard lock(g_dongleMutex);
    auto& mgr = EnsureDongleManager();
    if (mgr.Paused()) {
      openhouse::installer::ReleaseAllDeviceHandles();
      mgr.SetPaused(false);
    }
    if (auto d = FindDongleBySerial(serial)) return d;
  }
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  while (std::chrono::steady_clock::now() < deadline) {
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
    std::lock_guard lock(g_dongleMutex);
    if (auto d = FindDongleBySerial(serial)) return d;
  }
  return nullptr;
}

// ---- Background Async Job Runner (Firmware Flashing / Device Conversion) ----
BackgroundJob g_job;

void ShutdownDongles() {
  // Always close all installer HidPool handles BEFORE DongleManager::~DongleManager() calls hid_exit().
  openhouse::installer::ReleaseAllDeviceHandles();
  std::lock_guard lock(g_dongleMutex);
  g_dongleManager.reset();
}

namespace {
struct PackagedBoardMeta {
  uint16_t firmware = 0;
  unsigned ext = 0;
};

struct PackagedRadioMeta {
  uint32_t newer = 0;
  uint32_t tracker10 = 0;
};

PackagedBoardMeta GetPackagedBoardMeta(const lh::doorman_boards::Board* b) {
  if (!b || !b->name) return {};
  static std::mutex mu;
  static std::map<std::string, PackagedBoardMeta> cache;
  std::lock_guard lock(mu);
  const std::string key(b->name);
  if (const auto it = cache.find(key); it != cache.end()) return it->second;
  const fs::path fwDir = DongleFwFolder();
  PackagedBoardMeta meta;
  meta.firmware = lh::dongle_firmware::Version(fwDir, *b);
  meta.ext = lh::dongle_firmware::ExtensionVersion(fwDir, *b);
  cache.emplace(key, meta);
  return meta;
}

PackagedRadioMeta GetPackagedRadioMeta() {
  static std::mutex mu;
  static bool loaded = false;
  static PackagedRadioMeta cached{};
  std::lock_guard lock(mu);
  if (!loaded) {
    cached.newer = openhouse::installer::OurRadioVersion(openhouse::installer::RadioFamily::Newer);
    cached.tracker10 = openhouse::installer::OurRadioVersion(openhouse::installer::RadioFamily::Tracker10);
    loaded = true;
  }
  return cached;
}

json SerializeDongleState(const openhouse::dongle::DongleState& s) {
  const auto* boardInfo = lh::doorman_boards::Find(s.board, s.softdeviceVariant);
  const auto* exactBoard = lh::doorman_boards::FindExact(s.board, s.softdeviceVariant);
  const auto boardMeta = exactBoard ? GetPackagedBoardMeta(exactBoard) : PackagedBoardMeta{};
  const auto radioMeta = GetPackagedRadioMeta();
  const bool isIndexRadio = s.IndexRadio();
  const std::string updateBlocked = isIndexRadio
      ? std::string("不支持 Valve Index 头显内置无线电刷机")
      : std::string{};
  const bool dongleUpdateAvailable = !isIndexRadio && s.firmware > 0 && boardMeta.firmware > 0 &&
      (static_cast<uint16_t>(s.firmware) < boardMeta.firmware ||
       (static_cast<uint16_t>(s.firmware) == boardMeta.firmware && s.xjbFlashProbed && s.xjbExtension < boardMeta.ext));

  json slots = json::array();
  for (int i = 0; i < s.slotCount && i < openhouse::dongle::kSlots; ++i) {
    const auto& sl = s.slots[size_t(i)];
    const uint32_t effectiveRadio = sl.radio ? sl.radio : sl.storedRadio;
    uint32_t radioPackaged = 0;
    bool radioUpdate = false;
    bool radioIncompatible = false;
    if (sl.used && effectiveRadio != 0 && openhouse::installer::IsDoormanRadio(effectiveRadio)) {
      const auto fam = lh::radio::FamilyOf(effectiveRadio);
      if (fam == lh::radio::Family::Newer) {
        radioPackaged = radioMeta.newer;
      } else if (fam == lh::radio::Family::Tracker10) {
        radioPackaged = radioMeta.tracker10;
      }
      radioUpdate = radioPackaged != 0 && effectiveRadio < radioPackaged;
      radioIncompatible = lh::radio::Incompatible(effectiveRadio);
    }
    slots.push_back({
      {"slot", i},
      {"used", sl.used},
      {"active", sl.active},
      {"pairId", sl.pairId},
      {"serial", sl.id.serial},
      {"model", sl.id.model},
      {"source", sl.id.source},
      {"nickname", sl.nickname},
      {"rssiDongle", sl.rssiDongle},
      {"rssiDevice", sl.rssiDevice},
      {"pollsPerSec", sl.pollsPerSec},
      {"lossPercent", sl.lossPercent},
      {"framesPerSec", sl.framesPerSec},
      {"kBytesPerSec", sl.kBytesPerSec},
      {"dropsPerSec", sl.dropsPerSec},
      {"resendsPerSec", sl.resendsPerSec},
      {"imuHz", sl.imuHz},
      {"lightPerSec", sl.lightPerSec},
      {"relayPerSec", s.relayAcceptedPerSec[size_t(i)]},
      {"relayRssi", s.relaySatRssi[size_t(i)]},
      {"radio", sl.radio},
      {"storedRadio", sl.storedRadio},
      {"radioPackaged", radioPackaged},
      {"radioUpdate", radioUpdate},
      {"radioIncompatible", radioIncompatible},
      {"battery", (sl.active && sl.battery >= 0 && sl.battery <= 100) ? json(sl.battery) : json(nullptr)},
      {"charging", sl.active && sl.charging}
    });
  }

  json hopChannels = json::array();
  for (int h = 0; h < openhouse::dongle::kHops; ++h) {
    const auto rf = lh::doorman_channels::EvaluateHopRf(h, s.scan, s.scanAvg, s.scanBusyPct);
    hopChannels.push_back({
      {"index", h},
      {"freqMHz", lh::doorman_channels::HopFreqMHz(h)},
      {"rfChannel", s.hopChannel[size_t(h)]},
      {"wifiHint", lh::doorman_channels::WiFiChannelHint(h)},
      {"loss", s.hopLoss[size_t(h)]},
      {"lossAvg", s.hopLossAvg[size_t(h)]},
      {"lossPeak", s.hopLossPeak[size_t(h)]},
      {"lossSamples", s.hopLossCount[size_t(h)]},
      {"autoDropCount", s.hopAutoDropCount[size_t(h)]},
      {"autoDropSec", s.hopAutoDropSec[size_t(h)]},
      {"rfValid", rf.valid},
      {"rfPeakDbm", rf.peakDbm},
      {"rfAvgDbm", rf.avgDbm},
      {"rfBusyPct", rf.busyPct},
      {"rfGrade", rf.grade},
      {"rfGradeWord", lh::doorman_channels::CongestionWord(rf.grade)}
    });
  }

  json relaySats = json::array();
  for (int i = 0; i < openhouse::dongle::kMaxRepeaters; ++i) {
    const auto& rs = s.relaySats[size_t(i)];
    const auto& ar = s.autoReps[size_t(i)];
    uint16_t repPackaged = 0;
    if (ar.board >= 0) {
      if (const auto* repBoard = lh::doorman_boards::Find(ar.board, false)) {
        if (!repBoard->indexRadio) {
          repPackaged = GetPackagedBoardMeta(repBoard).firmware;
        }
      }
    }
    if (repPackaged == 0 && s.firmware > 0) {
      repPackaged = static_cast<uint16_t>(s.firmware);
    }
    const bool repUpdateAvailable =
        !ar.serial.empty() && s.firmware >= 0x0035 && ar.firmware >= 0x0035 && repPackaged > ar.firmware;
    relaySats.push_back({
      {"id", i},
      {"enabled", ((s.satMask >> i) & 1) != 0},
      {"wireless", ((s.autoMask >> i) & 1) != 0},
      {"asksPerSec", rs.asksPerSec},
      {"srepsPerSec", rs.srepsPerSec},
      {"acceptedPerSec", rs.acceptedPerSec},
      {"msSinceSrep", rs.msSinceSrep},
      {"autoSerial", ar.serial},
      {"autoHardwareId", ar.hardwareId},
      {"autoFirmware", ar.firmware},
      {"autoBoard", ar.board},
      {"autoBoardName", openhouse::dongle::BoardName(ar.board)},
      {"autoState", ar.state},
      {"hearsMainRssi", ar.hearsMainRssi},
      {"heardRssi", ar.heardRssi},
      {"packagedFirmware", repPackaged},
      {"updateAvailable", repUpdateAvailable}
    });
  }

  char netBaseHex[16]{};
  std::snprintf(netBaseHex, sizeof netBaseHex, "%08X", unsigned(s.netBase));
  char mainBaseHex[16]{};
  std::snprintf(mainBaseHex, sizeof mainBaseHex, "%08X", unsigned(s.mainBase));

  json scanFrames = json::array();
  for (const auto& [seq, bins] : s.scanFrames) {
    scanFrames.push_back({{"seq", seq}, {"bins", bins}});
  }

  return json{
    {"serial", s.serial},
    {"open", s.open},
    {"error", s.error},
    {"firmware", s.firmware},
    {"boardId", s.board},
    {"boardName", boardInfo ? boardInfo->display : "Doorman nRF52840"},
    {"bootloader", boardInfo ? boardInfo->bootloader : "uf2"},
    {"bank", s.bank},
    {"slotCount", s.slotCount},
    {"uptimeMs", s.uptimeMs},
    {"joined", s.joined},
    {"paired", s.paired},
    {"pairing", s.pairing},
    {"pairTarget", s.pairTarget},
    {"pairUntil", s.pairUntil},
    {"kBytesPerSec", s.kBytesPerSec},
    {"currentChannel", s.currentChannel},
    {"joinsHeard", s.joinsHeard},
    {"hopLossSamples", s.hopLossSamples},
    {"channelMask", s.channelMask},
    {"homeMask", s.homeMask},
    {"haveHome", s.haveHome},
    {"savedHomeMask", s.savedHomeMask},
    {"haveSavedHome", s.haveSavedHome},
    {"haveHopTuning", s.haveHopTuning},
    {"hopTuningSaved", s.hopTuningSaved},
    {"hopAutoDropNow", s.hopAutoDropNow},
    {"hopAutoDropTotal", s.hopAutoDropTotalEvents},
    {"hopTuning", {
      {"badPct", s.hopTuning.badPct},
      {"minOn", s.hopTuning.minOn},
      {"everywherePct", s.hopTuning.everywherePct},
      {"lowerQuartile", s.hopTuning.lowerQuartile},
      {"lockManual", s.hopTuning.lockManual}
    }},
    {"savedHopTuning", {
      {"badPct", s.savedHopTuning.badPct},
      {"minOn", s.savedHopTuning.minOn},
      {"everywherePct", s.savedHopTuning.everywherePct},
      {"lowerQuartile", s.savedHopTuning.lowerQuartile},
      {"lockManual", s.savedHopTuning.lockManual}
    }},
    {"hopChannels", hopChannels},
    {"diag", {
      {"active", s.diag.active},
      {"hasReport", s.diag.hasReport},
      {"mode", int(s.diag.mode)},
      {"elapsedSec", s.diag.elapsedSec},
      {"lossTicks", s.diag.lossTicks},
      {"rfPasses", s.diag.rfPasses}
    }},
    {"scanFirst", s.scanFirst},
    {"scanPasses", s.scanPasses},
    {"scanPeakHold", s.scanPeakHold},
    {"scanAgeSec", s.scanTime > 0 ? std::max(0.0, openhouse::dongle::Now() - s.scanTime) : -1.0},
    {"scanProgress", s.scanProgress},
    {"scanTotal", s.scanTotal},
    {"scanSeq", s.scanSeq},
    {"scan", s.scan},
    {"scanLive", s.scanLive},
    {"scanFrames", scanFrames},
    {"scanAvg", s.scanAvg},
    {"scanBusyPct", s.scanBusyPct},
    {"haveTiming", s.haveTiming},
    {"timingMode", s.modeTarget >= 0 ? s.modeTarget : (s.modeRequested >= 0 ? s.modeRequested : s.modeNow)},
    {"timingModeNow", s.modeNow},
    {"cycleUs", s.cycleUs},
    {"slotUs", s.slotUs},
    {"extras", s.extras},
    {"haveRole", s.haveRole},
    {"role", (s.roleRunning == 1 || s.role == 1) ? "repeater" : "main"},
    {"storedRole", s.autoRepeater ? 0 : s.role},
    {"satId", s.satId},
    {"netBase", netBaseHex},
    {"mainBase", mainBaseHex},
    {"relaying", s.relaying},
    {"satMask", s.satMask},
    {"autoMask", s.autoMask},
    {"satSynced", s.satSynced},
    {"satState", s.satState},
    {"satMainRssi", s.satMainRssi},
    {"relaySats", relaySats},
    {"slots", slots},
    {"repeaterEnabled", s.repeaterEnabled},
    {"autoRepeater", s.autoRepeater},
    {"xjbFlashSupported", s.xjbFlashSupported},
    {"wiredPolling", s.wiredArmed && s.wiredRounds > 0},
    {"update", {
      {"packaged", boardMeta.firmware},
      {"packagedExt", boardMeta.ext},
      {"ext", s.xjbExtension},
      {"available", dongleUpdateAvailable},
      {"blocked", updateBlocked}
    }}
  };
}

template <typename Fn>
char* RunDongleAction(const std::string& serial, Fn&& queueFn, int timeoutSec = 15) {
  const auto dongle = FindDongleAfterResume(serial, 1500);
  if (!dongle) return Err("未检测到目标 Doorman 接收器");

  auto prom = std::make_shared<std::promise<std::pair<bool, std::string>>>();
  auto fut = prom->get_future();
  queueFn(dongle, [prom](bool ok, const std::string& msg) {
    try {
      prom->set_value({ok, msg});
    } catch (...) {}
  });

  if (fut.wait_for(std::chrono::seconds(timeoutSec)) != std::future_status::ready) {
    dongle->RequestStop();
    fut.wait();
    return Err("接收器指令超时，已等待后台停止；请刷新设备状态");
  }
  const auto [ok, msg] = fut.get();
  return ok ? Ok(json{{"message", msg}}) : Err(msg.empty() ? "接收器拒绝了该指令" : msg);
}

struct SlotRadioJob {
  std::shared_ptr<openhouse::dongle::Dongle> dongle;
  int slot;
  std::string pair;
  std::string label;
  uint32_t current;
  openhouse::installer::RadioImage image;
};

SlotRadioJob PrepareSlotRadio(const OtaTarget& target) {
  auto dongle = FindDongleAfterResume(target.receiver);
  if (!dongle) throw std::runtime_error("未找到接收器 " + target.receiver);
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(1500);
  auto snap = dongle->Snapshot();
  while (dongle->Alive() && std::chrono::steady_clock::now() < deadline) {
    const auto& s = snap.slots.at(size_t(target.slot));
    if (snap.open && snap.firmware && target.slot < snap.slotCount && s.used && s.active &&
        (s.radio || s.storedRadio) && (target.deviceSerial.empty() || !s.id.serial.empty())) break;
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
    snap = dongle->Snapshot();
  }
  const auto& s = snap.slots.at(size_t(target.slot));
  const std::string location = target.receiver + " · S" + std::to_string(target.slot);
  if (snap.serial != target.receiver || target.slot >= snap.slotCount || !s.used || s.pairId.empty() ||
      (!target.pairId.empty() && s.pairId != target.pairId) ||
      (!target.deviceSerial.empty() && s.id.serial != target.deviceSerial))
    throw std::runtime_error(location + " 绑定已变化，请刷新设备列表");
  if (!snap.open || !s.active || snap.pairing) throw std::runtime_error(location + " 未在线或接收器仍在配对");
  const uint32_t current = s.radio ? s.radio : s.storedRadio;
  const auto family = lh::radio::FamilyOf(current);
  if (family == lh::radio::Family::Unsupported) throw std::runtime_error(location + " 未识别到受支持的 Doorman 无线电固件");
  const auto imagePath = openhouse::installer::OurRadioImage(family == lh::radio::Family::Newer
      ? openhouse::installer::RadioFamily::Newer : openhouse::installer::RadioFamily::Tracker10);
  openhouse::installer::RadioImage image;
  std::string error;
  if (imagePath.empty() || !openhouse::installer::LoadRadioImage(imagePath, &image, &error))
    throw std::runtime_error(location + " 无法加载配套固件 " + error);
  return {dongle, target.slot, s.pairId,
          location + " · " + (!s.nickname.empty() ? s.nickname : !s.id.serial.empty() ? s.id.serial : s.pairId),
          current, std::move(image)};
}

struct OtaCounts { size_t staged = 0, skipped = 0; };

bool RunSlotRadio(BackgroundJob& job, SlotRadioJob& plan, bool upgradeOnly, OtaCounts& counts) {
  const auto version = plan.image.version;
  job.Log(plan.label + " · " + FormatHex32(plan.current) + " → " + FormatHex32(version));
  job.Status(0, "正在核对 TK");
  auto done = std::make_shared<std::promise<std::pair<bool, std::string>>>();
  auto future = done->get_future();
  int lastMilestone = 0;
  plan.dongle->UpdateRadio(plan.slot, plan.pair, std::move(plan.image.data), version,
      [&](float p) {
        job.Status(p * 0.95f, "正在写入无线电固件");
        const int milestone = static_cast<int>(p * 100) / 25 * 25;
        if (milestone > lastMilestone) { lastMilestone = milestone; job.Log(plan.label + " · " + std::to_string(milestone) + "%"); }
      }, [done](bool ok, const std::string& msg) { done->set_value({ok, msg}); }, job.FlashPermit(), upgradeOnly);
  const auto [ok, result] = job.WaitForWirelessFlash(future, [&] { plan.dongle->RequestStop(); });
  if (!ok) { job.Fail(result.empty() ? "无线写入失败" : result); return false; }
  std::string detail;
  if (result == "turnOn") { ++counts.staged; detail = "已暂存，请重新打开设备电源完成安装"; }
  else if (result == "current") { ++counts.skipped; detail = "版本已是最新或更高，已跳过"; }
  else detail = "已重启，已确认固件版本 " + FormatHex32(version);
  job.Log(plan.label + " · " + detail);
  job.Status(1, detail);
  return true;
}

std::vector<uint8_t> RepeaterImage(int board, bool sd, int bank) {
  std::vector<uint8_t> image;
  if (const auto* b = lh::doorman_boards::FindExact(board, sd))
    lh::dongle_firmware::Read(DongleFwFolder(), *b, lh::doorman_boards::BankEntry(bank), &image);
  return image;
}

bool RunBatchRepeater(BackgroundJob& job, const OtaTarget& target, OtaCounts& counts) {
  const auto wired = lh::doorman_channels::LoadPolicyFromSettings().wiredPair;
  for (const auto& member : wired)
    if (!member.empty() && (lh::slimevr_flash::SerialMatches(member, target.receiver) ||
                            lh::slimevr_flash::SerialMatches(member, target.deviceSerial)))
      throw std::runtime_error("有线中继成员应通过 USB 升级");
  auto dongle = FindDongleAfterResume(target.receiver);
  if (!dongle || dongle->Serial() != target.receiver) throw std::runtime_error("无线中继的主接收器已变化");
  const auto* board = lh::doorman_boards::Find(target.board, false);
  const auto version = board ? lh::dongle_firmware::Version(DongleFwFolder(), *board) : 0;
  if (!version) throw std::runtime_error("未找到中继器板型对应的固件包");
  auto done = std::make_shared<std::promise<std::pair<bool, std::string>>>();
  auto future = done->get_future();
  dongle->RepeaterBankUpdate(target.slot, RepeaterImage,
      [&](float p) { job.Status(p * 0.95f, "正在写入无线中继器"); },
      [done](bool ok, const std::string& msg) { done->set_value({ok, msg}); },
      job.FlashPermit(), target.deviceSerial, target.board, version);
  const auto [ok, msg] = job.WaitForWirelessFlash(future, [&] { dongle->RequestStop(); });
  if (!ok) { job.Fail(msg); return false; }
  if (msg == "current") ++counts.skipped;
  return true;
}

uint16_t PolicyMaskForDongle(const lh::DoormanChannelPolicy& policy, const std::string& serial) {
  const auto it = policy.dongles.find(serial);
  if (it != policy.dongles.end()) {
    if (it->second.mode == lh::DoormanChannelPolicy::Mode::Whitelist &&
        lh::doorman_channels::Popcount16(it->second.mask) >= lh::doorman_channels::kMinHomeChannels) {
      return it->second.mask;
    }
    if (it->second.mode == lh::DoormanChannelPolicy::Mode::Blacklist) {
      const uint16_t m = uint16_t(0xFFFFu & ~it->second.mask);
      if (lh::doorman_channels::Popcount16(m) >= lh::doorman_channels::kMinHomeChannels) {
        return m;
      }
    }
  }
  const uint16_t g = uint16_t(0xFFFFu & ~policy.globalBlacklist);
  return lh::doorman_channels::Popcount16(g) >= lh::doorman_channels::kMinHomeChannels ? g : uint16_t(0xFFFF);
}

}  // namespace

char* StartOtaBatch(const json& params) {
  auto reservation = BackgroundJob::ReserveFlash(ResolveSteamVR(params));
  const auto targets = ReadOtaBatch(params.at("targets"), openhouse::dongle::kSlots, openhouse::dongle::kMaxRepeaters);
  if (lh::platform::OfflineRuntimeRunning()) return Err("请先关闭追踪服务");
  for (const auto& t : targets) {
    if (t.kind != OtaKind::Repeater) continue;
    for (const auto& peer : targets) {
      if (&peer == &t) continue;
      if ((peer.kind == OtaKind::Receiver && lh::slimevr_flash::SerialMatches(peer.receiver, t.deviceSerial)) ||
          (peer.kind == OtaKind::Repeater && lh::slimevr_flash::SerialMatches(peer.deviceSerial, t.deviceSerial)))
        return Err("同一接收器通过多个路径列入升级列表");
    }
  }
  if (!g_job.Start([targets](BackgroundJob& job) {
    OtaCounts counts;
    std::vector<SlotRadioJob> trackers;
    std::set<std::string> pairs;
    if (targets.front().kind != OtaKind::Receiver) {
      std::lock_guard lock(g_dongleMutex);
      EnsureDongleManager().SetStreamCapture(true);
    }
    for (const auto& target : targets) {
      if (target.kind != OtaKind::Tracker) break;
      auto plan = PrepareSlotRadio(target);
      if (!pairs.insert(plan.pair).second) throw std::runtime_error("同一 TK 对应多个绑定，已中止升级");
      trackers.push_back(std::move(plan));
    }
    bool usbReady = false;
    ExecuteOtaBatch(targets, [&](const OtaTarget& target, size_t i) {
      const std::string label = target.kind == OtaKind::Tracker ? trackers[i].label :
          target.kind == OtaKind::Repeater ? target.receiver + " → " + target.deviceSerial : target.receiver;
      job.BeginStep(i, targets.size(), label);
      if (bridgeClosing.load()) throw std::runtime_error("程序正在关闭");
      if (lh::platform::OfflineRuntimeRunning()) throw std::runtime_error("追踪服务已启动");
      const size_t oldStaged = counts.staged, oldSkipped = counts.skipped;
      bool ok;
      if (target.kind == OtaKind::Tracker) ok = RunSlotRadio(job, trackers[i], true, counts);
      else if (target.kind == OtaKind::Repeater) ok = RunBatchRepeater(job, target, counts);
      else {
        if (!usbReady) {
          trackers.clear();
          if (!PauseAllUsbForJob()) throw std::runtime_error("USB 句柄未释放");
          usbReady = true;
        }
        bool skipped = false;
        ok = FlashBatchUsbReceiver(job, target.receiver, target.board, skipped);
        if (skipped) ++counts.skipped;
      }
      if (!ok) throw std::runtime_error(job.Snapshot().value("error", std::string("升级失败")));
      job.OtaStepDone(counts.skipped > oldSkipped ? "current" : counts.staged > oldStaged ? "staged" : "verified");
      job.Log(label + (counts.skipped > oldSkipped ? " · 已跳过，无需升级" :
                        counts.staged > oldStaged ? " · 已暂存，待开机" : " · 已验证版本"));
    });
    const auto summary = "已确认升级 " + std::to_string(targets.size() - counts.staged - counts.skipped) +
        " 台，待开机 " + std::to_string(counts.staged) + " 台，已跳过 " + std::to_string(counts.skipped) + " 台";
    job.FinishBatch(summary);
    return true;
  }, false, false, std::move(reservation))) return Err("当前已有刷写任务");
  return Ok(g_job.Snapshot());
}

char* DongleCommand(const std::string& method, const json& params) {
  // Synchronous control must hold the same cross-process lock as an OTA through the last HID write.
  lh::platform::FirmwareFlashLock controlLock;
  BackgroundJob::Permit reservation;
  if (method == "dongles.update_radio" || method == "dongles.update_repeater_ota" ||
      method == "dongles.enter_bootloader")
    reservation = BackgroundJob::ReserveFlash(ResolveSteamVR(params));
  else if (method != "dongles.snapshot" && !controlLock.TryAcquire()) return Err("接收器正由另一项硬件操作使用，请稍后重试");

  if (method == "dongles.set_wired_pair") {
    std::array<std::string, 2> next{};
    const bool enable = params.at("enabled").get<bool>();
    const std::array<std::string, 2> selected{params.at("first").get<std::string>(), params.at("second").get<std::string>()};
    if (enable) {
      next = selected;
      if (next[0].empty() || next[1].empty() || next[0] == next[1]) return Err("请选择两根不同的 USB 接收器");
      std::set<std::string> paired;
      for (const auto& serial : next) {
        auto d = FindDongleAfterResume(serial);
        if (!d || d->Serial() != serial) return Err("请选择当前已连接的两根 USB 接收器");
        std::vector<std::string> ids;
        auto result = std::make_shared<std::promise<std::pair<bool, std::string>>>();
        auto completion = result->get_future();
        d->CheckWiredBindings(ids, [result](bool ok, const std::string& msg) { result->set_value({ok, msg}); });
        const auto [ok, message] = completion.get();
        if (!ok) return Err(message);
        for (const auto& id : ids)
          if (!paired.insert(id).second) return Err("同一台 TK 出现在两个配对列表中，请先确认它归属哪根棒");
      }
    }
    lh::settings::Update(lh::doorman_channels::DriverSettingsPath(), [&](json& settings) {
      auto policy = lh::doorman_channels::ParsePolicy(settings);
      if (enable && !policy.wiredPair[0].empty() && policy.wiredPair != next)
        throw std::runtime_error("请先关闭已有的有线中继组合");
      if (!enable && !policy.wiredPair[0].empty() && policy.wiredPair != selected)
        throw std::runtime_error("有线中继组合已改变，请刷新设备后重试");
      policy.wiredPair = next;
      lh::doorman_channels::WritePolicy(settings, policy);
      return true;
    });
    return Ok();
  }
  if (method == "dongles.set_role" || method == "dongles.set_repeaters" || method == "dongles.set_repeater_mode" ||
      method == "dongles.update_repeater_ota") {
    const auto pair = lh::doorman_channels::LoadPolicyFromSettings().wiredPair;
    const auto serial = params.value("serial", std::string{});
    for (const auto& member : pair)
      if (!member.empty() && (serial.empty() || lh::slimevr_flash::SerialMatches(member, serial)))
        return Err("请先关闭这对接收器的有线中继");
  }
  // ---- Doorman Dongle Live USB HID Control ----
  if (method == "dongles.set_active") {
    const bool active = params.value("active", true);
    {
      std::lock_guard lock(g_dongleMutex);
      auto& mgr = EnsureDongleManager();
      if (active && !g_job.Running()) {
        openhouse::installer::ReleaseAllDeviceHandles();
      }
      mgr.SetPaused(!active);
      if (!active) {
        mgr.Poll(openhouse::dongle::Now());
      }
    }
    bool dropped = true;
    if (!active) {
      dropped = openhouse::dongle::DongleManager::WaitUntilDropped(3500);
      openhouse::installer::ReleaseAllDeviceHandles();
    }
    return Ok({{"active", active}, {"dropped", dropped}});
  }

  if (method == "dongles.snapshot") {
    std::lock_guard lock(g_dongleMutex);
    const auto policy = lh::doorman_channels::LoadPolicyFromSettings();
    lh::platform::FirmwareFlashLock scanLease;
    const bool jobRunning = g_job.Running() || !scanLease.TryAcquire(0);
    if (jobRunning && !g_dongleManager)
      return Ok({{"dongles", json::array()}, {"wiredPair", policy.wiredPair}, {"paused", true}});
    auto& mgr = EnsureDongleManager();
    if (!jobRunning && params.contains("driverOnline") && params["driverOnline"].is_boolean()) {
      mgr.SetStreamCapture(!params["driverOnline"].get<bool>());
    }
    if (!jobRunning && params.value("ensureActive", true)) {
      if (mgr.Paused()) {
        openhouse::installer::ReleaseAllDeviceHandles();
      }
      mgr.SetPaused(false);
    }
    // Never run mgr.Poll() while a flash/OTA job is active: avoids opening newly
    // attached/rebooting dongles or replacing a briefly-restarting OTA target dongle.
    if (!jobRunning) {
      mgr.Poll(openhouse::dongle::Now());
    }
    json list = json::array();
    for (const auto& d : mgr.Dongles()) list.push_back(SerializeDongleState(d->Snapshot()));
    return Ok({
      {"dongles", list}, {"wiredPair", policy.wiredPair},
      {"paused", mgr.Paused()},
      {"policy", {
        {"globalBlacklist", policy.globalBlacklist},
        {"tuning", {
          {"badPct", policy.tuning.badPct},
          {"minOn", policy.tuning.minOn},
          {"everywherePct", policy.tuning.everywherePct},
          {"lowerQuartile", policy.tuning.lowerQuartile},
          {"lockManual", policy.tuning.lockManual}
        }}
      }}
    });
  }

  if (method == "dongles.pair") {
    const std::string serial = params.value("serial", std::string{});
    const int seconds = params.value("seconds", 30);
    const int slot = params.value("slot", -1);
    if (seconds > 0) {
      const auto pair = lh::doorman_channels::LoadPolicyFromSettings().wiredPair;
      for (int i = 0; i < 2; ++i) {
        if (pair[i].empty() || !lh::slimevr_flash::SerialMatches(pair[i], serial)) continue;
        if (lh::platform::VrserverRunning()) return Err("运行追踪服务时请通过驱动打开配对");
        std::lock_guard lock(g_dongleMutex);
        auto peer = FindDongleBySerial(pair[1 - i]);
        if (peer && peer->Snapshot().pairing) return Err("另一根接收器正在配对，请先结束该配对窗口");
      }
    }
    return RunDongleAction(serial, [=](auto d, auto done) { d->Pair(seconds, slot, std::move(done)); });
  }

  if (method == "dongles.stop_pair") {
    const std::string serial = params.value("serial", std::string{});
    return RunDongleAction(serial, [](auto d, auto done) { d->StopPairing(std::move(done)); });
  }

  if (method == "dongles.forget") {
    const std::string serial = params.value("serial", std::string{});
    const int slot = params.value("slot", -1);
    const std::string expected = params.value("expectedPairId", std::string{});
    if (params.contains("expectedPairId") && (expected.size() != 16 || slot < 0))
      return Err("无法确认接收器槽位，已保留配对。");
    return RunDongleAction(serial, [=](auto d, auto done) { d->Forget(slot, std::move(done), expected); });
  }

  if (method == "dongles.power_off") {
    const std::string serial = params.value("serial", std::string{});
    const int slot = params.value("slot", -1);
    const std::string expected = params.value("expectedPairId", std::string{});
    if (params.contains("expectedPairId") && expected.size() != 16)
      return Err("无法确认关机设备的配对身份");
    return RunDongleAction(serial, [=](auto d, auto done) { d->PowerOff(slot, std::move(done), expected); });
  }

  if (method == "dongles.identify") {
    const std::string serial = params.value("serial", std::string{});
    const int slot = params.value("slot", 0);
    return RunDongleAction(serial, [=](auto d, auto done) { d->Identify(slot, std::move(done)); });
  }

  if (method == "dongles.set_name") {
    const std::string serial = params.value("serial", std::string{});
    const int slot = params.value("slot", 0);
    const std::string name = params.value("name", std::string{});
    return RunDongleAction(serial, [=](auto d, auto done) { d->SetName(slot, name, std::move(done)); });
  }

  if (method == "dongles.scan_rf") {
    if (lh::platform::VrserverRunning()) {
      return Err("检测到 SteamVR 或本地追踪服务仍在运行，请先关闭后再执行 2.4GHz 频谱扫描");
    }
    const std::string serial = params.value("serial", std::string{});
    const int passes = std::clamp(params.value("passes", 2), 1, 12);
    return RunDongleAction(serial, [=](auto d, auto done) { d->Scan(std::move(done), passes); }, passes >= 6 ? 30 : 15);
  }

  if (method == "dongles.set_home_mask") {
    if (lh::platform::VrserverRunning()) {
      return Err("检测到 SteamVR 或本地追踪服务仍在运行，请先关闭后再调整接收器信道");
    }
    const std::string serial = params.value("serial", std::string{});
    const uint16_t mask = static_cast<uint16_t>(params.value("mask", 0xFFFF));
    const bool save = params.value("save", false);
    if (lh::doorman_channels::Popcount16(mask) < lh::doorman_channels::kMinHomeChannels) {
      return Err("至少需要保留 5 个可用跳频信道");
    }
    lh::platform::FirmwareActivity activityGuard;
    if (save) {
      if (!activityGuard.Acquire()) {
        return Err("检测到应用正在更新维护中，请等待完成后再固化信道配置");
      }
      auto policy = lh::doorman_channels::LoadPolicyFromSettings();
      if (!serial.empty()) {
        if (mask == 0xFFFF) {
          policy.dongles.erase(serial);
        } else {
          policy.dongles[serial] = {lh::DoormanChannelPolicy::Mode::Whitelist, mask};
        }
      } else {
        policy.globalBlacklist = static_cast<uint16_t>(~mask);
      }
      lh::doorman_channels::SavePolicyToSettings(policy);
    }
    return RunDongleAction(serial, [=](auto d, auto done) { d->SetHome(mask, std::move(done), save); });
  }

  if (method == "dongles.auto_clean_mask") {
    if (lh::platform::VrserverRunning()) {
      return Err("检测到 SteamVR 或本地追踪服务仍在运行，请先关闭后再优选信道");
    }
    const std::string serial = params.value("serial", std::string{});
    const bool save = params.value("save", false);
    lh::platform::FirmwareActivity activityGuard;
    if (save) {
      if (!activityGuard.Acquire()) {
        return Err("检测到应用正在更新维护中，请等待完成后再固化信道配置");
      }
    }
    std::shared_ptr<openhouse::dongle::Dongle> d;
    {
      std::lock_guard lock(g_dongleMutex);
      d = FindDongleBySerial(serial);
    }
    if (!d) return Err("未检测到 Doorman 接收器");
    const auto snap = d->Snapshot();
    if (snap.scan.empty()) return Err("请先执行一次硬件频谱扫描");
    std::array<lh::doorman_channels::HopRfInfo, lh::doorman_channels::kHopCount> rf{};
    for (int k = 0; k < lh::doorman_channels::kHopCount; ++k) {
      rf[size_t(k)] = lh::doorman_channels::EvaluateHopRf(k, snap.scan, snap.scanAvg, snap.scanBusyPct);
    }
    const uint16_t cleanMask = lh::doorman_channels::PickCleanChannelsFromRf(rf, 8);
    if (save) {
      auto policy = lh::doorman_channels::LoadPolicyFromSettings();
      if (cleanMask == 0xFFFF) {
        policy.dongles.erase(snap.serial);
      } else {
        policy.dongles[snap.serial] = {lh::DoormanChannelPolicy::Mode::Whitelist, cleanMask};
      }
      lh::doorman_channels::SavePolicyToSettings(policy);
    }
    return RunDongleAction(snap.serial, [=](auto dg, auto done) { dg->SetHome(cleanMask, std::move(done), save); });
  }

  if (method == "dongles.set_hop_tuning") {
    if (lh::platform::VrserverRunning()) {
      return Err("检测到 SteamVR 或本地追踪服务仍在运行，请先关闭后再修改跳频策略");
    }
    const std::string serial = params.value("serial", std::string{});
    const bool save = params.value("save", false);
    lh::DoormanChannelPolicy::HopTuning tuning;
    tuning.badPct = static_cast<uint8_t>(std::clamp(params.value("badPct", 8), 2, 25));
    const int rawMinOn = params.value("minOn", 0);
    tuning.minOn = rawMinOn <= 0 ? 0 : static_cast<uint8_t>(std::clamp(rawMinOn, 3, lh::doorman_channels::kHopCount));
    tuning.everywherePct = static_cast<uint8_t>(std::clamp(params.value("everywherePct", 20), 10, 50));
    tuning.lowerQuartile = params.value("lowerQuartile", false);
    tuning.lockManual = params.value("lockManual", false);

    lh::platform::FirmwareActivity activityGuard;
    if (save) {
      if (!activityGuard.Acquire()) {
        return Err("检测到应用正在更新维护中，请等待完成后再固化跳频策略");
      }
      auto policy = lh::doorman_channels::LoadPolicyFromSettings();
      policy.tuning = tuning;
      lh::doorman_channels::SavePolicyToSettings(policy);
    }
    return RunDongleAction(serial, [=](auto d, auto done) { d->SetHopTuning(tuning, std::move(done), save); });
  }

  if (method == "dongles.commit_rf_flash") {
    if (lh::platform::VrserverRunning()) {
      return Err("检测到 SteamVR 或本地追踪服务仍在运行，请先关闭后再固化信道配置到接收器 Flash");
    }
    lh::platform::FirmwareActivity activityGuard;
    if (!activityGuard.Acquire()) {
      return Err("检测到应用正在更新维护中，请等待完成后再固化信道配置");
    }
    const std::string serial = params.value("serial", std::string{});
    std::shared_ptr<openhouse::dongle::Dongle> d;
    {
      std::lock_guard lock(g_dongleMutex);
      auto& mgr = EnsureDongleManager();
      if (mgr.Paused()) {
        openhouse::installer::ReleaseAllDeviceHandles();
        mgr.SetPaused(false);
      }
      d = FindDongleBySerial(serial);
    }
    if (!d) return Err("未检测到目标 Doorman 接收器");
    const auto snap = d->Snapshot();

    const uint16_t mask = params.contains("mask") && params["mask"].is_number_integer()
        ? static_cast<uint16_t>(params["mask"].get<int>())
        : snap.homeMask;
    if (lh::doorman_channels::Popcount16(mask) < lh::doorman_channels::kMinHomeChannels) {
      return Err("至少需要保留 5 个可用跳频信道");
    }

    lh::DoormanChannelPolicy::HopTuning tuning = snap.hopTuning;
    if (params.contains("badPct") && params["badPct"].is_number_integer()) {
      tuning.badPct = static_cast<uint8_t>(std::clamp(params["badPct"].get<int>(), 2, 25));
    }
    if (params.contains("minOn") && params["minOn"].is_number_integer()) {
      const int mn = params["minOn"].get<int>();
      tuning.minOn = mn <= 0 ? 0 : static_cast<uint8_t>(std::clamp(mn, 3, lh::doorman_channels::kHopCount));
    }
    if (params.contains("everywherePct") && params["everywherePct"].is_number_integer()) {
      tuning.everywherePct = static_cast<uint8_t>(std::clamp(params["everywherePct"].get<int>(), 10, 50));
    }
    if (params.contains("lowerQuartile") && params["lowerQuartile"].is_boolean()) {
      tuning.lowerQuartile = params["lowerQuartile"].get<bool>();
    }
    if (params.contains("lockManual") && params["lockManual"].is_boolean()) {
      tuning.lockManual = params["lockManual"].get<bool>();
    }

    auto policy = lh::doorman_channels::LoadPolicyFromSettings();
    if (!snap.serial.empty()) {
      if (mask == 0xFFFF) {
        policy.dongles.erase(snap.serial);
      } else {
        policy.dongles[snap.serial] = {lh::DoormanChannelPolicy::Mode::Whitelist, mask};
      }
    }
    policy.tuning = tuning;
    lh::doorman_channels::SavePolicyToSettings(policy);

    return RunDongleAction(snap.serial, [=](auto dg, auto done) {
      dg->CommitRfToFlash(mask, tuning, std::move(done));
    });
  }

  if (method == "dongles.revert_rf_flash") {
    if (lh::platform::VrserverRunning()) {
      return Err("检测到 SteamVR 或本地追踪服务仍在运行，请先关闭后再还原信道配置");
    }
    const std::string serial = params.value("serial", std::string{});
    std::shared_ptr<openhouse::dongle::Dongle> d;
    {
      std::lock_guard lock(g_dongleMutex);
      auto& mgr = EnsureDongleManager();
      if (mgr.Paused()) {
        openhouse::installer::ReleaseAllDeviceHandles();
        mgr.SetPaused(false);
      }
      d = FindDongleBySerial(serial);
    }
    if (!d) return Err("未检测到目标 Doorman 接收器");
    const auto snap = d->Snapshot();

    uint16_t targetMask = 0xFFFF;
    lh::DoormanChannelPolicy::HopTuning targetTuning{};
    if (snap.haveSavedHome) {
      targetMask = lh::doorman_channels::Popcount16(snap.savedHomeMask) >= lh::doorman_channels::kMinHomeChannels
          ? snap.savedHomeMask
          : uint16_t(0xFFFF);
      targetTuning = snap.savedHopTuning;
      auto policy = lh::doorman_channels::LoadPolicyFromSettings();
      if (!snap.serial.empty()) {
        if (targetMask == 0xFFFF) {
          policy.dongles.erase(snap.serial);
        } else {
          policy.dongles[snap.serial] = {lh::DoormanChannelPolicy::Mode::Whitelist, targetMask};
        }
      }
      policy.tuning = targetTuning;
      lh::doorman_channels::SavePolicyToSettings(policy);
    } else {
      const auto policy = lh::doorman_channels::LoadPolicyFromSettings();
      targetMask = PolicyMaskForDongle(policy, snap.serial);
      targetTuning = policy.tuning;
    }

    return RunDongleAction(snap.serial, [=](auto dg, auto done) {
      dg->RevertRfToRam(targetMask, targetTuning, std::move(done));
    });
  }

  if (method == "dongles.set_timing_mode") {
    if (lh::platform::VrserverRunning()) {
      return Err("检测到 SteamVR 或本地追踪服务仍在运行，请先关闭后再切换无线帧时序模式");
    }
    const std::string serial = params.value("serial", std::string{});
    const int mode = params.value("mode", 3);
    return RunDongleAction(serial, [=](auto d, auto done) { d->SetTimingMode(mode, std::move(done)); });
  }

  if (method == "dongles.set_role") {
    const std::string serial = params.value("serial", std::string{});
    const int role = params.value("role", 0);
    const int satId = params.value("satId", 0);
    const uint32_t mainBase = static_cast<uint32_t>(std::strtoul(params.value("mainBase", std::string{"0"}).c_str(), nullptr, 16));
    if (role == 1 && mainBase) {
      const auto pair = lh::doorman_channels::LoadPolicyFromSettings().wiredPair;
      std::lock_guard lock(g_dongleMutex);
      for (const auto& member : pair) {
        if (member.empty()) continue;
        auto d = FindDongleBySerial(member);
        if (d && d->Snapshot().netBase == mainBase) return Err("所选主接收器正在使用有线中继");
      }
    }
    return RunDongleAction(serial, [=](auto d, auto done) { d->SetRole(role, satId, mainBase, std::move(done)); });
  }

  if (method == "dongles.set_repeaters") {
    const std::string serial = params.value("serial", std::string{});
    const uint8_t mask = static_cast<uint8_t>(params.value("mask", 0));
    const bool save = params.value("save", true);
    return RunDongleAction(serial, [=](auto d, auto done) { d->SetRepeaters(mask, save, std::move(done)); });
  }

  if (method == "dongles.set_repeater_mode") {
    const std::string serial = params.value("serial", std::string{});
    const bool enabled = params.value("enabled", true);
    return RunDongleAction(serial, [=](auto d, auto done) { d->SetRepeaterMode(enabled, std::move(done)); });
  }

  if (method == "dongles.update_repeater_ota") {
    if (lh::platform::OfflineRuntimeRunning()) {
      return Err("检测到 SteamVR 仍在运行，请先关闭 SteamVR 后再进行中继器无线升级");
    }
    const std::string serial = params.value("serial", std::string{});
    const int satId = params.value("satId", -1);
    if (serial.empty() || satId < 0 || satId >= 2) return Err("请选择目标主接收器和中继器");
    bool wasPaused = false;
    {
      std::lock_guard lock(g_dongleMutex);
      wasPaused = EnsureDongleManager().Paused();
    }
    auto restorePause = [&]() {
      if (wasPaused) {
        std::lock_guard lock(g_dongleMutex);
        if (g_dongleManager) {
          g_dongleManager->SetPaused(true);
          g_dongleManager->Poll(openhouse::dongle::Now());
        }
      }
    };
    std::shared_ptr<openhouse::dongle::Dongle> dongle = FindDongleAfterResume(serial, 1500);
    if (!dongle) { restorePause(); return Err("未检测到目标主接收器"); }
    // Wait briefly after resume for the dongle worker to finish opening and initial handshake.
    const auto readyDeadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(1000);
    while (dongle->Alive() && std::chrono::steady_clock::now() < readyDeadline) {
      const auto snap = dongle->Snapshot();
      if (snap.open && snap.firmware > 0) break;
      std::this_thread::sleep_for(std::chrono::milliseconds(50));
    }
    if (!g_job.Start([dongle, satId, serial](BackgroundJob& job) {
      if (lh::platform::OfflineRuntimeRunning()) {
        job.Fail("检测到 SteamVR 或本地追踪服务仍在运行，已中止中继器无线升级");
        return false;
      }
      job.Log("开始通过主接收器 " + serial + " 无线升级中继器 Sat #" + std::to_string(satId) + "...");
      job.Status(0.05f, "正在通过主接收器连接无线中继器...");
      auto prom = std::make_shared<std::promise<std::pair<bool, std::string>>>();
      auto fut = prom->get_future();
      int lastMilestone = 0;
      dongle->RepeaterBankUpdate(
          satId,
          RepeaterImage,
          [&](float p) {
            job.Status(0.1f + p * 0.85f, "正在无线写入中继器固件分区...");
            const int milestone = (static_cast<int>(p * 100.0f) / 25) * 25;
            if (milestone >= 25 && milestone > lastMilestone) {
              lastMilestone = milestone;
              job.Log("中继器 OTA 写入进度: " + std::to_string(milestone) + "%");
            }
          },
          [prom](bool ok, const std::string& msg) {
            try { prom->set_value({ok, msg}); } catch (...) {}
          },
          job.FlashPermit());
      const auto [ok, msg] = job.WaitForWirelessFlash(fut, [&] { dongle->RequestStop(); });
      if (!ok) {
        const std::string errText = msg.empty() ? "无线中继器 OTA 升级失败" : msg;
        job.Log("无线中继器升级失败: " + errText);
        job.Fail(errText);
        return false;
      }
      if (!msg.empty()) job.Log(msg);
      job.Status(1.0f, "无线中继器升级完成，正在重启生效");
      return true;
    }, false, false, std::move(reservation))) {
      restorePause();
      return Err("当前已有另一个刷写任务正在运行");
    }
    return Ok(g_job.Snapshot());
  }

  if (method == "dongles.update_radio") {
    if (lh::platform::OfflineRuntimeRunning()) {
      return Err("检测到 SteamVR 仍在运行，请先关闭 SteamVR 后再进行槽位无线电升级");
    }
    const auto target = ReadTrackerTarget(params, openhouse::dongle::kSlots);
    bool wasPaused = false;
    {
      std::lock_guard lock(g_dongleMutex);
      wasPaused = EnsureDongleManager().Paused();
    }
    struct PauseRestoreGuard {
      bool armed;
      ~PauseRestoreGuard() {
        if (!armed) return;
        std::lock_guard lock(g_dongleMutex);
        if (g_dongleManager) {
          g_dongleManager->SetPaused(true);
          g_dongleManager->Poll(openhouse::dongle::Now());
        }
      }
    } pauseGuard{wasPaused};
    {
      std::lock_guard lock(g_dongleMutex);
      EnsureDongleManager().SetStreamCapture(true);
    }
    auto plan = PrepareSlotRadio(target);
    if (!g_job.Start([plan = std::move(plan)](BackgroundJob& job) mutable {
      if (lh::platform::OfflineRuntimeRunning()) { job.Fail("请先关闭追踪服务"); return false; }
      OtaCounts counts;
      return RunSlotRadio(job, plan, false, counts);
    }, false, false, std::move(reservation))) return Err("当前已有另一个刷写任务正在运行");
    pauseGuard.armed = false;
    return Ok(g_job.Snapshot());
  }

  if (method == "dongles.reset") {
    if (lh::platform::VrserverRunning()) {
      return Err("检测到 SteamVR 或本地追踪服务仍在运行，请先关闭后再重启接收器");
    }
    const std::string serial = params.value("serial", std::string{});
    return RunDongleAction(serial, [](auto d, auto done) { d->Reset(std::move(done)); });
  }

  if (method == "dongles.enter_bootloader") {
    if (lh::platform::OfflineRuntimeRunning()) {
      return Err("检测到 SteamVR 或本地追踪服务仍在运行，请先关闭后再切换接收器至 Bootloader");
    }
    const std::string serial = params.value("serial", std::string{});
    return RunDongleAction(serial, [](auto d, auto done) { d->EnterBootloader(std::move(done)); });
  }

  if (method == "dongles.diag_start") {
    if (lh::platform::VrserverRunning()) {
      return Err("检测到 SteamVR 或本地追踪服务仍在运行，请先关闭后再开启连续频谱扫描");
    }
    const std::string serial = params.value("serial", std::string{});
    const int modeInt = std::clamp(params.value("mode", 1), 0, 2);
    std::lock_guard lock(g_dongleMutex);
    auto d = FindDongleBySerial(serial);
    if (!d) return Err("未检测到 Doorman 接收器");
    d->StartChannelDiag(static_cast<openhouse::dongle::DiagMode>(modeInt));
    return Ok();
  }

  if (method == "dongles.diag_stop") {
    const std::string serial = params.value("serial", std::string{});
    std::lock_guard lock(g_dongleMutex);
    auto d = FindDongleBySerial(serial);
    if (!d) return Err("未检测到 Doorman 接收器");
    d->StopChannelDiag();
    return Ok();
  }

  if (method == "dongles.diag_clear") {
    const std::string serial = params.value("serial", std::string{});
    std::lock_guard lock(g_dongleMutex);
    auto d = FindDongleBySerial(serial);
    if (!d) return Err("未检测到 Doorman 接收器");
    d->ClearChannelDiag();
    d->ResetChannelStats();
    return Ok();
  }
  return Err("Unknown bridge method: " + method);
}
}  // namespace xjb::bridge
