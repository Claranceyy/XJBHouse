#define XJBHOUSE_BRIDGE_EXPORTS
#include "lh/xjbhouse_bridge.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cctype>
#include <chrono>
#include <climits>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <thread>
#include <vector>

#include <nlohmann/json.hpp>

#include "lh/version.hpp"
#include "platform/platform.hpp"
#include "common/doorman_boards.hpp"
#include "common/dongle_firmware.hpp"
#include "common/dongle_bank.hpp"
#include "common/nordic_dfu.hpp"
#include "common/doorman_channel_settings.hpp"

#include "dongle.hpp"
#include "driver_install.hpp"
#include "drives.hpp"
#include "radio.hpp"
#include "device_type.hpp"
#include "system.hpp"
#include "base_channels.hpp"
#ifdef XJB_HAVE_OPENVR
#include "openvr_runtime.hpp"
#include "xjb_logo_rgba.h"
#endif

namespace {
using json = nlohmann::json;
namespace fs = std::filesystem;

char* AllocJson(const json& j) {
  const std::string text = j.dump(-1, ' ', false, json::error_handler_t::replace);
  char* out = static_cast<char*>(std::malloc(text.size() + 1));
  if (!out) return nullptr;
  std::memcpy(out, text.c_str(), text.size() + 1);
  return out;
}

char* Ok(json data = json::object()) {
  return AllocJson(json{{"ok", true}, {"data", std::move(data)}});
}

char* Err(const std::string& message, bool accessDenied = false) {
  return AllocJson(json{{"ok", false}, {"error", message}, {"accessDenied", accessDenied}});
}

struct DeviceMismatchInfo {
  std::string target;
  std::string expectedModel;
  std::string actualModel;
  std::string reason;
};

char* ErrDeviceMismatch(const DeviceMismatchInfo& info) {
  const std::string summary =
      "设备型号校验未通过，已拒绝写入：" + info.reason + " 请刷新设备列表后重试。";
  return AllocJson(json{
    {"ok", false},
    {"error", summary},
    {"errorCode", "DEVICE_MODEL_MISMATCH"},
    {"mismatch", {
      {"target", info.target},
      {"expectedModel", info.expectedModel},
      {"actualModel", info.actualModel},
      {"reason", info.reason}
    }},
    {"accessDenied", false}
  });
}

std::string FormatHex32(uint32_t v) {
  char buf[16]{};
  std::snprintf(buf, sizeof buf, "0x%08X", unsigned(v));
  return buf;
}

std::string FormatHex16(uint16_t v) {
  char buf[12]{};
  std::snprintf(buf, sizeof buf, "0x%04X", unsigned(v));
  return buf;
}

std::string RadioFamilyName(openhouse::installer::RadioFamily family) {
  if (family == openhouse::installer::RadioFamily::Newer) return "newer";
  if (family == openhouse::installer::RadioFamily::Tracker10) return "tracker10";
  return "unsupported";
}

std::string BootloaderDisplay(const char* bootloader) {
  if (!bootloader) return "未知";
  if (std::strcmp(bootloader, "uf2") == 0) return "UF2";
  if (std::strcmp(bootloader, "nordic_dfu") == 0) return "Nordic DFU";
  if (std::strcmp(bootloader, "valve_serial") == 0) return "Valve Serial DFU";
  return bootloader;
}

std::string FormatBoardLabel(const lh::doorman_boards::Board* b, int fallbackId = -1) {
  if (!b) return "未知板型 (ID " + std::to_string(fallbackId) + ")";
  return std::string(b->display) + " (" + b->soc + " · " + BootloaderDisplay(b->bootloader) + ")";
}

std::string FormatUf2Label(const openhouse::installer::Uf2Drive& d) {
  std::string text;
  if (!d.model.empty()) text = d.model;
  if (!d.board.empty()) {
    if (!text.empty()) text += " / ";
    text += d.board;
  }
  if (text.empty()) text = d.name.empty() ? "UF2 刷机盘" : d.name;
  text += d.softDevice ? " (UF2 · 含 SoftDevice)" : " (UF2)";
  return text;
}

std::string InferUf2SocHint(const openhouse::installer::Uf2Drive& d) {
  std::string combined = d.board + " " + d.model;
  for (char& c : combined) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  if (combined.find("nrf52840") != std::string::npos || combined.find("52840") != std::string::npos) return "nrf52840";
  if (combined.find("nrf52833") != std::string::npos || combined.find("52833") != std::string::npos) return "nrf52833";
  if (combined.find("nrf52832") != std::string::npos || combined.find("52832") != std::string::npos) return "nrf52832";
  if (combined.find("nrf51") != std::string::npos) return "nrf51";
  if (combined.find("rp2040") != std::string::npos) return "rp2040";
  if (combined.find("rp2350") != std::string::npos) return "rp2350";
  if (combined.find("esp32") != std::string::npos) return "esp32";
  if (combined.find("samd") != std::string::npos) return "samd";
  if (combined.find("stm32") != std::string::npos) return "stm32";
  return {};
}

std::string UpperAscii(std::string s) {
  for (char& c : s) {
    if (c >= 'a' && c <= 'z') c = static_cast<char>(c - 'a' + 'A');
  }
  return s;
}

bool ContainsAccessDenied(const std::string& msg) {
  std::string lower = msg;
  for (char& c : lower) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  return lower.find("access denied") != std::string::npos ||
         lower.find("permission denied") != std::string::npos;
}

// ---- Dongle Manager Singleton ----
std::mutex g_dongleMutex;
std::mutex g_scanMutex;  // Always acquired outside g_dongleMutex; never acquired inside BackgroundJob thread.
std::unique_ptr<openhouse::dongle::DongleManager> g_dongleManager;

openhouse::dongle::DongleManager& EnsureDongleManager() {
  if (!g_dongleManager) {
    g_dongleManager = std::make_unique<openhouse::dongle::DongleManager>();
  }
  return *g_dongleManager;
}

void PauseAllUsbForJob() {
  bool hadDongles = false;
  {
    std::lock_guard lock(g_dongleMutex);
    if (g_dongleManager) {
      hadDongles = !g_dongleManager->Dongles().empty();
      g_dongleManager->SetPaused(true);
      g_dongleManager->Poll(openhouse::dongle::Now());
    }
  }
  if (hadDongles) {
    std::this_thread::sleep_for(std::chrono::milliseconds(160));
  }
  openhouse::installer::ReleaseAllDeviceHandles();
}

std::shared_ptr<openhouse::dongle::Dongle> FindDongleBySerial(const std::string& serial) {
  auto& mgr = EnsureDongleManager();
  mgr.Poll(openhouse::dongle::Now());
  for (const auto& d : mgr.Dongles()) {
    if (serial.empty() || d->Serial() == serial) return d;
  }
  return nullptr;
}

// ---- Background Async Job Runner (Firmware Flashing / Device Conversion) ----
class BackgroundJob {
 public:
  ~BackgroundJob() { Join(); }

  bool Running() const { return running_.load(); }

  void Join() {
    if (thread_.joinable()) thread_.join();
  }

  void Reset() {
    if (running_.load()) return;
    Join();
    std::lock_guard lock(mu_);
    finished_ = false;
    ok_ = false;
    progress_ = 0.0f;
    status_.clear();
    error_.clear();
    logs_.clear();
  }

  bool Start(std::function<bool(BackgroundJob&)> fn) {
    if (running_.exchange(true)) return false;
    Join();
    {
      std::lock_guard lock(mu_);
      finished_ = false;
      ok_ = false;
      progress_ = 0.0f;
      status_ = "正在初始化硬件通道...";
      error_.clear();
      logs_.clear();
    }
    thread_ = std::thread([this, fn = std::move(fn)]() {
      PauseAllUsbForJob();
      bool res = false;
      try {
        res = fn(*this);
      } catch (const std::exception& e) {
        Fail(e.what());
        res = false;
      }
      std::lock_guard lock(mu_);
      ok_ = res;
      if (res && progress_ < 1.0f) progress_ = 1.0f;
      finished_ = true;
      running_.store(false);
    });
    return true;
  }

  void Status(float p, const std::string& text) {
    std::lock_guard lock(mu_);
    progress_ = std::clamp(p, 0.0f, 1.0f);
    status_ = text;
  }

  void Log(const std::string& line) {
    std::lock_guard lock(mu_);
    logs_.push_back(line);
  }

  void Fail(const std::string& err) {
    std::lock_guard lock(mu_);
    error_ = err;
  }

  json Snapshot() const {
    std::lock_guard lock(mu_);
    return json{
      {"running", running_.load()},
      {"finished", finished_},
      {"ok", ok_},
      {"progress", progress_},
      {"statusText", status_},
      {"error", error_},
      {"logs", logs_}
    };
  }

 private:
  mutable std::mutex mu_;
  std::atomic<bool> running_{false};
  bool finished_ = false;
  bool ok_ = false;
  float progress_ = 0.0f;
  std::string status_;
  std::string error_;
  std::vector<std::string> logs_;
  std::thread thread_;
};

BackgroundJob g_job;

// ---- Firmware Helpers (Ported 1:1 from apps/openhouse-installer/ui.cpp) ----
fs::path ResolveSteamVR(const json& params) {
  const std::string s = params.value("steamvr", std::string{});
  if (!s.empty()) return openhouse::installer::Path(s);
  return openhouse::installer::FindSteamVR().root;
}

fs::path DongleFwFolder() {
  return openhouse::installer::FirmwareFolder() / "dongle";
}

fs::path OurBaseStationImage() {
  std::error_code ec;
  for (const auto& e : fs::directory_iterator(openhouse::installer::FirmwareFolder() / "basestation", ec))
    if (e.path().extension() == ".bin") return e.path();
  return {};
}

fs::path StockBaseStationImage(const fs::path& steamvr) {
  fs::path best;
  int bestVersion = -1;
  std::error_code ec;
  for (const auto& e : fs::directory_iterator(steamvr / "tools" / "lighthouse" / "firmware" / "lighthouse_tx" / "archive" / "htc_2.0", ec)) {
    const std::string name = openhouse::installer::Utf8(e.path().filename());
    const std::string prefix = "lighthouse_tx_htc_2_0-";
    if (name.rfind(prefix, 0) != 0 || e.path().extension() != ".bin") continue;
    const int version = std::atoi(name.c_str() + prefix.size());
    if (version > bestVersion) { bestVersion = version; best = e.path(); }
  }
  return best;
}

fs::path ExtractedBoardFile(const lh::doorman_boards::Board& b, const std::string& entry) {
  std::error_code ec;
  const fs::path to = fs::temp_directory_path(ec) / ("xjbhouse-" + std::string(b.name) + "-" + entry);
  return lh::dongle_firmware::Extract(DongleFwFolder(), b, entry, to) ? to : fs::path{};
}

fs::path InstallImageForBoard(int board, bool softDevice) {
  const auto* b = lh::doorman_boards::Find(board, softDevice);
  return b ? ExtractedBoardFile(*b, lh::doorman_boards::InstallEntry(*b)) : fs::path{};
}

std::vector<uint8_t> BankImageForDongle(const openhouse::installer::DoormanDongleInfo& d) {
  std::vector<uint8_t> image;
  if (const auto* b = d.Board()) {
    lh::dongle_firmware::Read(DongleFwFolder(), *b, lh::doorman_boards::BankEntry(d.bank), &image);
  }
  return image;
}

fs::path IndexImageFile() {
  for (const auto& b : lh::doorman_boards::kBoards)
    if (b.indexRadio) return ExtractedBoardFile(b, "image.bin");
  return {};
}

std::string DongleLabel(const openhouse::installer::DoormanDongleInfo& d) {
  const auto* b = d.Board();
  const std::string shortSer = d.serial.rfind("OHDG-", 0) == 0 ? d.serial.substr(5, 8) : d.serial.substr(0, 8);
  const std::string name = !b ? "Doorman Dongle" : b->indexRadio ? "Valve Index Radio" : b->display;
  return name + " " + shortSer;
}

bool VerifyDongleAfterFlash(BackgroundJob& job) {
  const auto start = std::chrono::steady_clock::now();
  const auto limit = std::chrono::seconds(20);
  bool seen = false;
  for (;;) {
    const auto elapsed = std::chrono::steady_clock::now() - start;
    if (elapsed >= limit) break;
    const float frac = std::chrono::duration<float>(elapsed) / std::chrono::duration<float>(limit);
    job.Status(0.8f + 0.2f * frac, "正在等待接收器重启并验证固件响应...");
    for (const auto& d : openhouse::installer::FindDoormanDongles()) {
      seen = true;
      if (d.firmware) {
        char buf[128];
        std::snprintf(buf, sizeof buf, "%s 已就绪 (固件版本 %04X)", DongleLabel(d).c_str(), d.firmware);
        job.Log(buf);
        job.Status(1.0f, "刷写并验证完成");
        return true;
      }
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(120));
  }
  job.Fail(seen ? "接收器已枚举但未响应协议，请重新插拔后再试" : "刷写后未检测到接收器重新枚举，请重新插拔后再试");
  return false;
}

bool DoFlashUf2(BackgroundJob& job, const openhouse::installer::Uf2Drive& drive, int board) {
  const auto* b = lh::doorman_boards::Find(board, drive.softDevice);
  const fs::path image = InstallImageForBoard(board, drive.softDevice);
  if (!b || image.empty()) {
    job.Fail("未找到对应板型的 UF2 固件镜像 (firmwares/dongle)");
    return false;
  }
  job.Log("使用固件包: " + lh::doorman_boards::ZipName(*b));
  std::string error;
  if (!openhouse::installer::CopyUf2(drive, image, &error, [&](float f) { job.Status(f * 0.8f, "正在写入 UF2 分区..."); })) {
    job.Fail(error);
    return false;
  }
  return VerifyDongleAfterFlash(job);
}

bool DoFlashNordicDfu(BackgroundJob& job, const std::string& port, int board) {
  const auto* b = lh::doorman_boards::Find(board, false);
  const fs::path file = InstallImageForBoard(board, false);
  if (!b || file.empty()) {
    job.Fail("未找到对应板型的 HEX 固件镜像 (firmwares/dongle)");
    return false;
  }
  job.Log("使用固件包: " + lh::doorman_boards::ZipName(*b));
  lh::dfu::Image image;
  std::string error;
  if (!lh::dfu::LoadHex(openhouse::installer::Utf8(file), 0x1000, 0xDA000, &image, &error)) {
    job.Fail(error);
    return false;
  }
  if (image.base != 0x1000) {
    job.Fail("固件基址不匹配 Nordic Open DFU Bootloader (0x1000)");
    return false;
  }
  job.Log("串口 DFU 端口: " + port);
  if (!lh::dfu::Flash(port, image, [&](float f) { job.Status(f * 0.8f, "正在通过串口 DFU 刷写..."); }, &error)) {
    job.Fail(error);
    return false;
  }
  return VerifyDongleAfterFlash(job);
}

// ---- Dongle Serialization ----
json SerializeDongleState(const openhouse::dongle::DongleState& s) {
  const auto* boardInfo = lh::doorman_boards::Find(s.board, s.softdeviceVariant);
  json slots = json::array();
  for (int i = 0; i < s.slotCount && i < openhouse::dongle::kSlots; ++i) {
    const auto& sl = s.slots[size_t(i)];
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
      {"relayRssi", s.relaySatRssi[size_t(i)]}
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
    relaySats.push_back({
      {"id", i},
      {"enabled", ((s.satMask >> i) & 1) != 0},
      {"asksPerSec", rs.asksPerSec},
      {"srepsPerSec", rs.srepsPerSec},
      {"acceptedPerSec", rs.acceptedPerSec},
      {"msSinceSrep", rs.msSinceSrep},
      {"autoSerial", ar.serial},
      {"autoFirmware", ar.firmware},
      {"hearsMainRssi", ar.hearsMainRssi},
      {"heardRssi", ar.heardRssi}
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
    {"timingMode", s.modeNow},
    {"cycleUs", s.cycleUs},
    {"slotUs", s.slotUs},
    {"extras", s.extras},
    {"haveRole", s.haveRole},
    {"role", s.roleRunning == 1 ? "repeater" : "main"},
    {"storedRole", s.role},
    {"satId", s.satId},
    {"netBase", netBaseHex},
    {"mainBase", mainBaseHex},
    {"relaying", s.relaying},
    {"satMask", s.satMask},
    {"satSynced", s.satSynced},
    {"satMainRssi", s.satMainRssi},
    {"relaySats", relaySats},
    {"slots", slots}
  };
}

template <typename Fn>
char* RunDongleAction(const std::string& serial, Fn&& queueFn, int timeoutSec = 15) {
  std::shared_ptr<openhouse::dongle::Dongle> dongle;
  {
    std::lock_guard lock(g_dongleMutex);
    EnsureDongleManager().SetPaused(false);
    dongle = FindDongleBySerial(serial);
  }
  if (!dongle) return Err("未检测到目标 Doorman 接收器");

  auto prom = std::make_shared<std::promise<std::pair<bool, std::string>>>();
  auto fut = prom->get_future();
  queueFn(dongle, [prom](bool ok, const std::string& msg) {
    try {
      prom->set_value({ok, msg});
    } catch (...) {}
  });

  if (fut.wait_for(std::chrono::seconds(timeoutSec)) != std::future_status::ready) {
    return Err("接收器指令响应超时");
  }
  const auto [ok, msg] = fut.get();
  return ok ? Ok(json{{"message", msg}}) : Err(msg.empty() ? "接收器拒绝了该指令" : msg);
}

std::optional<int> ParsePrefixedInt(const std::string& token, const char* prefix) {
  const size_t pLen = std::strlen(prefix);
  if (token.size() <= pLen || token.compare(0, pLen, prefix) != 0) return std::nullopt;
  size_t idx = pLen;
  if (idx < token.size() && token[idx] == '.') ++idx;
  if (idx >= token.size()) return std::nullopt;
  long long val = 0;
  for (; idx < token.size(); ++idx) {
    const char c = token[idx];
    if (c < '0' || c > '9') return std::nullopt;
    val = val * 10 + (c - '0');
    if (val > INT_MAX) return std::nullopt;
  }
  return static_cast<int>(val);
}

// Matches updater.rs::parse_version: [major, minor, patch, rc, rev]
std::optional<std::array<int, 5>> ParseSemver(const std::string& raw) {
  size_t start = 0;
  size_t end = raw.size();
  while (start < end && std::isspace(static_cast<unsigned char>(raw[start]))) ++start;
  while (end > start && std::isspace(static_cast<unsigned char>(raw[end - 1]))) --end;
  if (start < end && (raw[start] == 'v' || raw[start] == 'V')) ++start;
  if (start >= end || raw[start] < '0' || raw[start] > '9') return std::nullopt;

  std::array<int, 5> out{0, 0, 0, INT_MAX, 0};
  size_t i = start;
  for (int part = 0; part < 4; ++part) {
    if (i >= end || raw[i] < '0' || raw[i] > '9') break;
    long long val = 0;
    while (i < end && raw[i] >= '0' && raw[i] <= '9') {
      val = val * 10 + (raw[i] - '0');
      if (val > INT_MAX) return std::nullopt;
      ++i;
    }
    if (part < 3) out[size_t(part)] = static_cast<int>(val);
    else out[4] = static_cast<int>(val);
    if (i < end && raw[i] == '.') ++i;
    else break;
  }

  if (i < end) {
    std::string rest = raw.substr(i, end - i);
    for (char& c : rest) {
      if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    size_t pos = 0;
    while (pos <= rest.size()) {
      const size_t dash = rest.find('-', pos);
      const std::string token = rest.substr(pos, dash == std::string::npos ? std::string::npos : dash - pos);
      if (!token.empty()) {
        if (const auto rc = ParsePrefixedInt(token, "rc")) {
          out[3] = *rc;
        } else if (const auto zh = ParsePrefixedInt(token, "zh")) {
          out[4] = *zh;
        } else if (const auto cn = ParsePrefixedInt(token, "cn")) {
          out[4] = *cn;
        } else if (const auto r = ParsePrefixedInt(token, "r")) {
          out[4] = *r;
        }
      }
      if (dash == std::string::npos) break;
      pos = dash + 1;
    }
  }
  return out;
}

json BuildInstallerStatusJson(const std::string& customRoot = {}) {
  openhouse::installer::SteamVR svr = customRoot.empty()
      ? openhouse::installer::FindSteamVR()
      : openhouse::installer::SteamVR{openhouse::installer::Path(customRoot), true};
  const bool validFolder = !svr.root.empty() && openhouse::installer::IsSteamVRFolder(svr.root);
  const auto st = validFolder
      ? openhouse::installer::ReadStatus(svr.root)
      : openhouse::installer::DriverStatus{};
  std::error_code ec;
  const fs::path dataDir = openhouse::installer::DataDirectory();
  const bool replaced = !st.openhouse && st.driverFound &&
                        (st.backup || fs::exists(dataDir / "package", ec) || fs::exists(dataDir / "xjbhouse.vrmanifest", ec));
  const auto pkgVer = ParseSemver(lh::kVersion);
  const auto instVer = ParseSemver(st.version);
  const bool driverOutdated = st.openhouse &&
      (st.version.empty() || (pkgVer.has_value() && (!instVer.has_value() || *instVer < *pkgVer)));
  return json{
    {"product", lh::kProductDisplayName},
    {"version", lh::kVersion},
    {"steamvrRoot", openhouse::installer::Utf8(svr.root)},
    {"steamvrSaved", svr.saved},
    {"steamvrValid", validFolder},
    {"driverFound", st.driverFound},
    {"installed", st.openhouse},
    {"installedVersion", st.version},
    {"driverOutdated", driverOutdated},
    {"buildTime", st.buildTime},
    {"hasStockBackup", st.backup},
    {"replaced", replaced},
    {"packageHasDriver", openhouse::installer::PackageHasDriver()},
    {"deviceAccessInstalled", openhouse::installer::DeviceAccessInstalled()},
    {"runningRuntimes", openhouse::installer::RunningRuntimes()},
    {"dataDir", lh::platform::DataDirectory()}
  };
}

// ---- External OpenVR-SpaceCalibrator (01spacecalibrator) Detection & Toggle ----
std::string ToLowerAscii(std::string s) {
  for (char& c : s) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return s;
}

bool ReadBoolField(const json& obj, const char* key, bool defaultVal) {
  const auto it = obj.find(key);
  if (it == obj.end()) return defaultVal;
  if (it->is_boolean()) return it->get<bool>();
  if (it->is_number_integer()) return it->get<int>() != 0;
  if (it->is_string()) {
    const std::string s = ToLowerAscii(it->get<std::string>());
    if (s == "true" || s == "1") return true;
    if (s == "false" || s == "0") return false;
  }
  return defaultVal;
}

bool IsSpaceCalibProcessName(const std::string& lowerName) {
  return lowerName == "spacecalibrator" ||
         lowerName == "spacecalibrator.exe" ||
         lowerName == "openvr-spacecalibrator" ||
         lowerName == "openvr-spacecalibrator.exe" ||
         lowerName == "openvrspacecalibrator" ||
         lowerName == "openvrspacecalibrator.exe" ||
         lowerName == "openvr-spacecal" ||
         lowerName == "openvrspacecali";
}

bool IsSpaceCalibProcessRunning() {
#ifdef _WIN32
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return false;
  PROCESSENTRY32W entry{};
  entry.dwSize = sizeof(entry);
  bool found = false;
  for (BOOL ok = Process32FirstW(snap, &entry); ok; ok = Process32NextW(snap, &entry)) {
    const std::string exeName = ToLowerAscii(lh::platform::ToUtf8(entry.szExeFile));
    if (IsSpaceCalibProcessName(exeName)) {
      found = true;
      break;
    }
  }
  CloseHandle(snap);
  return found;
#else
  std::error_code ec;
  for (const auto& entry : fs::directory_iterator("/proc", fs::directory_options::skip_permission_denied, ec)) {
    const std::string pidStr = openhouse::installer::Utf8(entry.path().filename());
    if (pidStr.empty() || !std::all_of(pidStr.begin(), pidStr.end(), [](char c) { return c >= '0' && c <= '9'; })) {
      continue;
    }
    std::error_code symEc;
    const fs::path exe = fs::read_symlink(entry.path() / "exe", symEc);
    if (!symEc && !exe.empty()) {
      if (IsSpaceCalibProcessName(ToLowerAscii(openhouse::installer::Utf8(exe.filename())))) return true;
    }
    std::string comm;
    if (openhouse::installer::ReadFile(entry.path() / "comm", &comm)) {
      while (!comm.empty() && (comm.back() == '\n' || comm.back() == '\r' || comm.back() == ' ' || comm.back() == '\0')) {
        comm.pop_back();
      }
      if (IsSpaceCalibProcessName(ToLowerAscii(comm))) return true;
    }
    std::string cmdline;
    if (openhouse::installer::ReadFile(entry.path() / "cmdline", &cmdline) && !cmdline.empty()) {
      const size_t nul = cmdline.find('\0');
      const std::string arg0 = nul == std::string::npos ? cmdline : cmdline.substr(0, nul);
      const size_t sep = arg0.find_last_of("/\\");
      const std::string base = sep == std::string::npos ? arg0 : arg0.substr(sep + 1);
      if (IsSpaceCalibProcessName(ToLowerAscii(base))) return true;
    }
  }
  return false;
#endif
}

bool IsVrserverProcessRunning() {
  if (lh::platform::VrserverRunning()) return true;
  for (const auto& name : openhouse::installer::RunningRuntimes()) {
    const std::string lower = ToLowerAscii(name);
    if (lower == "vrserver" || lower == "vrserver.exe") return true;
  }
  return false;
}

json ReadOpenVRPathsJson() {
  const std::string vrpathUtf8 = lh::platform::OpenVRPathsFile();
  if (vrpathUtf8.empty()) return json::object();
  std::string text;
  if (!openhouse::installer::ReadFile(openhouse::installer::Path(vrpathUtf8), &text)) return json::object();
  json parsed = json::parse(text, nullptr, false);
  return parsed.is_object() ? std::move(parsed) : json::object();
}

fs::path ResolveSteamConfigDir(const json& params, const json& vrpaths) {
  std::error_code ec;
  const auto cfgIt = vrpaths.find("config");
  if (cfgIt != vrpaths.end() && cfgIt->is_array()) {
    for (const auto& item : *cfgIt) {
      if (!item.is_string()) continue;
      const fs::path p = openhouse::installer::Path(item.get<std::string>());
      if (!p.empty() && fs::exists(p / "steamvr.vrsettings", ec)) return p;
    }
    for (const auto& item : *cfgIt) {
      if (!item.is_string()) continue;
      const fs::path p = openhouse::installer::Path(item.get<std::string>());
      if (!p.empty() && fs::is_directory(p, ec)) return p;
    }
  }

  const fs::path steamvr = ResolveSteamVR(params);
  if (!steamvr.empty()) {
    const fs::path candidate = steamvr.parent_path().parent_path().parent_path() / "config";
    if (fs::exists(candidate / "steamvr.vrsettings", ec) || fs::is_directory(candidate, ec)) {
      return candidate;
    }
  }

  const std::string steamRoot = lh::platform::SteamRoot();
  if (!steamRoot.empty()) {
    const fs::path candidate = openhouse::installer::Path(steamRoot) / "config";
    if (fs::exists(candidate / "steamvr.vrsettings", ec) || fs::is_directory(candidate, ec)) {
      return candidate;
    }
  }

  if (cfgIt != vrpaths.end() && cfgIt->is_array() && !cfgIt->empty() && (*cfgIt)[0].is_string()) {
    return openhouse::installer::Path((*cfgIt)[0].get<std::string>());
  }
  if (!steamvr.empty()) {
    return steamvr.parent_path().parent_path().parent_path() / "config";
  }
  return {};
}

struct ExternalSpaceCalibDriverInfo {
  bool installed = false;
  std::string driverPath;
};

ExternalSpaceCalibDriverInfo DetectExternalSpaceCalibDriver(const json& params, const json& vrpaths) {
  ExternalSpaceCalibDriverInfo info;
  std::error_code ec;

  const auto extIt = vrpaths.find("external_drivers");
  if (extIt != vrpaths.end() && extIt->is_array()) {
    for (const auto& entry : *extIt) {
      if (!entry.is_string()) continue;
      const std::string raw = entry.get<std::string>();
      if (ToLowerAscii(raw).find("spacecalibrator") == std::string::npos) continue;
      const fs::path p = openhouse::installer::Path(raw);
      if (!p.empty() && fs::is_directory(p, ec)) {
        info.installed = true;
        info.driverPath = openhouse::installer::Utf8(p);
        break;
      }
    }
  }

  fs::path steamvr = ResolveSteamVR(params);
  if (steamvr.empty() && vrpaths.contains("runtime") && vrpaths["runtime"].is_array()) {
    for (const auto& r : vrpaths["runtime"]) {
      if (!r.is_string()) continue;
      const fs::path candidate = openhouse::installer::Path(r.get<std::string>());
      if (!candidate.empty() && fs::is_directory(candidate / "drivers", ec)) {
        steamvr = candidate;
        break;
      }
    }
  }

  if (!steamvr.empty()) {
    const fs::path builtinDir = steamvr / "drivers" / "01spacecalibrator";
    if (fs::is_directory(builtinDir, ec)) {
      info.installed = true;
      if (info.driverPath.empty()) {
        info.driverPath = openhouse::installer::Utf8(builtinDir);
      }
    }
  }

  return info;
}

fs::path ExternalSpaceCalibMarkerFile() {
  return openhouse::installer::DataDirectory() / "external_spacecalib.json";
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

}  // namespace

extern "C" {

XJB_BRIDGE_API const char* xjb_bridge_version(void) {
  return lh::kVersion;
}

XJB_BRIDGE_API void xjb_bridge_free(char* ptr) {
  std::free(ptr);
}

XJB_BRIDGE_API void xjb_bridge_shutdown(void) {
  g_job.Join();
  {
    std::lock_guard lock(g_dongleMutex);
    g_dongleManager.reset();
  }
  openhouse::installer::ReleaseAllDeviceHandles();
}

#ifdef XJB_HAVE_OPENVR
namespace {
std::mutex g_vrMutex;
bool g_vrActive = false;
vr::VROverlayHandle_t g_vrMain = vr::k_ulOverlayHandleInvalid;
vr::VROverlayHandle_t g_vrThumb = vr::k_ulOverlayHandleInvalid;
int g_vrWidth = 1440;
int g_vrHeight = 900;
}  // namespace
#endif

XJB_BRIDGE_API int xjb_vr_overlay_start(const char* key, const char* name, int width, int height, float width_meters) {
#ifdef XJB_HAVE_OPENVR
  std::lock_guard lock(g_vrMutex);
  if (g_vrActive) return 1;
  vr::EVRInitError err = vr::VRInitError_None;
  vr::VR_Init(&err, vr::VRApplication_Overlay);
  if (err != vr::VRInitError_None) return 0;
  vr::IVROverlay* ov = vr::VROverlay();
  if (!ov || ov->CreateDashboardOverlay(key ? key : "xjbhouse.overlay", name ? name : "XJBHouse", &g_vrMain, &g_vrThumb) != vr::VROverlayError_None) {
    vr::VR_Shutdown();
    return 0;
  }
  g_vrWidth = width > 0 ? width : 1440;
  g_vrHeight = height > 0 ? height : 900;
  ov->SetOverlayWidthInMeters(g_vrMain, width_meters > 0.5f ? width_meters : 2.55f);
  ov->SetOverlayInputMethod(g_vrMain, vr::VROverlayInputMethod_Mouse);
  ov->SetOverlayFlag(g_vrMain, vr::VROverlayFlags_SendVRSmoothScrollEvents, true);
  const vr::HmdVector2_t mouseScale{float(g_vrWidth), float(g_vrHeight)};
  ov->SetOverlayMouseScale(g_vrMain, &mouseScale);
  ov->SetOverlayRaw(g_vrThumb,
                    const_cast<uint8_t*>(xjb::logo::kXjbLogoRgba),
                    static_cast<uint32_t>(xjb::logo::kXjbLogoSize),
                    static_cast<uint32_t>(xjb::logo::kXjbLogoSize),
                    4);
  g_vrActive = true;
  return 1;
#else
  (void)key; (void)name; (void)width; (void)height; (void)width_meters;
  return 0;
#endif
}

XJB_BRIDGE_API char* xjb_vr_overlay_poll(void) {
#ifdef XJB_HAVE_OPENVR
  std::lock_guard lock(g_vrMutex);
  if (!g_vrActive) return AllocJson(json{{"active", false}, {"visible", false}, {"quit", false}, {"events", json::array()}});
  bool quit = false;
  vr::VREvent_t ev{};
  while (vr::VRSystem() && vr::VRSystem()->PollNextEvent(&ev, sizeof ev)) {
    if (ev.eventType == vr::VREvent_Quit) {
      vr::VRSystem()->AcknowledgeQuit_Exiting();
      quit = true;
    }
  }
  vr::IVROverlay* ov = vr::VROverlay();
  json events = json::array();
  if (ov) {
    while (ov->PollNextOverlayEvent(g_vrMain, &ev, sizeof ev)) {
      const float mx = std::clamp(ev.data.mouse.x, 0.0f, float(std::max(1, g_vrWidth)) - 0.01f);
      const float my = std::clamp(float(g_vrHeight) - ev.data.mouse.y, 0.0f, float(std::max(1, g_vrHeight)) - 0.01f);
      switch (ev.eventType) {
        case vr::VREvent_MouseMove:
          events.push_back({{"kind", "move"}, {"x", mx}, {"y", my}});
          break;
        case vr::VREvent_MouseButtonDown:
        case vr::VREvent_MouseButtonUp:
          events.push_back({
            {"kind", ev.eventType == vr::VREvent_MouseButtonDown ? "down" : "up"},
            {"x", mx},
            {"y", my},
            {"button", ev.data.mouse.button == vr::VRMouseButton_Right ? 2 : (ev.data.mouse.button == vr::VRMouseButton_Middle ? 1 : 0)}
          });
          break;
        case vr::VREvent_ScrollSmooth:
          events.push_back({{"kind", "scroll"}, {"dx", ev.data.scroll.xdelta}, {"dy", ev.data.scroll.ydelta}});
          break;
        case vr::VREvent_FocusLeave:
          events.push_back({{"kind", "leave"}});
          break;
        case vr::VREvent_KeyboardDone: {
          char text[1024]{};
          ov->GetKeyboardText(text, sizeof(text) - 1);
          events.push_back({{"kind", "key_done"}, {"text", std::string(text)}, {"user", ev.data.keyboard.uUserValue}});
          break;
        }
        default:
          break;
      }
    }
  }
  const bool visible = ov && ov->IsOverlayVisible(g_vrMain);
  return AllocJson(json{{"active", true}, {"visible", visible}, {"quit", quit}, {"width", g_vrWidth}, {"height", g_vrHeight}, {"events", std::move(events)}});
#else
  return AllocJson(json{{"active", false}, {"visible", false}, {"quit", false}, {"events", json::array()}});
#endif
}

XJB_BRIDGE_API int xjb_vr_overlay_submit_d3d11(void* d3d11_texture) {
#ifdef XJB_HAVE_OPENVR
  std::lock_guard lock(g_vrMutex);
  if (!g_vrActive || !d3d11_texture) return 0;
  vr::IVROverlay* ov = vr::VROverlay();
  if (!ov) return 0;
  vr::Texture_t tex{d3d11_texture, vr::TextureType_DirectX, vr::ColorSpace_Auto};
  return ov->SetOverlayTexture(g_vrMain, &tex) == vr::VROverlayError_None ? 1 : 0;
#else
  (void)d3d11_texture;
  return 0;
#endif
}

XJB_BRIDGE_API int xjb_vr_overlay_submit_rgba(const unsigned char* rgba, unsigned int width, unsigned int height) {
#ifdef XJB_HAVE_OPENVR
  std::lock_guard lock(g_vrMutex);
  if (!g_vrActive || !rgba || !width || !height) return 0;
  vr::IVROverlay* ov = vr::VROverlay();
  if (!ov) return 0;
  return ov->SetOverlayRaw(g_vrMain, const_cast<unsigned char*>(rgba), width, height, 4) == vr::VROverlayError_None ? 1 : 0;
#else
  (void)rgba; (void)width; (void)height;
  return 0;
#endif
}

XJB_BRIDGE_API int xjb_vr_overlay_show_keyboard(const char* description, const char* existing_text, unsigned long long user_value) {
#ifdef XJB_HAVE_OPENVR
  std::lock_guard lock(g_vrMutex);
  if (!g_vrActive) return 0;
  vr::IVROverlay* ov = vr::VROverlay();
  if (!ov) return 0;
  return ov->ShowKeyboardForOverlay(g_vrMain, vr::k_EGamepadTextInputModeNormal, vr::k_EGamepadTextInputLineModeSingleLine,
                                    vr::KeyboardFlag_Modal, description ? description : "XJBHouse", 256,
                                    existing_text ? existing_text : "", user_value) == vr::VROverlayError_None ? 1 : 0;
#else
  (void)description; (void)existing_text; (void)user_value;
  return 0;
#endif
}

XJB_BRIDGE_API int xjb_vr_notify(const char* text, int persistent) {
#ifdef XJB_HAVE_OPENVR
  std::lock_guard lock(g_vrMutex);
  if (!g_vrActive || g_vrMain == vr::k_ulOverlayHandleInvalid || !text || !*text) return 0;
  vr::IVRNotifications* n = vr::VRNotifications();
  if (!n) return 0;
  vr::NotificationBitmap_t logo{};
  logo.m_pImageData = const_cast<uint8_t*>(xjb::logo::kXjbLogoRgba);
  logo.m_nWidth = xjb::logo::kXjbLogoSize;
  logo.m_nHeight = xjb::logo::kXjbLogoSize;
  logo.m_nBytesPerPixel = 4;
  vr::VRNotificationId id = 0;
  return n->CreateNotification(
             g_vrMain, 0,
             persistent ? vr::EVRNotificationType_Persistent : vr::EVRNotificationType_Transient,
             text, vr::EVRNotificationStyle_Application, &logo, &id) == vr::VRNotificationError_OK
             ? 1
             : 0;
#else
  (void)text; (void)persistent;
  return 0;
#endif
}

XJB_BRIDGE_API void xjb_vr_overlay_stop(void) {
#ifdef XJB_HAVE_OPENVR
  std::lock_guard lock(g_vrMutex);
  if (!g_vrActive) return;
  g_vrActive = false;
  g_vrMain = vr::k_ulOverlayHandleInvalid;
  g_vrThumb = vr::k_ulOverlayHandleInvalid;
  vr::VR_Shutdown();
#endif
}

XJB_BRIDGE_API char* xjb_bridge_call(const char* methodRaw, const char* paramsRaw) {
  if (!methodRaw) return Err("method is null");
  const std::string method(methodRaw);
  json params = json::object();
  if (paramsRaw && *paramsRaw) {
    params = json::parse(paramsRaw, nullptr, false);
    if (!params.is_object()) params = json::object();
  }

  try {
    // ---- Job Polling ----
    if (method == "job.status") {
      return Ok(g_job.Snapshot());
    }
    if (method == "job.reset") {
      g_job.Reset();
      return Ok(g_job.Snapshot());
    }

    // ---- Running Runtimes (Steam / SteamVR) ----
    if (method == "runtimes.list") {
      return Ok({{"running", openhouse::installer::RunningRuntimes()}});
    }
    if (method == "runtimes.close") {
      const bool closed = openhouse::installer::CloseRuntimes();
      const auto still = openhouse::installer::RunningRuntimes();
      if (!closed && !still.empty()) {
        return Err("部分进程未能自动关闭，请手动退出 Steam 与 SteamVR");
      }
      return Ok({{"closed", true}, {"running", still}});
    }

    // ---- Installer & SteamVR Folder ----
    if (method == "installer.status") {
      return Ok(BuildInstallerStatusJson(params.value("steamvr", std::string{})));
    }

    if (method == "installer.pick_steamvr") {
      const std::string picked = openhouse::installer::PickFolder("选择 SteamVR 安装目录");
      if (picked.empty()) return Ok({{"cancelled", true}});
      fs::path chosen = openhouse::installer::Path(picked);
      for (const fs::path& c : {chosen, chosen / "SteamVR", chosen / "common" / "SteamVR", chosen / "steamapps" / "common" / "SteamVR"}) {
        if (openhouse::installer::IsSteamVRFolder(c)) {
          chosen = c;
          break;
        }
      }
      if (!openhouse::installer::IsSteamVRFolder(chosen)) {
        return Err("所选目录不是有效的 SteamVR 安装目录 (未找到 drivers/lighthouse)");
      }
      openhouse::installer::RememberSteamVR(chosen);
      return Ok(BuildInstallerStatusJson(openhouse::installer::Utf8(chosen)));
    }

    if (method == "installer.set_steamvr") {
      fs::path chosen = openhouse::installer::Path(params.value("steamvr", std::string{}));
      for (const fs::path& c : {chosen, chosen / "SteamVR", chosen / "common" / "SteamVR", chosen / "steamapps" / "common" / "SteamVR"}) {
        if (openhouse::installer::IsSteamVRFolder(c)) {
          chosen = c;
          break;
        }
      }
      if (!openhouse::installer::IsSteamVRFolder(chosen)) {
        return Err("该路径不是有效的 SteamVR 安装目录");
      }
      openhouse::installer::RememberSteamVR(chosen);
      return Ok(BuildInstallerStatusJson(openhouse::installer::Utf8(chosen)));
    }

    if (method == "installer.install") {
      const auto running = openhouse::installer::RunningRuntimes();
      if (!running.empty() && !params.value("force", false)) {
        std::string names;
        for (const auto& r : running) names += (names.empty() ? "" : ", ") + r;
        return Err("请先关闭正在运行的进程后再安装: " + names);
      }
      const fs::path root = ResolveSteamVR(params);
      if (root.empty() || !openhouse::installer::IsSteamVRFolder(root)) {
        return Err("未找到有效的 SteamVR 安装目录，请先选择目录");
      }
      std::vector<std::string> logs;
      openhouse::installer::InstallOptions opts;
      openhouse::installer::InstallDriver(root, opts, [&](const std::string& l) { logs.push_back(l); });
      openhouse::installer::RememberSteamVR(root);
      return Ok({{"logs", logs}, {"status", BuildInstallerStatusJson(openhouse::installer::Utf8(root))}});
    }

    if (method == "installer.uninstall") {
      const auto running = openhouse::installer::RunningRuntimes();
      if (!running.empty() && !params.value("force", false)) {
        std::string names;
        for (const auto& r : running) names += (names.empty() ? "" : ", ") + r;
        return Err("请先关闭正在运行的进程后再卸载: " + names);
      }
      const fs::path root = ResolveSteamVR(params);
      if (root.empty() || !openhouse::installer::IsSteamVRFolder(root)) {
        return Err("未找到有效的 SteamVR 安装目录");
      }
      std::vector<std::string> logs;
      openhouse::installer::UninstallDriver(root, [&](const std::string& l) { logs.push_back(l); });
      return Ok({{"logs", logs}, {"status", BuildInstallerStatusJson(openhouse::installer::Utf8(root))}});
    }

    // ---- Doorman Dongle Live USB HID Control ----
    if (method == "dongles.set_active") {
      const bool active = params.value("active", true);
      std::lock_guard lock(g_dongleMutex);
      auto& mgr = EnsureDongleManager();
      mgr.SetPaused(!active);
      if (!active) {
        mgr.Poll(openhouse::dongle::Now());
      }
      return Ok({{"active", active}});
    }

    if (method == "dongles.snapshot") {
      std::lock_guard lock(g_dongleMutex);
      auto& mgr = EnsureDongleManager();
      if (!g_job.Running() && params.value("ensureActive", true)) {
        mgr.SetPaused(false);
      }
      mgr.Poll(openhouse::dongle::Now());
      json list = json::array();
      for (const auto& d : mgr.Dongles()) {
        list.push_back(SerializeDongleState(d->Snapshot()));
      }
      const auto policy = lh::doorman_channels::LoadPolicyFromSettings();
      return Ok({
        {"dongles", list},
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
      return RunDongleAction(serial, [=](auto d, auto done) { d->Pair(seconds, slot, std::move(done)); });
    }

    if (method == "dongles.stop_pair") {
      const std::string serial = params.value("serial", std::string{});
      return RunDongleAction(serial, [](auto d, auto done) { d->StopPairing(std::move(done)); });
    }

    if (method == "dongles.forget") {
      const std::string serial = params.value("serial", std::string{});
      const int slot = params.value("slot", -1);
      return RunDongleAction(serial, [=](auto d, auto done) { d->Forget(slot, std::move(done)); });
    }

    if (method == "dongles.power_off") {
      const std::string serial = params.value("serial", std::string{});
      const int slot = params.value("slot", 0);
      return RunDongleAction(serial, [=](auto d, auto done) { d->PowerOff(slot, std::move(done)); });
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
      const std::string serial = params.value("serial", std::string{});
      const int passes = std::clamp(params.value("passes", 2), 1, 12);
      return RunDongleAction(serial, [=](auto d, auto done) { d->Scan(std::move(done), passes); }, passes >= 6 ? 30 : 15);
    }

    if (method == "dongles.set_home_mask") {
      const std::string serial = params.value("serial", std::string{});
      const uint16_t mask = static_cast<uint16_t>(params.value("mask", 0xFFFF));
      const bool save = params.value("save", false);
      if (lh::doorman_channels::Popcount16(mask) < lh::doorman_channels::kMinHomeChannels) {
        return Err("至少需要保留 5 个可用跳频信道");
      }
      if (save) {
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
      const std::string serial = params.value("serial", std::string{});
      const bool save = params.value("save", false);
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
      const std::string serial = params.value("serial", std::string{});
      const bool save = params.value("save", false);
      lh::DoormanChannelPolicy::HopTuning tuning;
      tuning.badPct = static_cast<uint8_t>(std::clamp(params.value("badPct", 8), 2, 25));
      const int rawMinOn = params.value("minOn", 0);
      tuning.minOn = rawMinOn <= 0 ? 0 : static_cast<uint8_t>(std::clamp(rawMinOn, 3, lh::doorman_channels::kHopCount));
      tuning.everywherePct = static_cast<uint8_t>(std::clamp(params.value("everywherePct", 20), 10, 50));
      tuning.lowerQuartile = params.value("lowerQuartile", false);
      tuning.lockManual = params.value("lockManual", false);

      if (save) {
        auto policy = lh::doorman_channels::LoadPolicyFromSettings();
        policy.tuning = tuning;
        lh::doorman_channels::SavePolicyToSettings(policy);
      }
      return RunDongleAction(serial, [=](auto d, auto done) { d->SetHopTuning(tuning, std::move(done), save); });
    }

    if (method == "dongles.commit_rf_flash") {
      const std::string serial = params.value("serial", std::string{});
      std::shared_ptr<openhouse::dongle::Dongle> d;
      {
        std::lock_guard lock(g_dongleMutex);
        EnsureDongleManager().SetPaused(false);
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
      const std::string serial = params.value("serial", std::string{});
      std::shared_ptr<openhouse::dongle::Dongle> d;
      {
        std::lock_guard lock(g_dongleMutex);
        EnsureDongleManager().SetPaused(false);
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
      const std::string serial = params.value("serial", std::string{});
      const int mode = params.value("mode", 3);
      return RunDongleAction(serial, [=](auto d, auto done) { d->SetTimingMode(mode, std::move(done)); });
    }

    if (method == "dongles.set_role") {
      const std::string serial = params.value("serial", std::string{});
      const int role = params.value("role", 0);
      const int satId = params.value("satId", 0);
      const uint32_t mainBase = static_cast<uint32_t>(std::strtoul(params.value("mainBase", std::string{"0"}).c_str(), nullptr, 16));
      return RunDongleAction(serial, [=](auto d, auto done) { d->SetRole(role, satId, mainBase, std::move(done)); });
    }

    if (method == "dongles.set_repeaters") {
      const std::string serial = params.value("serial", std::string{});
      const uint8_t mask = static_cast<uint8_t>(params.value("mask", 0));
      const bool save = params.value("save", true);
      return RunDongleAction(serial, [=](auto d, auto done) { d->SetRepeaters(mask, save, std::move(done)); });
    }

    if (method == "dongles.reset") {
      const std::string serial = params.value("serial", std::string{});
      return RunDongleAction(serial, [](auto d, auto done) { d->Reset(std::move(done)); });
    }

    if (method == "dongles.enter_bootloader") {
      const std::string serial = params.value("serial", std::string{});
      return RunDongleAction(serial, [](auto d, auto done) { d->EnterBootloader(std::move(done)); });
    }

    if (method == "dongles.diag_start") {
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

    // ---- Complete Firmware Targets Discovery & Real Flashing Pipelines ----
    if (method == "firmware.scan_all") {
      if (g_job.Running()) {
        return Err("固件刷写任务进行中，请稍候再扫描");
      }
      std::lock_guard scanLock(g_scanMutex);
      PauseAllUsbForJob();
      const bool includeRadios = params.value("includeRadios", true);
      const fs::path steamvr = ResolveSteamVR(params);
      const uint16_t pkgDongleFw = lh::dongle_firmware::PackageVersion(DongleFwFolder());

      json boards = json::array();
      std::set<int> seenBoardIds;
      for (const auto& b : lh::doorman_boards::kBoards) {
        if (!seenBoardIds.insert(b.id).second) continue;
        boards.push_back({
          {"id", b.id},
          {"name", b.name},
          {"display", b.display},
          {"soc", b.soc},
          {"bootloader", b.bootloader},
          {"note", b.note},
          {"indexRadio", b.indexRadio},
          {"dfuByPads", b.dfuByPads}
        });
      }

      json bs = json::array();
      for (const auto& d : openhouse::installer::FindBaseStations()) {
        bs.push_back({{"name", d.name}, {"mount", openhouse::installer::Utf8(d.mount)}, {"device", d.device}});
      }

      json uf2 = json::array();
      for (const auto& d : openhouse::installer::FindUf2Drives()) {
        uf2.push_back({
          {"name", d.name},
          {"mount", openhouse::installer::Utf8(d.mount)},
          {"board", d.board},
          {"model", d.model},
          {"softDevice", d.softDevice}
        });
      }

      json dfuPorts = json::array();
      for (const auto& p : lh::dfu::FindBootloaderPorts()) dfuPorts.push_back(p);

      json dongles = json::array();
      for (const auto& d : openhouse::installer::FindDoormanDongles()) {
        const auto* b = d.Board();
        const bool needsFw = pkgDongleFw != 0 && d.firmware != pkgDongleFw;
        dongles.push_back({
          {"serial", d.serial},
          {"label", DongleLabel(d)},
          {"firmware", d.firmware},
          {"boardId", d.board},
          {"boardName", b ? b->display : "Doorman"},
          {"bootloader", b ? b->bootloader : "uf2"},
          {"bank", d.bank},
          {"banked", d.Banked()},
          {"nordicDfu", d.NordicDfu()},
          {"indexRadio", d.IndexRadio()},
          {"slots", d.slots},
          {"needsUpdate", needsFw}
        });
      }

      const auto idxRadios = openhouse::installer::FindIndexRadios();
      json idxBoot = json::array();
      for (const auto& vp : lh::dfu::FindValveBootloaders()) {
        idxBoot.push_back({{"port", vp.port}, {"serial", vp.serial}});
      }

      json wired = json::array();
      json wireless = json::array();
      if (includeRadios) {
        const uint32_t pkgRadioNewer = openhouse::installer::OurRadioVersion(openhouse::installer::RadioFamily::Newer);
        const uint32_t pkgRadio10 = openhouse::installer::OurRadioVersion(openhouse::installer::RadioFamily::Tracker10);

        for (const auto& d : openhouse::installer::FindWiredDevices()) {
          const fs::path ourImg = openhouse::installer::OurRadioImage(d.model.family);
          const fs::path stkImg = steamvr.empty() ? fs::path{} : openhouse::installer::StockRadioImage(steamvr, d.model.hwid);
          wired.push_back({
            {"serial", d.serial},
            {"pid", d.pid},
            {"hwid", d.model.hwid},
            {"modelName", d.model.name},
            {"known", d.model.known},
            {"family", d.model.family == openhouse::installer::RadioFamily::Newer ? "newer" : (d.model.family == openhouse::installer::RadioFamily::Tracker10 ? "tracker10" : "unsupported")},
            {"hasOurImage", !ourImg.empty() && fs::exists(ourImg)},
            {"hasStockImage", !stkImg.empty() && fs::exists(stkImg)}
          });
        }

        for (const auto& d : openhouse::installer::FindWirelessDevices()) {
          const fs::path ourImg = openhouse::installer::OurRadioImage(d.model.family);
          const fs::path stkImg = steamvr.empty() ? fs::path{} : openhouse::installer::StockRadioImage(steamvr, d.model.hwid);
          const bool isDm = openhouse::installer::IsDoormanRadio(d.radioVersion);
          const uint32_t targetVer = d.model.family == openhouse::installer::RadioFamily::Newer ? pkgRadioNewer : pkgRadio10;
          wireless.push_back({
            {"key", d.Key()},
            {"route", d.route == openhouse::installer::Route::Doorman ? "doorman" : "watchman"},
            {"dongle", d.dongle},
            {"slot", d.slot},
            {"serial", d.serial},
            {"hwid", d.model.hwid},
            {"modelName", d.model.name},
            {"known", d.model.known},
            {"family", RadioFamilyName(d.model.family)},
            {"radioVersion", d.radioVersion},
            {"isDoormanRadio", isDm},
            {"needsUpdate", isDm && targetVer != 0 && d.radioVersion < targetVer},
            {"hasOurImage", !ourImg.empty() && fs::exists(ourImg)},
            {"hasStockImage", !stkImg.empty() && fs::exists(stkImg)}
          });
        }
      }

      json stockModels = json::array();
      if (!steamvr.empty()) {
        const auto models = openhouse::installer::StockModels(steamvr);
        for (size_t i = 0; i < models.size(); ++i) {
          stockModels.push_back({
            {"index", int(i)},
            {"hwid", models[i].hwid},
            {"name", models[i].name}
          });
        }
      }

      return Ok({
        {"firmwareFolder", openhouse::installer::Utf8(openhouse::installer::FirmwareFolder())},
        {"packagedDongleVersion", pkgDongleFw},
        {"hasLhbsImage", !OurBaseStationImage().empty()},
        {"hasStockBaseImage", !steamvr.empty() && !StockBaseStationImage(steamvr).empty()},
        {"boards", boards},
        {"baseStations", bs},
        {"uf2Drives", uf2},
        {"dfuPorts", dfuPorts},
        {"doormanDongles", dongles},
        {"indexRadios", idxRadios},
        {"pickedIndexRadio", openhouse::installer::PickIndexRadio(idxRadios)},
        {"indexBootloaders", idxBoot},
        {"wiredDevices", wired},
        {"wirelessDevices", wireless},
        {"stockModels", stockModels}
      });
    }

    if (method == "firmware.flash_basestation") {
      if (g_job.Running()) return Err("当前已有另一个硬件刷写任务正在运行");
      const bool restore = params.value("restore", false);
      const std::string mount = params.value("driveMount", std::string{});
      const std::string expectedName = params.value("expectedName", std::string{});
      const fs::path steamvr = ResolveSteamVR(params);
      const fs::path imgPath = restore ? StockBaseStationImage(steamvr) : OurBaseStationImage();
      if (imgPath.empty()) return Err(restore ? "未在 SteamVR 目录中找到原厂 1.0 基站固件" : "未在 firmwares/basestation 中找到 lhbs 固件");

      std::string imgBytes;
      if (!openhouse::installer::ReadFile(imgPath, &imgBytes)) return Err("无法读取基站固件镜像文件");
      const std::string checkErr = openhouse::installer::CheckBaseStationImage(imgBytes);
      if (!checkErr.empty()) return Err("基站固件校验不通过: " + checkErr);

      openhouse::installer::Drive target;
      {
        std::lock_guard scanLock(g_scanMutex);
        PauseAllUsbForJob();
        const auto drives = openhouse::installer::FindBaseStations();
        if (drives.empty()) {
          return ErrDeviceMismatch({
            mount.empty() ? "1.0 基站 (CRP DISABLD)" : mount,
            expectedName.empty() ? "1.0 基站 (CRP DISABLD · 128 KiB)" : expectedName + " (CRP DISABLD)",
            "未检测到 CRP DISABLD 刷机盘",
            "写入前校验未检测到处于 CRP DISABLD 刷机模式的 1.0 基站，设备可能已断开或退出刷机模式。"
          });
        }
        bool matched = false;
        if (mount.empty()) {
          target = drives.front();
          matched = true;
        } else {
          for (const auto& d : drives) {
            if (openhouse::installer::Utf8(d.mount) == mount) {
              target = d;
              matched = true;
              break;
            }
          }
        }
        if (!matched) {
          std::string liveList;
          for (size_t i = 0; i < drives.size(); ++i) {
            if (i) liveList += ", ";
            liveList += drives[i].name + " (" + openhouse::installer::Utf8(drives[i].mount) + ")";
          }
          return ErrDeviceMismatch({
            mount,
            expectedName.empty() ? "1.0 基站 (" + mount + ")" : expectedName + " (" + mount + ")",
            liveList.empty() ? "未检测到目标盘符" : "当前仅检测到: " + liveList,
            "目标基站盘符 " + mount + " 已不存在或已发生变化，已拒绝自动改写其他盘符。"
          });
        }
      }

      if (!g_job.Start([target, imgBytes, restore](BackgroundJob& job) {
        job.Log(std::string(restore ? "正在还原原厂基站固件至 " : "正在刷入 lhbs 四基站固件至 ") + target.name);
        std::string current;
        if (openhouse::installer::ReadBaseStation(target, &current) && current.compare(0, imgBytes.size(), imgBytes) == 0) {
          openhouse::installer::Eject(target);
          job.Log("目标基站已是相同版本固件，无需重复写入");
          job.Status(1.0f, "固件一致，已弹出基站刷机盘");
          return true;
        }
        std::string err;
        if (!openhouse::installer::WriteBaseStation(target, imgBytes, &err, [&](float f) { job.Status(f, "正在按扇区直写基站闪存..."); })) {
          job.Fail(err);
          return false;
        }
        openhouse::installer::Eject(target);
        job.Log("基站闪存写入完成，请拔掉 USB 线并重新插拔基站电源");
        job.Status(1.0f, "基站固件写入完成");
        return true;
      })) {
        return Err("当前已有另一个硬件刷写任务正在运行");
      }
      return Ok(g_job.Snapshot());
    }

    if (method == "firmware.flash_dongle_uf2") {
      if (g_job.Running()) return Err("当前已有另一个刷写任务正在运行");
      const int board = params.value("board", 0);
      const std::string mount = params.value("driveMount", std::string{});
      const std::string expectedBoard = params.value("expectedBoard", std::string{});
      const std::string expectedModel = params.value("expectedModel", std::string{});
      const bool hasExpectedSd = params.contains("expectedSoftDevice") && params["expectedSoftDevice"].is_boolean();
      const bool expectedSd = hasExpectedSd ? params["expectedSoftDevice"].get<bool>() : false;

      openhouse::installer::Uf2Drive target;
      {
        std::lock_guard scanLock(g_scanMutex);
        PauseAllUsbForJob();
        const auto drives = openhouse::installer::FindUf2Drives();
        const auto* selectedMeta = lh::doorman_boards::Find(board, false);
        if (drives.empty()) {
          return ErrDeviceMismatch({
            mount.empty() ? "UF2 Bootloader 盘" : mount,
            FormatBoardLabel(selectedMeta, board),
            "未检测到 UF2 Bootloader 盘 (INFO_UF2.TXT)",
            "写入前未检测到目标 UF2 刷机盘，设备可能已拔出或重启。"
          });
        }
        bool matched = false;
        if (mount.empty()) {
          target = drives.front();
          matched = true;
        } else {
          for (const auto& d : drives) {
            if (openhouse::installer::Utf8(d.mount) == mount) {
              target = d;
              matched = true;
              break;
            }
          }
        }
        if (!matched) {
          std::string liveList;
          for (size_t i = 0; i < drives.size(); ++i) {
            if (i) liveList += ", ";
            liveList += FormatUf2Label(drives[i]) + " [" + openhouse::installer::Utf8(drives[i].mount) + "]";
          }
          return ErrDeviceMismatch({
            mount,
            FormatBoardLabel(selectedMeta, board),
            liveList.empty() ? "未检测到目标 UF2 盘" : liveList,
            "目标 UF2 刷机盘 " + mount + " 已不存在或盘符已变更，已拒绝写入其他盘符。"
          });
        }

        const auto* selectedBoard = lh::doorman_boards::Find(board, target.softDevice);
        if (!selectedBoard || std::strcmp(selectedBoard->bootloader, "uf2") != 0) {
          return ErrDeviceMismatch({
            openhouse::installer::Utf8(target.mount),
            FormatBoardLabel(selectedBoard, board),
            FormatUf2Label(target),
            "当前选中的接收器型号使用 " + BootloaderDisplay(selectedBoard ? selectedBoard->bootloader : nullptr) +
                " 方式，与实际接入的 UF2 刷机盘不匹配。"
          });
        }

        if ((!expectedBoard.empty() && target.board != expectedBoard) ||
            (!expectedModel.empty() && target.model != expectedModel) ||
            (hasExpectedSd && target.softDevice != expectedSd)) {
          std::string expectedDesc = expectedModel;
          if (!expectedBoard.empty()) {
            if (!expectedDesc.empty()) expectedDesc += " / ";
            expectedDesc += expectedBoard;
          }
          if (expectedDesc.empty()) expectedDesc = FormatBoardLabel(selectedBoard, board);
          return ErrDeviceMismatch({
            openhouse::installer::Utf8(target.mount),
            expectedDesc,
            FormatUf2Label(target),
            "写入前复检发现盘符 " + openhouse::installer::Utf8(target.mount) + " 的 INFO_UF2.TXT 设备标识与上次扫描结果不一致（可能已更换设备）。"
          });
        }

        const std::string liveSoc = InferUf2SocHint(target);
        if (!liveSoc.empty() && liveSoc != selectedBoard->soc) {
          return ErrDeviceMismatch({
            openhouse::installer::Utf8(target.mount),
            FormatBoardLabel(selectedBoard, board),
            FormatUf2Label(target) + " [识别芯片: " + liveSoc + "]",
            "UF2 刷机盘实际芯片为 " + liveSoc + "，与所选板型所需芯片 " + std::string(selectedBoard->soc) + " 不一致。"
          });
        }
      }

      if (!g_job.Start([target, board](BackgroundJob& job) { return DoFlashUf2(job, target, board); })) {
        return Err("当前已有另一个刷写任务正在运行");
      }
      return Ok(g_job.Snapshot());
    }

    if (method == "firmware.flash_dongle_dfu") {
      if (g_job.Running()) return Err("当前已有另一个刷写任务正在运行");
      const int board = params.value("board", 1);
      std::string port = params.value("port", std::string{});
      const auto* selectedBoard = lh::doorman_boards::Find(board, false);
      if (!selectedBoard || std::strcmp(selectedBoard->bootloader, "nordic_dfu") != 0) {
        return ErrDeviceMismatch({
          port.empty() ? "Nordic DFU 串口" : port,
          FormatBoardLabel(selectedBoard, board),
          port.empty() ? "Nordic DFU Bootloader 串口" : "Nordic DFU 串口 (" + port + ")",
          "当前选中的接收器型号使用 " + BootloaderDisplay(selectedBoard ? selectedBoard->bootloader : nullptr) +
              " 方式，与 Nordic DFU 串口设备不匹配。"
        });
      }

      {
        std::lock_guard scanLock(g_scanMutex);
        PauseAllUsbForJob();
        const auto ports = lh::dfu::FindBootloaderPorts();
        if (ports.empty()) {
          return ErrDeviceMismatch({
            port.empty() ? "Nordic DFU 串口" : port,
            FormatBoardLabel(selectedBoard, board),
            "未检测到 Nordic DFU Bootloader 串口",
            "写入前未检测到处于 Nordic DFU 模式的接收器串口，设备可能已断开或退出 DFU 模式。"
          });
        }
        if (port.empty()) {
          port = ports.front();
        } else if (std::find(ports.begin(), ports.end(), port) == ports.end()) {
          std::string livePorts;
          for (size_t i = 0; i < ports.size(); ++i) {
            if (i) livePorts += ", ";
            livePorts += ports[i];
          }
          return ErrDeviceMismatch({
            port,
            FormatBoardLabel(selectedBoard, board) + " (" + port + ")",
            "当前仅检测到端口: " + livePorts,
            "目标 DFU 串口 " + port + " 已断开或端口号发生变化，已拒绝向其他端口写入。"
          });
        }
      }

      if (!g_job.Start([port, board](BackgroundJob& job) { return DoFlashNordicDfu(job, port, board); })) {
        return Err("当前已有另一个刷写任务正在运行");
      }
      return Ok(g_job.Snapshot());
    }

    if (method == "firmware.flash_dongle_existing") {
      if (g_job.Running()) return Err("当前已有另一个刷写任务正在运行");
      const std::string serial = params.value("serial", std::string{});
      const bool updateRadios = params.value("updateRadios", true);
      const int expectedBoardId = params.value("expectedBoardId", -1);
      const std::string expectedBoardName = params.value("expectedBoardName", std::string{});
      const fs::path steamvr = ResolveSteamVR(params);

      openhouse::installer::DoormanDongleInfo targetDongle;
      {
        std::lock_guard scanLock(g_scanMutex);
        PauseAllUsbForJob();
        const auto dongles = openhouse::installer::FindDoormanDongles();
        auto it = std::find_if(dongles.begin(), dongles.end(), [&](const auto& d) { return serial.empty() || d.serial == serial; });
        if (it == dongles.end()) {
          return ErrDeviceMismatch({
            serial.empty() ? "Doorman 接收器" : serial,
            expectedBoardName.empty() ? "Doorman 接收器" : expectedBoardName,
            "未检测到该 Doorman 接收器（可能已拔出或进入刷机模式）",
            "写入前未检测到目标接收器 " + (serial.empty() ? std::string{} : serial) + "，请确认连接后刷新列表。"
          });
        }
        targetDongle = *it;
        if (expectedBoardId >= 0 && targetDongle.board != expectedBoardId) {
          const auto* expB = lh::doorman_boards::Find(expectedBoardId, false);
          return ErrDeviceMismatch({
            targetDongle.serial,
            expectedBoardName.empty() ? FormatBoardLabel(expB, expectedBoardId) : expectedBoardName,
            FormatBoardLabel(targetDongle.Board(), targetDongle.board),
            "写入前复检发现接收器板型与上次扫描结果不一致，已中止升级写入。"
          });
        }
      }

      if (!g_job.Start([targetDongle, updateRadios, steamvr](BackgroundJob& job) {
        const uint16_t packagedFw = lh::dongle_firmware::PackageVersion(DongleFwFolder());
        std::vector<std::pair<int, uint32_t>> updatedSlots;

        if (updateRadios) {
          const auto slots = openhouse::installer::ScanDongleSlots(targetDongle);
          for (const auto& s : slots) {
            if (!s.answered || !s.device.model.known || !openhouse::installer::IsDoormanRadio(s.device.radioVersion)) continue;
            const uint32_t ourVer = openhouse::installer::OurRadioVersion(s.device.model.family);
            if (!ourVer || s.device.radioVersion == ourVer) continue;
            openhouse::installer::RadioImage rImg;
            std::string err;
            if (!openhouse::installer::LoadRadioImage(openhouse::installer::OurRadioImage(s.device.model.family), &rImg, &err)) continue;
            job.Log("正在无线升级槽位 " + std::to_string(s.slot) + " (" + s.device.serial + ")...");
            if (openhouse::installer::FlashWireless(s.device, rImg, [&](float f, const std::string& st) {
                  job.Status(f * 0.45f, "无线升级槽位 " + std::to_string(s.slot) + ": " + st);
                }, &err)) {
              updatedSlots.emplace_back(s.slot, rImg.version);
              job.Log("槽位 " + std::to_string(s.slot) + " 无线电升级成功");
            } else {
              job.Log("槽位 " + std::to_string(s.slot) + " 无线升级未完成: " + err);
            }
          }
        }

        if (packagedFw != 0 && targetDongle.firmware == packagedFw) {
          job.Log("接收器本身已是最新固件版本");
          job.Status(1.0f, "升级完成");
          return true;
        }

        if (targetDongle.IndexRadio()) {
          std::string err;
          const fs::path img = IndexImageFile();
          const std::string pkg = openhouse::installer::IndexRadioPackage(openhouse::installer::Utf8(steamvr));
          if (!openhouse::installer::FlashIndexRadio("", [targetDongle] { return openhouse::installer::RebootToBootloader(targetDongle); },
                                                     openhouse::installer::Utf8(img), pkg,
                                                     [&](float p, const std::string& st) { job.Status(0.45f + p * 0.4f, st); }, &err)) {
            job.Fail(err);
            return false;
          }
          return VerifyDongleAfterFlash(job);
        }

        if (targetDongle.Banked()) {
          auto img = BankImageForDongle(targetDongle);
          if (img.size() < 1024) {
            job.Fail("未找到双分区升级固件包");
            return false;
          }
          std::string err;
          if (!openhouse::installer::BankUpdate(targetDongle, std::move(img),
                                                [&](float p) { job.Status(0.45f + p * 0.4f, "正在写入备用固件分区..."); }, &err)) {
            job.Fail(err);
            return false;
          }
          std::this_thread::sleep_for(std::chrono::milliseconds(1500));
          const bool ok = VerifyDongleAfterFlash(job);
          if (ok && !updatedSlots.empty()) {
            for (const auto& d : openhouse::installer::FindDoormanDongles()) {
              if (d.serial == targetDongle.serial) {
                for (const auto& [sl, ver] : updatedSlots) openhouse::installer::SetRememberedRadio(d.path, sl, ver);
              }
            }
          }
          return ok;
        }

        // Legacy unbanked dongle: reboot into UF2 or Nordic DFU bootloader
        const auto drivesBefore = openhouse::installer::FindUf2Drives();
        const auto portsBefore = lh::dfu::FindBootloaderPorts();
        job.Status(0.1f, "正在重启接收器进入 DFU/UF2 模式...");
        if (!openhouse::installer::RebootToBootloader(targetDongle)) {
          job.Fail("无法切换接收器至 Bootloader 模式");
          return false;
        }
        for (int i = 0; i < 150; ++i) {
          std::this_thread::sleep_for(std::chrono::milliseconds(100));
          if (targetDongle.NordicDfu()) {
            for (const auto& port : lh::dfu::FindBootloaderPorts()) {
              if (std::find(portsBefore.begin(), portsBefore.end(), port) == portsBefore.end()) {
                std::this_thread::sleep_for(std::chrono::milliseconds(500));
                return DoFlashNordicDfu(job, port, targetDongle.board);
              }
            }
          } else {
            for (const auto& drive : openhouse::installer::FindUf2Drives()) {
              if (std::none_of(drivesBefore.begin(), drivesBefore.end(), [&](const auto& b) { return b.mount == drive.mount; })) {
                return DoFlashUf2(job, drive, targetDongle.board);
              }
            }
          }
        }
        job.Fail("等待接收器进入 Bootloader 超时，请手动触发 RESET/DFU 后再刷");
        return false;
      })) {
        return Err("当前已有另一个刷写任务正在运行");
      }
      return Ok(g_job.Snapshot());
    }

    if (method == "firmware.flash_index_radio") {
      if (g_job.Running()) return Err("当前已有另一个刷写任务正在运行");
      const std::string serial = params.value("serial", std::string{});
      const bool restore = params.value("restore", false);
      const bool fromBootloader = params.value("fromBootloader", false);
      const fs::path steamvr = ResolveSteamVR(params);
      if (steamvr.empty()) return Err("未找到有效的 SteamVR 目录");
      const std::string pkg = openhouse::installer::IndexRadioPackage(openhouse::installer::Utf8(steamvr));
      const fs::path img = IndexImageFile();
      if (pkg.empty()) return Err("未找到 SteamVR Index 无线电基准固件包");
      if (!restore && img.empty()) return Err("未找到内置 Index Doorman 固件包");

      {
        std::lock_guard scanLock(g_scanMutex);
        PauseAllUsbForJob();
        if (fromBootloader) {
          const auto boots = lh::dfu::FindValveBootloaders();
          const bool found = std::any_of(boots.begin(), boots.end(), [&](const auto& p) {
            return serial.empty() || UpperAscii(p.serial) == UpperAscii(serial);
          });
          if (!found) {
            return ErrDeviceMismatch({
              serial.empty() ? "Valve Index Bootloader" : serial,
              "Valve Index Radio Bootloader (" + serial + ")",
              boots.empty() ? "未检测到 Valve Index Bootloader" : "当前仅检测到: " + boots.front().serial,
              "写入前未检测到目标 Valve Index Bootloader，设备可能已重启或断开。"
            });
          }
        } else {
          const auto radios = openhouse::installer::FindIndexRadios();
          const std::string livePicked = openhouse::installer::PickIndexRadio(radios);
          if (livePicked.empty() || (!serial.empty() && UpperAscii(livePicked) != UpperAscii(serial))) {
            return ErrDeviceMismatch({
              serial.empty() ? "Valve Index 头显无线电" : serial,
              "Valve Index 头显无线电 (" + (serial.empty() ? std::string("自动识别") : serial) + ")",
              livePicked.empty() ? "未检测到成对的 Valve Index 头显无线电" : "当前检测到: " + livePicked,
              "写入前校验发现当前接入的无线电与扫描到的 Valve Index 目标不一致，为防止误刷普通接收器已中止写入。"
            });
          }
        }
      }

      if (!g_job.Start([serial, restore, fromBootloader, pkg, img](BackgroundJob& job) {
        std::string err;
        auto enterFn = [serial, fromBootloader]() -> bool {
          if (fromBootloader) return true;
          return openhouse::installer::TriggerIndexRadioDfu(serial);
        };
        if (!openhouse::installer::FlashIndexRadio(serial, enterFn, restore ? std::string{} : openhouse::installer::Utf8(img), pkg,
                                                   [&](float f, const std::string& st) { job.Status(f * 0.85f, st); }, &err)) {
          job.Fail(err);
          return false;
        }
        if (!restore) return VerifyDongleAfterFlash(job);
        job.Status(1.0f, "Valve Index 原厂无线电固件已恢复");
        job.Log("Valve Index 无线电已恢复为原厂固件");
        return true;
      })) {
        return Err("当前已有另一个刷写任务正在运行");
      }
      return Ok(g_job.Snapshot());
    }

    if (method == "firmware.flash_wired") {
      if (g_job.Running()) return Err("当前已有另一个刷写任务正在运行");
      const bool restore = params.value("restore", false);
      const fs::path steamvr = ResolveSteamVR(params);
      if (steamvr.empty()) return Err("有线刷写需要使用 SteamVR 工具链，请先确认 SteamVR 目录");

      struct ExpectedWired {
        std::string serial;
        uint16_t pid = 0;
        uint32_t hwid = 0;
        std::string modelName;
        std::string family;
      };
      std::vector<ExpectedWired> expected;
      if (params.contains("expectedDevices") && params["expectedDevices"].is_array()) {
        for (const auto& item : params["expectedDevices"]) {
          if (!item.is_object()) continue;
          ExpectedWired e;
          e.serial = item.value("serial", std::string{});
          e.pid = static_cast<uint16_t>(item.value("pid", 0));
          e.hwid = item.value("hwid", uint32_t{0});
          e.modelName = item.value("modelName", std::string{});
          e.family = item.value("family", std::string{});
          if (!e.serial.empty()) expected.push_back(std::move(e));
        }
      } else if (params.contains("serials") && params["serials"].is_array()) {
        for (const auto& v : params["serials"]) {
          if (v.is_string() && !v.get<std::string>().empty()) {
            ExpectedWired e;
            e.serial = v.get<std::string>();
            expected.push_back(std::move(e));
          }
        }
      }

      std::vector<openhouse::installer::WiredDevice> chosen;
      {
        std::lock_guard scanLock(g_scanMutex);
        PauseAllUsbForJob();
        const auto liveDevices = openhouse::installer::FindWiredDevices();
        auto isWandPid = [](uint16_t p) { return p == 0x2011 || p == 0x2012; };
        auto pidsCollide = [&](uint16_t a, uint16_t b) {
          return a == b || (isWandPid(a) && isWandPid(b));
        };
        auto checkTracker10Collision = [&](const openhouse::installer::WiredDevice& live, const std::string& expDesc) -> char* {
          if (live.model.family != openhouse::installer::RadioFamily::Tracker10) return nullptr;
          int samePidCount = 0;
          for (const auto& other : liveDevices) {
            if (pidsCollide(other.pid, live.pid)) ++samePidCount;
          }
          if (samePidCount > 1) {
            const std::string pidLabel = isWandPid(live.pid) ? "0x2011/0x2012" : FormatHex16(live.pid);
            return ErrDeviceMismatch({
              live.serial,
              expDesc + "（仅允许单台接入）",
              "检测到 " + std::to_string(samePidCount) + " 台同系 PID (" + pidLabel + ") 设备同时接入",
              "该型号有线刷写工具按 USB VID/PID 选定设备而忽略序列号，同时接入多台会导致误刷，请仅保留 1 台后刷新重试。"
            });
          }
          return nullptr;
        };

        if (expected.empty()) {
          for (const auto& d : liveDevices) {
            if (!d.model.known) continue;
            if (char* collisionErr = checkTracker10Collision(d, d.model.name + " (" + FormatHex32(d.model.hwid) + ")")) {
              return collisionErr;
            }
            chosen.push_back(d);
          }
        } else {
          for (const auto& exp : expected) {
            auto it = std::find_if(liveDevices.begin(), liveDevices.end(), [&](const auto& d) { return d.serial == exp.serial; });
            const std::string expDesc =
                (exp.modelName.empty() ? std::string("已选有线设备") : exp.modelName) +
                (exp.hwid ? " (" + FormatHex32(exp.hwid) + ")" : "");
            if (it == liveDevices.end()) {
              std::string liveSummary;
              for (size_t i = 0; i < liveDevices.size(); ++i) {
                if (i) liveSummary += "；";
                liveSummary += liveDevices[i].model.name + " · " + liveDevices[i].serial;
              }
              return ErrDeviceMismatch({
                exp.serial,
                expDesc,
                liveSummary.empty() ? "未检测到该有线设备（已断开）" : "当前连接: " + liveSummary,
                "写入前未检测到原选中的有线设备 " + exp.serial + "，设备可能已拔出或更换为其他型号。"
              });
            }
            const auto& live = *it;
            const std::string liveFamily = RadioFamilyName(live.model.family);
            const std::string liveDesc = live.model.name + " (" + FormatHex32(live.model.hwid) + ")";
            if (!live.model.known ||
                (exp.hwid != 0 && live.model.hwid != exp.hwid) ||
                (exp.pid != 0 && live.pid != exp.pid) ||
                (!exp.family.empty() && liveFamily != exp.family) ||
                (!exp.modelName.empty() && live.model.name != exp.modelName)) {
              return ErrDeviceMismatch({
                exp.serial,
                expDesc,
                liveDesc,
                "写入前复检发现该 USB 设备的硬件型号与界面上次扫描记录不一致，已拒绝刷入固件。"
              });
            }
            if (char* collisionErr = checkTracker10Collision(live, expDesc)) {
              return collisionErr;
            }
            chosen.push_back(live);
          }
        }
      }
      if (chosen.empty()) return Err("未检测到可刷写的有线连接设备");

      if (!g_job.Start([chosen, steamvr, restore](BackgroundJob& job) {
        bool allOk = true;
        for (size_t i = 0; i < chosen.size(); ++i) {
          const auto& d = chosen[i];
          const fs::path img = restore
              ? openhouse::installer::StockRadioImage(steamvr, d.model.hwid)
              : openhouse::installer::OurRadioImage(d.model.family);
          if (img.empty()) {
            job.Log(d.serial + ": 未找到匹配的无线电固件文件");
            job.Fail(d.serial + ": 缺少固件镜像");
            allOk = false;
            continue;
          }
          std::string err;
          const bool ok = openhouse::installer::FlashWired(
              steamvr, d, img,
              [&](float f, const std::string& st) {
                const float overall = (float(i) + f) / float(chosen.size());
                job.Status(overall, d.serial + ": " + st);
              },
              &err);
          job.Log(d.model.name + " (" + d.serial + (ok ? "): 刷写成功" : "): 失败 - " + err));
          if (!ok) {
            job.Fail(d.serial + ": " + err);
            allOk = false;
          }
        }
        return allOk;
      })) {
        return Err("当前已有另一个刷写任务正在运行");
      }
      return Ok(g_job.Snapshot());
    }

    if (method == "firmware.flash_wireless") {
      if (g_job.Running()) return Err("当前已有另一个刷写任务正在运行");
      const bool restore = params.value("restore", false);
      const fs::path steamvr = ResolveSteamVR(params);
      if (restore && steamvr.empty()) return Err("还原原厂无线电固件需要指定 SteamVR 目录");
      const int stockIdx = params.value("stockModelIndex", -1);

      struct ExpectedWireless {
        std::string key;
        std::string route;
        std::string dongle;
        int slot = -1;
        std::string serial;
        uint32_t hwid = 0;
        std::string modelName;
        std::string family;
      };
      std::vector<ExpectedWireless> expected;
      if (params.contains("expectedDevices") && params["expectedDevices"].is_array()) {
        for (const auto& item : params["expectedDevices"]) {
          if (!item.is_object()) continue;
          ExpectedWireless e;
          e.key = item.value("key", std::string{});
          e.route = item.value("route", std::string{});
          e.dongle = item.value("dongle", std::string{});
          e.slot = item.value("slot", -1);
          e.serial = item.value("serial", std::string{});
          e.hwid = item.value("hwid", uint32_t{0});
          e.modelName = item.value("modelName", std::string{});
          e.family = item.value("family", std::string{});
          if (!e.key.empty()) expected.push_back(std::move(e));
        }
      } else if (params.contains("keys") && params["keys"].is_array()) {
        for (const auto& k : params["keys"]) {
          if (k.is_string() && !k.get<std::string>().empty()) {
            ExpectedWireless e;
            e.key = k.get<std::string>();
            expected.push_back(std::move(e));
          }
        }
      }

      std::vector<std::pair<openhouse::installer::WirelessDevice, fs::path>> chosen;
      {
        std::lock_guard scanLock(g_scanMutex);
        PauseAllUsbForJob();
        const auto allWireless = openhouse::installer::FindWirelessDevices();
        const auto stockModels = steamvr.empty() ? std::vector<openhouse::installer::StockModel>{} : openhouse::installer::StockModels(steamvr);

        auto pickImage = [&](const openhouse::installer::WirelessDevice& d) -> fs::path {
          if (!restore) return openhouse::installer::OurRadioImage(d.model.family);
          if (d.route == openhouse::installer::Route::Watchman || !openhouse::installer::IsDoormanRadio(d.model.hwid)) {
            return openhouse::installer::StockRadioImage(steamvr, d.model.hwid);
          }
          if (stockIdx >= 0 && size_t(stockIdx) < stockModels.size()) {
            return stockModels[size_t(stockIdx)].image;
          }
          return openhouse::installer::StockRadioImage(steamvr, d.model.hwid);
        };

        if (expected.empty()) {
          for (const auto& d : allWireless) {
            if (!d.model.known) continue;
            const fs::path img = pickImage(d);
            if (!img.empty()) chosen.emplace_back(d, img);
          }
        } else {
          for (const auto& exp : expected) {
            auto it = std::find_if(allWireless.begin(), allWireless.end(), [&](const auto& d) { return d.Key() == exp.key; });
            const std::string targetLabel = !exp.dongle.empty() && exp.slot >= 0
                ? exp.dongle + " · 槽位 " + std::to_string(exp.slot + 1)
                : (!exp.serial.empty() ? exp.serial : exp.key);
            const std::string expDesc =
                (exp.modelName.empty() ? std::string("已选无线设备") : exp.modelName) +
                (exp.hwid ? " (" + FormatHex32(exp.hwid) + ")" : "");
            if (it == allWireless.end()) {
              std::string actualDesc = "目标无线设备当前不在线或已断开";
              if (!exp.dongle.empty() && exp.slot >= 0) {
                auto sameSlot = std::find_if(allWireless.begin(), allWireless.end(), [&](const auto& d) {
                  return d.dongle == exp.dongle && d.slot == exp.slot;
                });
                if (sameSlot != allWireless.end()) {
                  actualDesc = sameSlot->model.name + " · " + sameSlot->serial + " (" + FormatHex32(sameSlot->model.hwid) + ")";
                }
              }
              return ErrDeviceMismatch({
                targetLabel,
                expDesc,
                actualDesc,
                "写入前未在原链路检测到目标无线设备（可能已关机、离线或该槽位设备已变更）。"
              });
            }
            const auto& live = *it;
            const std::string liveRoute = live.route == openhouse::installer::Route::Doorman ? "doorman" : "watchman";
            const std::string liveFamily = RadioFamilyName(live.model.family);
            const std::string liveDesc = live.model.name + " (" + FormatHex32(live.model.hwid) + ")";
            if (!live.model.known ||
                (!exp.route.empty() && liveRoute != exp.route) ||
                (exp.hwid != 0 && live.model.hwid != exp.hwid) ||
                (!exp.family.empty() && liveFamily != exp.family) ||
                (!exp.modelName.empty() && live.model.name != exp.modelName)) {
              return ErrDeviceMismatch({
                targetLabel,
                expDesc,
                liveDesc,
                "写入前复检发现该无线槽位实际在线的设备型号与界面上次扫描不一致，已拒绝空中写入。"
              });
            }
            const fs::path img = pickImage(live);
            if (img.empty()) {
              return Err("未找到与设备型号 " + live.model.name + " 匹配的无线电固件镜像");
            }
            chosen.emplace_back(live, img);
          }
        }
      }
      if (chosen.empty()) return Err("未找到匹配的在线无线设备或对应原厂固件");

      if (!g_job.Start([chosen](BackgroundJob& job) {
        bool allOk = true;
        for (size_t i = 0; i < chosen.size(); ++i) {
          const auto& [dev, file] = chosen[i];
          openhouse::installer::RadioImage rImg;
          std::string err;
          const bool ok = openhouse::installer::LoadRadioImage(file, &rImg, &err) &&
                          openhouse::installer::FlashWireless(
                              dev, rImg,
                              [&](float f, const std::string& st) {
                                job.Status((float(i) + f) / float(chosen.size()), dev.serial + ": " + st);
                              },
                              &err);
          job.Log(dev.model.name + " (" + dev.serial + (ok ? "): 无线刷写完成，设备已关机" : "): 失败 - " + err));
          if (!ok) {
            job.Fail(dev.serial + ": " + err);
            allOk = false;
          }
        }
        return allOk;
      })) {
        return Err("当前已有另一个刷写任务正在运行");
      }
      return Ok(g_job.Snapshot());
    }

    // ---- Device Type Converter (Controller <-> Tracker) ----
    if (method == "devicetype.scan") {
      if (g_job.Running()) return Err("当前已有另一个硬件任务正在运行");
      std::lock_guard scanLock(g_scanMutex);
      PauseAllUsbForJob();
      const fs::path steamvr = ResolveSteamVR(params);
      if (steamvr.empty()) return Err("未找到有效的 SteamVR 目录");
      json list = json::array();
      for (const auto& d : openhouse::installer::FindWiredDevices()) {
        if (d.serial.rfind("LHR-", 0) != 0) continue;
        std::string cfgText, err, kind = "unknown";
        if (openhouse::installer::ReadDeviceConfig(steamvr, d.serial, &cfgText, &err)) {
          kind = openhouse::installer::KindName(openhouse::installer::KindOf(json::parse(cfgText, nullptr, false)));
        }
        list.push_back({
          {"serial", d.serial},
          {"pid", d.pid},
          {"hwid", d.model.hwid},
          {"modelName", d.model.name},
          {"kind", kind},
          {"error", err}
        });
      }
      return Ok({
        {"devices", list},
        {"backupDir", openhouse::installer::Utf8(openhouse::installer::DeviceConfigBackups())}
      });
    }

    if (method == "devicetype.convert") {
      if (g_job.Running()) return Err("当前已有另一个硬件任务正在运行");
      const fs::path steamvr = ResolveSteamVR(params);
      if (steamvr.empty()) return Err("未找到有效的 SteamVR 目录");
      const std::string serial = params.value("serial", std::string{});
      const uint16_t pid = static_cast<uint16_t>(params.value("pid", 0));
      const uint32_t expectedHwid = params.value("expectedHwid", uint32_t{0});
      const std::string expectedModelName = params.value("expectedModelName", std::string{});
      const std::string toStr = params.value("to", std::string{"tracker"});
      const auto toKind = toStr == "controller"
          ? openhouse::installer::DeviceKind::Controller
          : openhouse::installer::DeviceKind::Tracker;

      {
        std::lock_guard scanLock(g_scanMutex);
        PauseAllUsbForJob();
        const auto liveDevices = openhouse::installer::FindWiredDevices();
        auto it = std::find_if(liveDevices.begin(), liveDevices.end(), [&](const auto& d) { return d.serial == serial; });
        const std::string expDesc =
            (expectedModelName.empty() ? std::string("目标 USB 设备") : expectedModelName) +
            (pid ? " (PID " + FormatHex16(pid) + ")" : "");
        if (it == liveDevices.end()) {
          return ErrDeviceMismatch({
            serial,
            expDesc,
            "未检测到该 USB 设备（可能已拔出或更换）",
            "写入设备配置前未检测到原设备 " + serial + "，请确认连接并刷新设备列表。"
          });
        }
        const auto& live = *it;
        const std::string liveDesc = live.model.name + " (PID " + FormatHex16(live.pid) + ", " + FormatHex32(live.model.hwid) + ")";
        if ((pid != 0 && live.pid != pid) ||
            (expectedHwid != 0 && live.model.hwid != expectedHwid) ||
            (!expectedModelName.empty() && live.model.name != expectedModelName)) {
          return ErrDeviceMismatch({
            serial,
            expDesc,
            liveDesc,
            "写入配置前复检发现当前接入的硬件型号与列表记录不一致，已拒绝修改设备配置。"
          });
        }
      }

      if (!g_job.Start([steamvr, serial, pid, toKind](BackgroundJob& job) {
        std::string err;
        job.Status(0.2f, "正在备份并转换设备配置 (" + serial + ")...");
        const bool ok = openhouse::installer::SetDeviceKind(
            steamvr, serial, pid, toKind,
            [&](const std::string& l) { job.Log(l); },
            &err);
        if (!ok) {
          job.Fail(err);
          return false;
        }
        job.Status(1.0f, "转换完成，请拔下 USB 线并重新开机");
        return true;
      })) {
        return Err("当前已有另一个硬件任务正在运行");
      }
      return Ok(g_job.Snapshot());
    }

    // ---- Base Station BLE Channel Control & Conflict Resolver ----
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

    if (method == "ble.auto_resolve_channels") {
      if (!openhouse::overlay::HaveBaseChannelBackend()) {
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
        auto disc = openhouse::overlay::DiscoverBaseChannel(mv);
        if (!disc.error.empty()) return Err(mv.serial + ": " + disc.error);
        if (!disc.write) return Err(mv.serial + ": 无法写入基站信道");
        const std::string werr = disc.write();
        if (!werr.empty()) return Err(mv.serial + ": " + werr);
        moved.push_back({{"serial", mv.serial}, {"from", mv.from}, {"to", mv.to}});
      }
      return Ok({{"moved", moved}});
    }

    // ---- External OpenVR-SpaceCalibrator (01spacecalibrator) Conflict Detection & Toggle ----
    if (method == "spacecalib.external_status") {
      const json vrpaths = ReadOpenVRPathsJson();
      const auto drvInfo = DetectExternalSpaceCalibDriver(params, vrpaths);
      const fs::path configDir = ResolveSteamConfigDir(params, vrpaths);

      bool enabled = false;
      if (drvInfo.installed) {
        // In SteamVR, a registered driver is enabled by default unless "enable" is false
        // or "blocked_by_safe_mode" is true.
        enabled = true;
        std::error_code ec;
        const fs::path vrsettingsPath = configDir / "steamvr.vrsettings";
        if (!configDir.empty() && fs::exists(vrsettingsPath, ec)) {
          std::string text;
          if (openhouse::installer::ReadFile(vrsettingsPath, &text)) {
            const json vr = json::parse(text, nullptr, false);
            if (vr.is_object()) {
              const auto drvIt = vr.find("driver_01spacecalibrator");
              if (drvIt != vr.end() && drvIt->is_object()) {
                const bool drvEnable = ReadBoolField(*drvIt, "enable", true);
                const bool blocked = ReadBoolField(*drvIt, "blocked_by_safe_mode", false);
                enabled = drvEnable && !blocked;
              }
            }
          }
        }
      }

      bool disabledByXjb = false;
      std::string savedDriverPath;
      {
        std::error_code ec;
        const fs::path markerPath = ExternalSpaceCalibMarkerFile();
        std::string markerText;
        if (fs::exists(markerPath, ec) && openhouse::installer::ReadFile(markerPath, &markerText)) {
          const json marker = json::parse(markerText, nullptr, false);
          if (marker.is_object()) {
            disabledByXjb = ReadBoolField(marker, "disabledByXjb", false);
            if (const auto pIt = marker.find("driverPath"); pIt != marker.end() && pIt->is_string()) {
              savedDriverPath = pIt->get<std::string>();
            }
          }
        }
      }
      if (enabled) {
        disabledByXjb = false;
      }

      const bool processRunning = IsSpaceCalibProcessRunning();
      const std::string driverPath = !drvInfo.driverPath.empty()
          ? drvInfo.driverPath
          : (disabledByXjb ? savedDriverPath : std::string{});

      return Ok({
        {"installed", drvInfo.installed},
        {"enabled", enabled},
        {"processRunning", processRunning},
        {"driverPath", driverPath},
        {"disabledByXjb", disabledByXjb}
      });
    }

    if (method == "spacecalib.set_external_enabled") {
      if (!params.contains("enabled") || !params["enabled"].is_boolean()) {
        return Err("缺少布尔参数 enabled");
      }
      const bool enabled = params["enabled"].get<bool>();

      const json vrpaths = ReadOpenVRPathsJson();
      const fs::path configDir = ResolveSteamConfigDir(params, vrpaths);
      std::error_code ec;
      if (configDir.empty() || !fs::is_directory(configDir, ec)) {
        return Err("未找到有效的 SteamVR 配置目录" +
                   (configDir.empty() ? std::string{} : (": " + openhouse::installer::Utf8(configDir))));
      }
      const fs::path vrsettingsPath = configDir / "steamvr.vrsettings";
      ec.clear();
      const bool fileExists = fs::exists(vrsettingsPath, ec);
      if (ec) {
        return Err("无法访问 SteamVR 配置文件: " + openhouse::installer::Utf8(vrsettingsPath));
      }

      nlohmann::ordered_json vr = nlohmann::ordered_json::object();
      if (fileExists) {
        std::string text;
        if (!openhouse::installer::ReadFile(vrsettingsPath, &text)) {
          return Err("无法读取 SteamVR 配置文件: " + openhouse::installer::Utf8(vrsettingsPath));
        }
        vr = nlohmann::ordered_json::parse(text, nullptr, false);
        if (vr.is_discarded() || !vr.is_object()) {
          return Err("SteamVR 配置文件 JSON 解析失败，已中止修改以保护原文件");
        }
      }

      if (!vr.contains("driver_01spacecalibrator") || !vr["driver_01spacecalibrator"].is_object()) {
        vr["driver_01spacecalibrator"] = nlohmann::ordered_json::object();
      }
      auto& drv = vr["driver_01spacecalibrator"];
      drv["enable"] = enabled;
      if (enabled && drv.contains("blocked_by_safe_mode")) {
        drv["blocked_by_safe_mode"] = false;
      }

      const std::string vrOut = vr.dump(3, ' ', false, nlohmann::ordered_json::error_handler_t::replace) + "\n";
      if (!openhouse::installer::WriteFileAtomic(vrsettingsPath, vrOut)) {
        return Err("无法原子写入 SteamVR 配置文件: " + openhouse::installer::Utf8(vrsettingsPath));
      }

      const auto drvInfo = DetectExternalSpaceCalibDriver(params, vrpaths);
      std::string driverPath = drvInfo.driverPath;
      const fs::path markerPath = ExternalSpaceCalibMarkerFile();
      if (driverPath.empty()) {
        std::string prevText;
        if (fs::exists(markerPath, ec) && openhouse::installer::ReadFile(markerPath, &prevText)) {
          const json prev = json::parse(prevText, nullptr, false);
          if (prev.is_object() && prev.contains("driverPath") && prev["driverPath"].is_string()) {
            driverPath = prev["driverPath"].get<std::string>();
          }
        }
      }

      nlohmann::ordered_json marker = nlohmann::ordered_json::object();
      marker["disabledByXjb"] = !enabled;
      marker["driverPath"] = driverPath;
      const std::string markerOut = marker.dump(2, ' ', false, nlohmann::ordered_json::error_handler_t::replace) + "\n";
      if (!openhouse::installer::WriteFileAtomic(markerPath, markerOut)) {
        return Err("SteamVR 配置已更新，但无法写入状态记录: " + openhouse::installer::Utf8(markerPath));
      }

      const bool vrserverRunning = IsVrserverProcessRunning();
      return Ok({
        {"enabled", enabled},
        {"disabledByXjb", !enabled},
        {"needsRestart", vrserverRunning}
      });
    }

    // ---- Offline SpaceCalibrator Persisted Settings (settings.json["spaceCalibration"]) ----
    if (method == "spacecalib.get_saved_config") {
      const fs::path settingsPath = lh::doorman_channels::DriverSettingsPath();
      std::string text;
      json root = json::object();
      if (openhouse::installer::ReadFile(settingsPath, &text)) {
        json parsed = json::parse(text, nullptr, false);
        if (parsed.is_object()) root = std::move(parsed);
      }
      const auto it = root.find("spaceCalibration");
      const json rawSc = (it != root.end() && it->is_object()) ? *it : json::object();
      return Ok(NormalizeSpaceCalibSavedJson(rawSc));
    }

    if (method == "spacecalib.update_saved_config") {
      const fs::path settingsPath = lh::doorman_channels::DriverSettingsPath();
      std::error_code ec;
      json root = json::object();
      if (fs::exists(settingsPath, ec)) {
        std::string text;
        if (!openhouse::installer::ReadFile(settingsPath, &text)) {
          return Err("无法读取驱动配置文件: " + openhouse::installer::Utf8(settingsPath));
        }
        if (!text.empty()) {
          root = json::parse(text, nullptr, false);
          if (!root.is_object()) {
            return Err("驱动配置文件 settings.json 解析失败，已中止修改以保护原配置");
          }
        }
      }

      json sc = (root.contains("spaceCalibration") && root["spaceCalibration"].is_object())
          ? root["spaceCalibration"]
          : json::object();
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

      root["spaceCalibration"] = sc;

      fs::create_directories(settingsPath.parent_path(), ec);
      fs::path tempPath = settingsPath;
      tempPath += ".tmp";
      const std::string serialized = root.dump(2, ' ', false, json::error_handler_t::replace) + "\n";
      {
        std::ofstream out(tempPath, std::ios::binary | std::ios::trunc);
        out << serialized;
        out.close();
        if (!out) {
          return Err("无法写入临时配置文件: " + openhouse::installer::Utf8(tempPath));
        }
      }
      bool replaced = false;
      std::string lastErr;
      for (int attempt = 0; attempt < 10; ++attempt) {
        try {
          lh::platform::ReplaceFile(tempPath, settingsPath);
          replaced = true;
          break;
        } catch (const std::exception& ex) {
          lastErr = ex.what();
          std::this_thread::sleep_for(std::chrono::milliseconds(40));
        }
      }
      if (!replaced) {
        fs::remove(tempPath, ec);
        return Err("无法原子替换 settings.json: " + lastErr);
      }

      return Ok(sc);
    }

    return Err("Unknown bridge method: " + method);
  } catch (const std::exception& e) {
    const std::string msg = e.what();
    return Err(msg, ContainsAccessDenied(msg));
  }
}

}  // extern "C"
