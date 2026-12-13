#include "bridge_runtime.hpp"
#include "bridge/ota_batch.hpp"

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <set>

#include "common/dongle_firmware.hpp"
#include "common/slimevr_flash.hpp"
#include "doorman_versions.h"
#include "driver_install.hpp"
#include "drives.hpp"
#include "radio.hpp"
#include "receiver_update.hpp"
#include "system.hpp"

namespace xjb::bridge {
namespace {
std::string RadioFamilyName(openhouse::installer::RadioFamily family) {
  if (family == openhouse::installer::RadioFamily::Newer) return "newer";
  if (family == openhouse::installer::RadioFamily::Tracker10) return "tracker10";
  return "unsupported";
}

bool Uf2HasSoftDevice(const openhouse::installer::Uf2Drive& d) {
  std::string sd = lh::slimevr_flash::Upper(lh::slimevr_flash::Trim(d.softDevice));
  for (size_t k; (k = sd.find("VERSION ")) != std::string::npos;) sd.erase(k, 8);
  sd = lh::slimevr_flash::Trim(sd);
  return !sd.empty() && sd != "NOT FOUND" && sd != "NONE";
}

const lh::doorman_boards::Board* ResolveUf2Board(int board, const openhouse::installer::Uf2Drive& drive) {
  return lh::doorman_boards::FindExact(board, Uf2HasSoftDevice(drive));
}

fs::path OurBaseStationImage() {
  return openhouse::installer::SelectBaseStationImage(openhouse::installer::FirmwareFolder() / "basestation");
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

struct ScopedReleaseAllHandles {
  ~ScopedReleaseAllHandles() { openhouse::installer::ReleaseAllDeviceHandles(); }
};

struct ScopedTempFile {
  fs::path path;
  ~ScopedTempFile() {
    if (!path.empty()) {
      std::error_code ec;
      fs::remove(path, ec);
    }
  }
};

fs::path ExtractedBoardFile(const lh::doorman_boards::Board& b, const std::string& entry) {
  std::error_code ec;
  fs::path base = fs::temp_directory_path(ec);
  if (ec || base.empty()) {
    ec.clear();
    base = openhouse::installer::DataDirectory() / "tmp";
    fs::create_directories(base, ec);
    if (ec) return {};
  }
  static std::atomic<uint64_t> counter{0};
  const std::string unique = "xjbhouse-" + std::to_string(lh::platform::ProcessId()) + "-" +
                             std::to_string(++counter) + "-" + std::string(b.name) + "-" + entry;
  const fs::path to = base / unique;
  return lh::dongle_firmware::Extract(DongleFwFolder(), b, entry, to) ? to : fs::path{};
}

std::vector<uint8_t> BankImageForDongle(const openhouse::installer::DoormanDongleInfo& d) {
  std::vector<uint8_t> image;
  if (const auto* b = d.ExactBoard()) {
    lh::dongle_firmware::Read(DongleFwFolder(), *b, lh::doorman_boards::BankEntry(d.bank), &image);
  }
  return image;
}

std::string DongleLabel(const openhouse::installer::DoormanDongleInfo& d) {
  const auto* b = d.Board();
  const std::string shortSer = d.serial.rfind("OHDG-", 0) == 0 ? d.serial.substr(5, 8) : d.serial.substr(0, 8);
  const std::string name = !b ? "Doorman Dongle" : b->indexRadio ? "Valve Index Radio" : b->display;
  return name + " " + shortSer;
}

std::set<std::string> SnapshotDoormanSerials() {
  std::set<std::string> out;
  for (const auto& d : openhouse::installer::FindDoormanDongles()) {
    const std::string norm = lh::slimevr_flash::NormalizeSerial(d.serial);
    if (!norm.empty()) out.insert(norm);
  }
  openhouse::installer::ReleaseAllDeviceHandles();
  return out;
}

bool WaitBrieflyAfterDoormanFlash(BackgroundJob& job, const std::string& expectedSerial, int board,
                                  uint16_t expectedFirmware = 0, bool isNordicDfu12Hex = false,
                                  const std::set<std::string>& serialsBefore = {}) {
  ScopedReleaseAllHandles releaseAllGuard;
  job.Status(0.92f, "固件已写入，等待接收器重启...");
  std::this_thread::sleep_for(std::chrono::milliseconds(400));
  const auto start = std::chrono::steady_clock::now();
  const auto limit = std::chrono::milliseconds(5000);
  const std::string wantSer = lh::slimevr_flash::NormalizeSerial(expectedSerial);
  const bool useBoardFallback = isNordicDfu12Hex || wantSer.empty();

  bool sawLower = false;
  std::chrono::steady_clock::time_point firstLowerAt{};
  uint16_t lowerFw = 0;
  std::string lowerLabel;

  while (std::chrono::steady_clock::now() - start < limit) {
    openhouse::installer::ReleaseAllDeviceHandles();
    for (const auto& d : openhouse::installer::FindDoormanDongles()) {
      const bool serialMatch = !wantSer.empty() && lh::slimevr_flash::SerialMatches(d.serial, wantSer);
      const std::string normGot = lh::slimevr_flash::NormalizeSerial(d.serial);
      const bool isPreExisting = !normGot.empty() && serialsBefore.count(normGot) > 0;
      const bool boardMatch = useBoardFallback && d.board == board && !isPreExisting;
      if (!serialMatch && !boardMatch) continue;
      if (d.firmware == 0) continue;

      if (expectedFirmware != 0 && d.firmware < expectedFirmware) {
        if (!sawLower) {
          sawLower = true;
          firstLowerAt = std::chrono::steady_clock::now();
        }
        lowerFw = d.firmware;
        lowerLabel = DongleLabel(d);
        if (std::chrono::steady_clock::now() - firstLowerAt >= std::chrono::milliseconds(1200)) {
          char buf[192];
          std::snprintf(buf, sizeof buf,
                        "%s 重启后仍报告旧固件版本 %04X（目标版本 %04X），刷写未生效；请检查 USB 连接后重试",
                        lowerLabel.c_str(), lowerFw, expectedFirmware);
          job.Log(buf);
          job.Fail(buf);
          return false;
        }
        continue;
      }

      char buf[128];
      std::snprintf(buf, sizeof buf, "%s 已重启上线 (固件版本 %04X)", DongleLabel(d).c_str(), d.firmware);
      job.Log(buf);
      job.Status(1.0f, "刷写完成");
      return true;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(200));
  }

  if (sawLower) {
    char buf[192];
    std::snprintf(buf, sizeof buf,
                  "%s 重启后仍报告旧固件版本 %04X（目标版本 %04X），刷写未生效；请检查 USB 连接后重试",
                  lowerLabel.c_str(), lowerFw, expectedFirmware);
    job.Log(buf);
    job.Fail(buf);
    return false;
  }

  job.Log("固件已写入，但 5 秒内未检测到接收器重新枚举上线；请重新插拔 USB 接收器后验证固件版本");
  job.Status(1.0f, "刷写完成（请重新插拔 USB 验证固件版本）");
  return true;
}

bool DoFlashUf2(BackgroundJob& job, const openhouse::installer::Uf2Drive& drive, int board,
                const std::string& expectedSerial = {}) {
  ScopedReleaseAllHandles releaseAllGuard;
  const bool hasSd = Uf2HasSoftDevice(drive);
  const lh::doorman_boards::Board* b = ResolveUf2Board(board, drive);
  if (!b) {
    if (const auto* anyBoard = lh::doorman_boards::Find(board, false)) {
      if (std::strcmp(anyBoard->bootloader, "uf2") != 0) {
        job.Fail(std::string("所选板型 ") + anyBoard->display + " 不使用 UF2 引导程序，已拒绝写入");
        return false;
      }
      job.Fail(std::string("板型 ") + anyBoard->display +
               (hasSd ? " 不支持带 SoftDevice 的 UF2 引导布局 (" + drive.softDevice + ")，已拒绝混刷"
                      : " 需要带 SoftDevice 的 UF2 引导布局，但当前引导盘未检测到 SoftDevice，已拒绝混刷"));
      return false;
    }
    job.Fail("未找到对应板型的固件配置 (ID " + std::to_string(board) + ")");
    return false;
  }
  if (std::strcmp(b->bootloader, "uf2") != 0) {
    job.Fail(std::string("所选板型 ") + b->display + " 不使用 UF2 引导程序，已拒绝写入");
    return false;
  }
  if ((drive.is52833 && std::string(b->soc) != "nrf52833") ||
      (drive.is52840 && std::string(b->soc) != "nrf52840")) {
    job.Fail(std::string("UF2 引导盘芯片型号与所选板型 (") + b->display + " / " + b->soc +
             ") 不匹配，已拒绝写入");
    return false;
  }
  const fs::path boardZip = DongleFwFolder() / lh::doorman_boards::ZipName(*b);
  std::error_code ec;
  if (!fs::is_regular_file(boardZip, ec)) {
    job.Fail("未找到对应板型的 UF2 固件包: " + lh::doorman_boards::ZipName(*b));
    return false;
  }
  const uint16_t expectedFirmware = lh::dongle_firmware::Version(DongleFwFolder(), *b);
  const std::set<std::string> serialsBefore =
      expectedSerial.empty() ? SnapshotDoormanSerials() : std::set<std::string>{};
  job.Log("使用固件包: " + lh::doorman_boards::ZipName(*b));
  std::string error;
  if (!openhouse::installer::CopyUf2(drive, boardZip, &error, [&](float f) { job.Status(f * 0.88f, "正在写入 UF2 分区..."); })) {
    job.Fail(error);
    return false;
  }
  return WaitBrieflyAfterDoormanFlash(job, expectedSerial, board, expectedFirmware,
                                      /*isNordicDfu12Hex=*/false, serialsBefore);
}

bool DoFlashNordicDfu(BackgroundJob& job, const lh::dfu::BootloaderPort& boot, int board,
                      const std::string& expectedSerial = {}, bool isNordicDfu12Hex = false) {
  ScopedReleaseAllHandles releaseAllGuard;
  const auto* b = lh::doorman_boards::FindExact(board, false);
  if (!b || std::strcmp(b->bootloader, "nordic_dfu") != 0) {
    job.Fail("所选板型不使用 Nordic DFU 串口引导程序 (ID " + std::to_string(board) + ")");
    return false;
  }
  const ScopedTempFile tempFile{ExtractedBoardFile(*b, lh::doorman_boards::InstallEntry(*b))};
  const fs::path& file = tempFile.path;
  if (file.empty()) {
    job.Fail("未找到对应板型的 HEX 固件镜像 (firmwares/dongle)");
    return false;
  }
  const uint16_t expectedFirmware = lh::dongle_firmware::Version(DongleFwFolder(), *b);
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
  const std::set<std::string> serialsBefore =
      (isNordicDfu12Hex || expectedSerial.empty()) ? SnapshotDoormanSerials() : std::set<std::string>{};
  job.Log("串口 DFU 端口: " + boot.port);
  if (!lh::dfu::Flash(boot.port, image, [&](float f) { job.Status(f * 0.88f, "正在通过串口 DFU 刷写..."); }, &error)) {
    job.Fail(error);
    return false;
  }
  return WaitBrieflyAfterDoormanFlash(job, expectedSerial, board, expectedFirmware, isNordicDfu12Hex, serialsBefore);
}

bool PrevalidateTransitionFirmware(int boardId, bool isNordicDfu, std::string* error) {
  auto fail = [&](const std::string& msg) {
    if (error) *error = msg;
    return false;
  };
  if (isNordicDfu) {
    const auto* b = lh::doorman_boards::FindExact(boardId, false);
    if (!b || std::strcmp(b->bootloader, "nordic_dfu") != 0) {
      return fail("所选板型不使用 Nordic DFU 串口引导程序 (ID " + std::to_string(boardId) + ")");
    }
    const ScopedTempFile tempFile{ExtractedBoardFile(*b, lh::doorman_boards::InstallEntry(*b))};
    if (tempFile.path.empty()) {
      return fail("未找到对应板型的 HEX 固件镜像 (firmwares/dongle)，已拒绝进入 Bootloader");
    }
    lh::dfu::Image image;
    std::string hexErr;
    if (!lh::dfu::LoadHex(openhouse::installer::Utf8(tempFile.path), 0x1000, 0xDA000, &image, &hexErr)) {
      return fail("进入 Bootloader 前固件校验失败: " + hexErr);
    }
    if (image.base != 0x1000) {
      return fail("固件基址不匹配 Nordic Open DFU Bootloader (0x1000)，已拒绝进入 Bootloader");
    }
    return true;
  }

  // UF2 bootloader: verify at least one matching UF2 package exists and every available
  // variant for this boardId contains a structurally valid UF2 image before rebooting.
  std::error_code ec;
  int validPackages = 0;
  for (bool sd : {false, true}) {
    const auto* b = lh::doorman_boards::FindExact(boardId, sd);
    if (!b || std::strcmp(b->bootloader, "uf2") != 0) continue;
    const fs::path boardZip = DongleFwFolder() / lh::doorman_boards::ZipName(*b);
    if (!fs::is_regular_file(boardZip, ec)) continue;
    std::vector<uint8_t> data;
    if (!lh::dfu::ReadZipEntry(openhouse::installer::Utf8(boardZip), "install.uf2", &data)) {
      return fail("UF2 固件包损坏（无法读取 install.uf2）: " + lh::doorman_boards::ZipName(*b));
    }
    std::string uf2Err;
    if (!openhouse::installer::ValidateUf2Image(data, &uf2Err)) {
      return fail("进入 Bootloader 前 UF2 固件校验失败 (" + lh::doorman_boards::ZipName(*b) + "): " + uf2Err);
    }
    ++validPackages;
  }
  if (validPackages == 0) {
    return fail("未找到对应板型的有效 UF2 固件包 (ID " + std::to_string(boardId) + ")，已拒绝进入 Bootloader");
  }
  return true;
}

bool TransitionAndFlash(BackgroundJob& job, int boardId, const std::string& expectedSoc, bool isNordicDfu,
                        const std::string& serial, const std::string& location,
                        const std::function<bool(std::string*)>& enter, bool requireBootIdentity = false) {
  std::string error;
  job.Status(0.03f, "正在预校验目标固件包...");
  if (!PrevalidateTransitionFirmware(boardId, isNordicDfu, &error)) {
    job.Fail(error);
    return false;
  }
  openhouse::installer::ReceiverBootloader target;
  job.Status(0.08f, "正在等待所选接收器进入刷机模式...");
  if (!openhouse::installer::EnterReceiverBootloader(isNordicDfu, expectedSoc, serial, location, enter, &target, &error,
                                                     job.FlashPermit())) {
    job.Fail(error);
    return false;
  }
  if (const auto* port = std::get_if<lh::dfu::BootloaderPort>(&target)) {
    if (requireBootIdentity && !lh::slimevr_flash::MatchesNordicBootloader({port->port, port->serial, port->location}, serial, location)) {
      job.Fail("未能通过序列号或 USB 位置确认原接收器的 DFU 端口"); return false;
    }
    return DoFlashNordicDfu(job, *port, boardId, serial);
  }
  const auto& drive = std::get<openhouse::installer::Uf2Drive>(target);
  if (requireBootIdentity && !lh::slimevr_flash::SerialMatches(drive.usbSerial, serial)) {
    job.Fail("无法核对原接收器的 UF2 引导盘身份，已停止自动写入"); return false;
  }
  return DoFlashUf2(job, drive, boardId, serial);
}

json SerializeBoardsJson() {
  json boards = json::array();
  std::set<int> seenBoardIds;
  for (const auto& b : lh::doorman_boards::kBoards) {
    if (b.indexRadio) continue;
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
  return boards;
}

json SerializeBaseStationsJson() {
  json bs = json::array();
  for (const auto& d : openhouse::installer::FindBaseStations()) {
    bs.push_back({
      {"name", d.name},
      {"mount", openhouse::installer::Utf8(d.mount)},
      {"device", d.device},
      {"usbSerial", d.usbSerial},
      {"usbPort", d.usbPort},
      {"attachment", d.attachment}
    });
  }
  return bs;
}

json SerializeUf2DrivesJson() {
  json uf2 = json::array();
  for (const auto& d : openhouse::installer::FindUf2Drives()) {
    uf2.push_back({
      {"name", d.name},
      {"mount", openhouse::installer::Utf8(d.mount)},
      {"board", d.board},
      {"model", d.model},
      {"softDevice", Uf2HasSoftDevice(d)},
      {"softDeviceText", d.softDevice},
      {"usbSerial", d.usbSerial},
      {"usbPort", d.usbPort},
      {"attachment", d.attachment},
      {"is52833", d.is52833},
      {"is52840", d.is52840}
    });
  }
  return uf2;
}

json SerializeSlimevrReceiversJson() {
  json slimevr = json::array();
  for (const auto& p : lh::dfu::FindSlimeVrReceivers()) {
    const auto* matched = lh::doorman_boards::BySlimeVrBoard(p.board, p.target);
    const std::string unsupported = lh::doorman_boards::SlimeVrUnsupportedReason(p.board, p.target);
    slimevr.push_back({
      {"port", p.port},
      {"serial", p.serial},
      {"board", p.board},
      {"target", p.target},
      {"location", p.location},
      {"supported", matched != nullptr && unsupported.empty()},
      {"boardId", matched ? matched->id : -1},
      {"boardDisplay", matched ? matched->display : ""},
      {"soc", matched ? matched->soc : ""},
      {"bootloader", matched ? matched->bootloader : ""},
      {"unsupportedReason", unsupported}
    });
  }
  return slimevr;
}

void SerializeDfuPortsJson(json* dfuPorts, json* dfuDevices) {
  for (const auto& p : lh::dfu::FindBootloaderPortsWithIdentity()) {
    dfuPorts->push_back(p.port);
    dfuDevices->push_back({{"port", p.port}, {"serial", p.serial}, {"location", p.location}});
  }
}

json SerializeWiredDevicesJson(const fs::path& steamvr, bool bootloadersOnly = false) {
  json wired = json::array();
  std::error_code ec;
  const auto devices = openhouse::installer::FindWiredDevicesEx(bootloadersOnly);
  uint32_t pkgRadioNewer = 0;
  uint32_t pkgRadio10 = 0;
  if (std::any_of(devices.begin(), devices.end(), [](const auto& d) { return !d.bootloader; })) {
    pkgRadioNewer = openhouse::installer::OurRadioVersion(openhouse::installer::RadioFamily::Newer);
    pkgRadio10 = openhouse::installer::OurRadioVersion(openhouse::installer::RadioFamily::Tracker10);
  }
  for (const auto& d : devices) {
    const fs::path ourImg = openhouse::installer::OurRadioImage(d.model.family);
    const fs::path stkImg = steamvr.empty() ? fs::path{} : openhouse::installer::StockRadioImage(steamvr, d.model.hwid);
    const bool hasRadioVer = !d.bootloader && d.radioVersion != 0;
    const bool isDm = hasRadioVer && openhouse::installer::IsDoormanRadio(d.radioVersion);
    const uint32_t pkgVer =
        d.model.family == openhouse::installer::RadioFamily::Newer       ? pkgRadioNewer
      : d.model.family == openhouse::installer::RadioFamily::Tracker10   ? pkgRadio10
                                                                         : 0u;
    const bool radioNeedsUpdate = isDm && pkgVer != 0 && d.radioVersion < pkgVer;
    wired.push_back({
      {"serial", d.serial},
      {"pid", d.pid},
      {"hwid", d.model.hwid},
      {"modelName", d.model.name},
      {"known", d.model.known},
      {"family", RadioFamilyName(d.model.family)},
      {"bootloader", d.bootloader},
      {"radioVersion", d.radioVersion},
      {"isDoormanRadio", isDm},
      {"packagedRadioVersion", pkgVer},
      {"radioNeedsUpdate", radioNeedsUpdate},
      {"hasOurImage", !ourImg.empty() && fs::exists(ourImg, ec)},
      {"hasStockImage", !stkImg.empty() && fs::exists(stkImg, ec)}
    });
  }
  return wired;
}

char* ScanUsb(const json& params) {
  if (g_job.Running() || lh::platform::FirmwareFlashLock::IsLocked()) {
    return Ok({{"busy", true}});
  }
  std::lock_guard scanLock(g_scanMutex);
  lh::platform::FirmwareFlashLock scanLease;
  if (g_job.Running() || !scanLease.TryAcquire(0)) {
    return Ok({{"busy", true}});
  }
  // Keep live Doorman dongle handles untouched: do not call PauseAllUsbForJob().
  // Always release any wired/non-Doorman HID handles opened during this scan.
  struct ReleaseGuard {
    ~ReleaseGuard() { openhouse::installer::ReleaseDeviceHandles(); }
  } releaseGuard;

  const fs::path steamvr = ResolveSteamVR(params);
  const bool skipActiveWiredHid = params.value("skipActiveWiredHid", false);
  const uint16_t pkgDongleFw = lh::dongle_firmware::PackageVersion(DongleFwFolder());
  json dfuPorts = json::array();
  json dfuDevices = json::array();
  SerializeDfuPortsJson(&dfuPorts, &dfuDevices);

  return Ok({
    {"busy", false},
    {"activeWiredSkipped", skipActiveWiredHid},
    {"packagedDongleVersion", pkgDongleFw},
    {"hasLhbsImage", !OurBaseStationImage().empty()},
    {"hasStockBaseImage", !steamvr.empty() && !StockBaseStationImage(steamvr).empty()},
    {"boards", SerializeBoardsJson()},
    {"baseStations", SerializeBaseStationsJson()},
    {"uf2Drives", SerializeUf2DrivesJson()},
    {"dfuPorts", std::move(dfuPorts)},
    {"dfuDevices", std::move(dfuDevices)},
    {"slimevrReceivers", SerializeSlimevrReceiversJson()},
    {"wiredDevices", SerializeWiredDevicesJson(steamvr, skipActiveWiredHid)}
  });
}

char* ScanAll(const json& params) {
  if (g_job.Running() || lh::platform::FirmwareFlashLock::IsLocked()) {
    return Err("固件刷写任务进行中，请稍候再扫描");
  }
  std::lock_guard scanLock(g_scanMutex);
  lh::platform::FirmwareFlashLock scanLease;
  if (g_job.Running() || !scanLease.TryAcquire(0)) {
    return Err("固件刷写任务进行中，请稍候再扫描");
  }
  if (!PauseAllUsbForJob()) {
    return Err("接收器后台线程未能及时释放 USB 句柄，请稍候再扫描");
  }
  ScopedReleaseAllHandles releaseAllGuard;
  const bool includeRadios = params.value("includeRadios", true);
  const fs::path steamvr = ResolveSteamVR(params);
  const uint16_t pkgDongleFw = lh::dongle_firmware::PackageVersion(DongleFwFolder());

  json boards = SerializeBoardsJson();
  json bs = SerializeBaseStationsJson();
  json uf2 = SerializeUf2DrivesJson();
  json slimevr = SerializeSlimevrReceiversJson();
  json dfuPorts = json::array();
  json dfuDevices = json::array();
  SerializeDfuPortsJson(&dfuPorts, &dfuDevices);

  json dongles = json::array();
  for (const auto& d : openhouse::installer::FindDoormanDongles()) {
    const auto* displayBoard = d.Board();
    const auto* exactBoard = d.ExactBoard();
    const auto version = exactBoard ? lh::dongle_firmware::Version(DongleFwFolder(), *exactBoard) : 0;
    const auto ext = exactBoard ? lh::dongle_firmware::ExtensionVersion(DongleFwFolder(), *exactBoard) : 0;
    const bool needsFw = !d.IndexRadio() && version && (d.firmware < version || (d.firmware == version && d.xjbExtension < ext));
    dongles.push_back({
      {"serial", d.serial},
      {"label", DongleLabel(d)},
      {"firmware", d.firmware},
      {"boardId", d.board},
      {"boardName", displayBoard ? displayBoard->display : "Doorman"},
      {"bootloader", displayBoard ? displayBoard->bootloader : "uf2"},
      {"bank", d.bank},
      {"banked", d.Banked()},
      {"nordicDfu", d.NordicDfu()},
      {"indexRadio", d.IndexRadio()},
      {"slots", d.slots},
      {"needsUpdate", needsFw}
    });
  }

  json wired = json::array();
  json wireless = json::array();
  if (includeRadios) {
    const uint32_t pkgRadioNewer = openhouse::installer::OurRadioVersion(openhouse::installer::RadioFamily::Newer);
    const uint32_t pkgRadio10 = openhouse::installer::OurRadioVersion(openhouse::installer::RadioFamily::Tracker10);

    wired = SerializeWiredDevicesJson(steamvr);

    std::error_code ec;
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
        {"hasOurImage", !ourImg.empty() && fs::exists(ourImg, ec)},
        {"hasStockImage", !stkImg.empty() && fs::exists(stkImg, ec)}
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
    {"minDongleVersion", int(DML_DONGLE_MIN)},
    {"xjbExtVersion", int(XJB_DONGLE_EXT_VERSION)},
    {"hasLhbsImage", !OurBaseStationImage().empty()},
    {"hasStockBaseImage", !steamvr.empty() && !StockBaseStationImage(steamvr).empty()},
    {"boards", boards},
    {"baseStations", bs},
    {"uf2Drives", uf2},
    {"dfuPorts", dfuPorts}, {"dfuDevices", dfuDevices},
    {"slimevrReceivers", slimevr},
    {"doormanDongles", dongles},
    {"wiredDevices", wired},
    {"wirelessDevices", wireless},
    {"stockModels", stockModels}
  });
}

char* FlashBasestation(const json& params) {
  const fs::path steamvr = ResolveSteamVR(params);
  auto reservation = BackgroundJob::ReserveFlash(steamvr);
  if (lh::platform::OfflineRuntimeRunning()) {
    return Err("检测到 SteamVR 仍在运行，请先关闭 SteamVR 后再进行基站固件刷写");
  }
  const bool restore = params.value("restore", false);
  const std::string mount = params.value("driveMount", std::string{});
  const fs::path imgPath = restore ? StockBaseStationImage(steamvr) : OurBaseStationImage();
  if (imgPath.empty()) return Err(restore ? "未在 SteamVR 目录中找到原厂 1.0 基站固件" : "未在 firmwares/basestation 中找到 lhbs 固件");

  std::string imgBytes;
  if (!openhouse::installer::ReadFile(imgPath, &imgBytes)) return Err("无法读取基站固件镜像文件");
  const std::string checkErr = openhouse::installer::CheckBaseStationImage(imgBytes);
  if (!checkErr.empty()) return Err("基站固件校验不通过: " + checkErr);

  openhouse::installer::Drive target;
  {
    std::lock_guard scanLock(g_scanMutex);
    if (!PauseAllUsbForJob()) {
      return Err("接收器后台线程未能及时释放 USB 句柄，已中止刷写以避免并发冲突");
    }
    const auto drives = openhouse::installer::FindBaseStations();
    if (drives.empty()) {
      return Err("未检测到处于 CRP DISABLD 刷机模式的 1.0 基站");
    }
    bool found = false;
    if (!mount.empty()) {
      for (const auto& d : drives) {
        if (openhouse::installer::Utf8(d.mount) == mount) {
          target = d;
          found = true;
          break;
        }
      }
    }
    if (!found) {
      if (mount.empty() && drives.size() == 1) {
        target = drives.front();
      } else if (!mount.empty()) {
        return Err("未找到目标基站盘符 " + mount + "，请重新扫描后选择");
      } else {
        return Err("检测到多个 1.0 基站刷机盘，请先指定目标盘符后再刷写");
      }
    }
  }

  const std::string imgFilename = openhouse::installer::Utf8(imgPath.filename());
  if (!g_job.Start([target, imgBytes, restore, imgFilename](BackgroundJob& job) {
    if (lh::platform::OfflineRuntimeRunning()) {
      job.Fail("检测到 SteamVR 或本地追踪服务仍在运行，已中止基站固件刷写");
      return false;
    }
    job.Log(std::string(restore ? "正在还原原厂基站固件至 " : "正在刷入 lhbs 四基站固件至 ") + target.name +
            " (镜像: " + imgFilename + ")");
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
  }, true, true, std::move(reservation))) {
    return Err("当前已有另一个硬件刷写任务正在运行");
  }
  return Ok(g_job.Snapshot());
}

char* FlashDongleUf2(const json& params) {
  auto reservation = BackgroundJob::ReserveFlash(ResolveSteamVR(params));
  if (lh::platform::OfflineRuntimeRunning()) {
    return Err("检测到 SteamVR 仍在运行，请先关闭 SteamVR 后再进行接收器固件刷写");
  }
  const int board = params.value("board", -1);
  const std::string mount = params.value("driveMount", std::string{});
  const auto* selectedMeta = lh::doorman_boards::Find(board, false);
  if (!selectedMeta) return Err("请选择有效的接收器板型");
  if (std::strcmp(selectedMeta->bootloader, "uf2") != 0) {
    return Err(std::string("所选板型 ") + selectedMeta->display + " 不使用 UF2 引导程序，已拒绝写入");
  }

  openhouse::installer::Uf2Drive target;
  {
    std::lock_guard scanLock(g_scanMutex);
    if (!PauseAllUsbForJob()) {
      return Err("接收器后台线程未能及时释放 USB 句柄，已中止刷写以避免并发冲突");
    }
    const auto drives = openhouse::installer::FindUf2Drives();
    if (drives.empty()) {
      return Err("未检测到 UF2 Bootloader 盘 (INFO_UF2.TXT)");
    }
    bool matched = false;
    if (!mount.empty()) {
      for (const auto& d : drives) {
        if (openhouse::installer::Utf8(d.mount) == mount) {
          target = d;
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      if (mount.empty() && drives.size() == 1) {
        target = drives.front();
      } else if (!mount.empty()) {
        return Err("未找到目标 UF2 刷机盘 " + mount + "，请重新扫描后选择");
      } else {
        return Err("检测到多个 UF2 刷机盘，请先指定目标盘符后再刷写");
      }
    }
  }

  if (!g_job.Start([target, board](BackgroundJob& job) {
    if (lh::platform::OfflineRuntimeRunning()) {
      job.Fail("检测到 SteamVR 或本地追踪服务仍在运行，已中止 UF2 刷写");
      return false;
    }
    return DoFlashUf2(job, target, board, target.usbSerial);
  }, true, true, std::move(reservation))) {
    return Err("当前已有另一个刷写任务正在运行");
  }
  return Ok(g_job.Snapshot());
}

char* FlashDongleDfu(const json& params) {
  auto reservation = BackgroundJob::ReserveFlash(ResolveSteamVR(params));
  if (lh::platform::OfflineRuntimeRunning()) {
    return Err("检测到 SteamVR 仍在运行，请先关闭 SteamVR 后再进行接收器固件刷写");
  }
  const int board = params.value("board", -1);
  const std::string port = params.value("port", std::string{});
  const auto* selectedBoard = lh::doorman_boards::Find(board, false);
  if (!selectedBoard) return Err("请选择有效的接收器板型");
  if (std::strcmp(selectedBoard->bootloader, "nordic_dfu") != 0) {
    return Err(std::string("所选板型 ") + selectedBoard->display + " 不使用 Nordic DFU 串口引导程序，已拒绝写入");
  }

  lh::dfu::BootloaderPort target;
  {
    std::lock_guard scanLock(g_scanMutex);
    if (!PauseAllUsbForJob()) {
      return Err("接收器后台线程未能及时释放 USB 句柄，已中止刷写以避免并发冲突");
    }
    const auto ports = lh::dfu::FindBootloaderPortsWithIdentity();
    if (ports.empty()) {
      return Err("未检测到 Nordic DFU Bootloader 串口");
    }
    bool matched = false;
    if (!port.empty()) {
      for (const auto& p : ports) {
        if (p.port == port) {
          target = p;
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      if (port.empty() && ports.size() == 1) {
        target = ports.front();
      } else if (!port.empty()) {
        return Err("未找到目标 DFU 串口 " + port + "，请重新扫描后选择");
      } else {
        return Err("检测到多个 Nordic DFU 串口，请先指定目标串口后再刷写");
      }
    }
  }

  if (!g_job.Start([target, board](BackgroundJob& job) {
    if (lh::platform::OfflineRuntimeRunning()) {
      job.Fail("检测到 SteamVR 或本地追踪服务仍在运行，已中止串口 DFU 刷写");
      return false;
    }
    return DoFlashNordicDfu(job, target, board, target.serial, /*isNordicDfu12Hex=*/true);
  }, true, true, std::move(reservation))) {
    return Err("当前已有另一个刷写任务正在运行");
  }
  return Ok(g_job.Snapshot());
}

char* FlashSlimevr(const json& params) {
  auto reservation = BackgroundJob::ReserveFlash(ResolveSteamVR(params));
  if (lh::platform::OfflineRuntimeRunning()) {
    return Err("检测到 SteamVR 仍在运行，请先关闭 SteamVR 后再转换接收器固件");
  }
  const std::string port = params.value("port", std::string{});
  lh::dfu::SlimeVrPort target;
  const lh::doorman_boards::Board* board = nullptr;
  {
    std::lock_guard scanLock(g_scanMutex);
    if (!PauseAllUsbForJob()) {
      return Err("接收器后台线程未能及时释放 USB 句柄，已中止刷写以避免并发冲突");
    }
    const auto found = lh::dfu::FindSlimeVrReceivers();
    if (found.empty()) return Err("未检测到目标 SlimeVR nRF 接收器 (1209:7690)");
    bool matched = false;
    if (!port.empty()) {
      for (const auto& p : found) {
        if (p.port == port) {
          target = p;
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      if (port.empty() && found.size() == 1) {
        target = found.front();
      } else if (!port.empty()) {
        return Err("未找到目标 SlimeVR 接收器串口 " + port + "，请重新扫描后选择");
      } else {
        return Err("检测到多个 SlimeVR 接收器，请先指定目标串口后再刷写");
      }
    }
    if (const std::string why = lh::doorman_boards::SlimeVrUnsupportedReason(target.board, target.target); !why.empty()) return Err(why);
    board = lh::doorman_boards::BySlimeVrBoard(target.board, target.target);
    if (!board) return Err("未识别的 SlimeVR 接收器板型: " + target.board);
  }
  const int boardId = board->id;
  const std::string expectedSoc = board->soc;
  const bool isNordicDfu = std::strcmp(board->bootloader, "nordic_dfu") == 0;
  if (!g_job.Start([target, boardId, expectedSoc, isNordicDfu](BackgroundJob& job) {
    if (lh::platform::OfflineRuntimeRunning()) {
      job.Fail("检测到 SteamVR 或本地追踪服务仍在运行，已中止 SlimeVR 接收器转换");
      return false;
    }
    return TransitionAndFlash(job, boardId, expectedSoc, isNordicDfu, target.serial, target.location,
      [&](std::string* err) { return lh::dfu::SendSlimeVrDfu(target, err); });
  }, true, true, std::move(reservation))) {
    return Err("当前已有另一个刷写任务正在运行");
  }
  return Ok(g_job.Snapshot());
}

bool FlashReceiver(BackgroundJob& job, const openhouse::installer::DoormanDongleInfo& targetDongle, bool updateRadios, bool batch = false) {
  ScopedReleaseAllHandles releaseAllGuard;
  if (lh::platform::OfflineRuntimeRunning()) {
    job.Fail("检测到 SteamVR 或本地追踪服务仍在运行，已中止接收器固件升级");
    return false;
  }
  const auto* board = targetDongle.ExactBoard();
  if (!board || !targetDongle.firmware) {
    job.Fail(!targetDongle.firmware
                 ? "接收器固件未应答"
                 : "未找到与当前接收器板型及 SoftDevice 布局精确匹配的固件包 (board=" +
                       std::to_string(targetDongle.board) +
                       (targetDongle.softDeviceBuild ? ", sd" : ", nosd") + ")");
    return false;
  }
  if (targetDongle.IndexRadio()) {
    job.Fail("不支持 Valve Index 头显内置无线电刷机");
    return false;
  }
  const auto packagedFw = lh::dongle_firmware::Version(DongleFwFolder(), *board);
  if (!packagedFw) { job.Fail("缺少所选板型的固件版本"); return false; }
  const auto location = lh::dfu::DoormanUsbLocation(targetDongle.serial);

  if (updateRadios) {
    const auto slots = openhouse::installer::ScanDongleSlots(targetDongle);
    for (const auto& s : slots) {
      if (!s.answered || !openhouse::installer::IsDoormanRadio(s.device.radioVersion)) continue;
      if (s.device.model.family == openhouse::installer::RadioFamily::Unsupported) continue;
      const uint32_t ourVer = openhouse::installer::OurRadioVersion(s.device.model.family);
      if (!ourVer) {
        job.Log("警告：缺少槽位 " + std::to_string(s.slot + 1) + " 对应的无线电固件，已跳过并继续升级接收器");
        continue;
      }
      if (s.device.radioVersion >= ourVer) continue;
      openhouse::installer::RadioImage rImg;
      std::string err;
      if (!openhouse::installer::LoadRadioImage(openhouse::installer::OurRadioImage(s.device.model.family), &rImg, &err)) {
        job.Log("警告：槽位 " + std::to_string(s.slot + 1) + " 的无线电固件读取失败 (" + err + ")，已跳过并继续升级接收器");
        continue;
      }
      job.Log("正在无线升级槽位 " + std::to_string(s.slot + 1) + " (" + s.device.serial + ")...");
      if (openhouse::installer::FlashWireless(s.device, rImg, [&](float f, const std::string& st) {
            job.Status(f * 0.45f, "无线升级槽位 " + std::to_string(s.slot + 1) + ": " + st);
          }, &err)) {
        job.Log("槽位 " + std::to_string(s.slot + 1) + " 固件已暂存，下次开机后核验版本");
      } else {
        job.Log("警告：槽位 " + std::to_string(s.slot + 1) + " 无线升级未完成 (" + err + ")，将继续升级接收器本体");
      }
    }
  }

  if (targetDongle.Banked()) {
    openhouse::installer::DoormanDongleInfo liveDongle = targetDongle;
    constexpr int kMaxAttempts = 3;
    bool bankOk = false;
    bool alreadySwitched = false;
    std::string lastErr;
    for (int attempt = 1; attempt <= kMaxAttempts; ++attempt) {
      if (lh::platform::OfflineRuntimeRunning()) {
        job.Fail("追踪服务或刷写工具已启动，已中止后续分区升级");
        return false;
      }
      if (attempt > 1) {
        job.Log("双分区写入第 " + std::to_string(attempt - 1) + " 次失败 (" + lastErr +
                ")，等待 600ms 后重新查找接收器并重试 (" + std::to_string(attempt) + "/" +
                std::to_string(kMaxAttempts) + ")...");
        job.Status(0.45f, "正在重试写入备用固件分区 (" + std::to_string(attempt) + "/" +
                              std::to_string(kMaxAttempts) + ")...");
        openhouse::installer::ReleaseAllDeviceHandles();
        std::this_thread::sleep_for(std::chrono::milliseconds(600));
        const auto refreshed = openhouse::installer::FindDoormanDongles();
        auto it = std::find_if(refreshed.begin(), refreshed.end(), [&](const auto& d) {
          return !targetDongle.serial.empty() && d.serial == targetDongle.serial;
        });
        if (it == refreshed.end()) {
          lastErr = "重试前未检测到接收器 " + targetDongle.serial;
          continue;
        }
        if (it->board != targetDongle.board || it->softDeviceBuild != targetDongle.softDeviceBuild) {
          job.Fail("重试时接收器板型或 SoftDevice 布局已改变，已中止写入");
          return false;
        }
        liveDongle = *it;
        const bool bankChanged = liveDongle.bank != 0 && liveDongle.bank != targetDongle.bank;
        const bool fwUpgraded = targetDongle.firmware < packagedFw && liveDongle.firmware == packagedFw;
        if (bankChanged || fwUpgraded) {
          job.Log("重试检测发现接收器已切换至新固件分区 (" + FormatHex16(liveDongle.firmware) + ")");
          bankOk = true;
          alreadySwitched = true;
          break;
        }
        if (!liveDongle.Banked()) {
          lastErr = "接收器不再报告双分区状态";
          break;
        }
      }
      auto img = BankImageForDongle(liveDongle);
      if (img.size() < 1024) {
        job.Fail("未找到双分区升级固件包");
        return false;
      }
      if (attempt == 1) {
        job.Log("正在通过双分区写入 " + DongleLabel(liveDongle) + " (" +
                FormatHex16(liveDongle.firmware) + " → " + FormatHex16(packagedFw) + ")...");
      }
      std::string err;
      if (openhouse::installer::BankUpdate(liveDongle, std::move(img),
                                           [&](float p) { job.Status(0.45f + p * 0.43f, "正在写入备用固件分区..."); },
                                           &err)) {
        bankOk = true;
        break;
      }
      lastErr = err.empty() ? "双分区写入失败" : err;
      // Stop immediately on deterministic image/layout validation errors instead of retrying 3 times.
      if (lastErr.find("向量表") != std::string::npos ||
          lastErr.find("SoftDevice 布局") != std::string::npos ||
          lastErr.find("image size invalid") != std::string::npos) {
        break;
      }
    }
    if (!bankOk) {
      job.Log("双分区升级多次尝试均失败: " + lastErr);
      job.Fail(lastErr);
      return false;
    }
    if (!alreadySwitched) {
      return WaitBrieflyAfterDoormanFlash(job, targetDongle.serial, targetDongle.board, packagedFw,
                                          /*isNordicDfu12Hex=*/false);
    }
    job.Status(1.0f, "刷写完成");
    return true;
  }

  return TransitionAndFlash(job, targetDongle.board, board->soc, targetDongle.NordicDfu(), targetDongle.serial,
    location, [&](std::string* err) {
      if (openhouse::installer::RebootToBootloader(targetDongle)) return true;
      *err = "无法切换接收器至 Bootloader 模式"; return false;
    }, batch);
}

char* FlashDongleExisting(const json& params) {
  auto reservation = BackgroundJob::ReserveFlash(ResolveSteamVR(params));
  if (lh::platform::OfflineRuntimeRunning()) {
    return Err("检测到 SteamVR 仍在运行，请先关闭 SteamVR 后再升级接收器固件");
  }
  const std::string serial = params.value("serial", std::string{});
  const bool updateRadios = params.value("updateRadios", true);

  openhouse::installer::DoormanDongleInfo targetDongle;
  {
    std::lock_guard scanLock(g_scanMutex);
    if (!PauseAllUsbForJob()) {
      return Err("接收器后台线程未能及时释放 USB 句柄，已中止刷写以避免并发冲突；请稍后重试或重新插拔接收器");
    }
    ScopedReleaseAllHandles releaseAllGuard;
    bool matched = false;
    std::vector<openhouse::installer::DoormanDongleInfo> dongles;
    for (int attempt = 0; attempt < 2; ++attempt) {
      if (attempt > 0) {
        openhouse::installer::ReleaseAllDeviceHandles();
        std::this_thread::sleep_for(std::chrono::milliseconds(250));
      }
      dongles = openhouse::installer::FindDoormanDongles();
      matched = false;
      if (dongles.empty()) continue;
      auto it = std::find_if(dongles.begin(), dongles.end(), [&](const auto& d) { return !serial.empty() && d.serial == serial; });
      if (it == dongles.end() && !serial.empty()) {
        for (auto candidate = dongles.begin(); candidate != dongles.end(); ++candidate) {
          if (!lh::slimevr_flash::SerialMatches(candidate->serial, serial)) continue;
          if (it != dongles.end()) return Err("多个接收器匹配此序列号，请重新选择完整的 USB 序列号");
          it = candidate;
        }
      }
      if (it != dongles.end()) {
        targetDongle = *it;
        matched = true;
      } else if (serial.empty() && dongles.size() == 1 && !dongles.front().serial.empty()) {
        targetDongle = dongles.front();
        matched = true;
      }
      if (matched && targetDongle.firmware != 0) break;
    }
    if (dongles.empty()) {
      return Err("未检测到 Doorman 接收器");
    }
    if (!matched) {
      std::string seen;
      for (const auto& d : dongles) {
        if (!seen.empty()) seen += ", ";
        seen += d.serial.empty() ? "(无序列号)" : d.serial;
      }
      return Err("未检测到目标 Doorman 接收器 " + serial +
                 (seen.empty() ? std::string{} : "（当前在线: " + seen + "）"));
    }
    if (targetDongle.IndexRadio()) {
      return Err("不支持 Valve Index 头显内置无线电刷机");
    }
  }

  if (!g_job.Start([targetDongle, updateRadios](BackgroundJob& job) {
    return FlashReceiver(job, targetDongle, updateRadios);
  }, true, true, std::move(reservation))) {
    return Err("当前已有另一个刷写任务正在运行");
  }
  return Ok(g_job.Snapshot());
}

char* FlashWired(const json& params) {
  const fs::path steamvr = ResolveSteamVR(params);
  auto reservation = BackgroundJob::ReserveFlash(steamvr);
  if (lh::platform::OfflineRuntimeRunning()) {
    return Err("检测到 SteamVR 仍在运行，请先关闭 SteamVR 后再进行有线固件刷写");
  }
  const bool restore = params.value("restore", false);
  if (steamvr.empty()) return Err("有线刷写需要使用 SteamVR 工具链，请先确认 SteamVR 目录");

  std::vector<std::string> requestedSerials;
  auto addSerial = [&](const std::string& s) {
    if (!s.empty() && std::find(requestedSerials.begin(), requestedSerials.end(), s) == requestedSerials.end()) {
      requestedSerials.push_back(s);
    }
  };
  if (params.contains("serials") && params["serials"].is_array()) {
    for (const auto& v : params["serials"]) {
      if (v.is_string()) addSerial(v.get<std::string>());
    }
  }
  if (requestedSerials.empty() && params.contains("expectedDevices") && params["expectedDevices"].is_array()) {
    for (const auto& item : params["expectedDevices"]) {
      if (item.is_object()) addSerial(item.value("serial", std::string{}));
    }
  }

  if (requestedSerials.empty()) return Err("请扫描并选择要写入的目标设备");
  std::vector<openhouse::installer::WiredDevice> chosen;
  {
    std::lock_guard scanLock(g_scanMutex);
    if (!PauseAllUsbForJob()) {
      return Err("接收器后台线程未能及时释放 USB 句柄，已中止有线刷写以避免并发冲突");
    }
    ScopedReleaseAllHandles releaseAllGuard;
    // Skip probing USB Interface 2 (VrController HID) right before spawning lighthouse_watchman_update.
    const auto liveDevices = openhouse::installer::FindWiredDevicesEx(/*bootloadersOnly=*/false, /*probeRadioVersion=*/false);
    for (const auto& ser : requestedSerials) {
      auto it = std::find_if(liveDevices.begin(), liveDevices.end(), [&](const auto& d) { return d.serial == ser; });
      if (it == liveDevices.end()) {
        return Err("未检测到目标有线设备: " + ser);
      }
      if (it->model.family == openhouse::installer::RadioFamily::Unsupported) {
        return Err("不支持为该设备 (" + it->model.name + ") 刷写无线电固件");
      }
      if (params.contains("expectedDevices")) {
        const auto& expected = params["expectedDevices"];
        if (!expected.is_array() || expected.size() != requestedSerials.size() ||
            std::none_of(expected.begin(), expected.end(), [&](const json& item) {
              return item.is_object() && item.value("serial", std::string{}) == ser &&
                     (!item.contains("pid") || item["pid"] == it->pid) &&
                     (!item.contains("hwid") || item["hwid"] == it->model.hwid);
            })) return Err(ser + ": 设备连接已变化，已停止后续刷写。");
      }
      chosen.push_back(*it);
    }
    std::string uniqErr;
    if (!openhouse::installer::ValidateWiredFlashBatchUniqueness(liveDevices, chosen, &uniqErr)) {
      return Err(uniqErr);
    }
    std::error_code ec;
    for (const auto& d : chosen) {
      const fs::path img = restore
          ? openhouse::installer::StockRadioImage(steamvr, d.model.hwid)
          : openhouse::installer::OurRadioImage(d.model.family);
      if (img.empty() || !fs::is_regular_file(img, ec)) {
        return Err(d.serial + " (" + d.model.name + "): 缺少匹配的无线电固件镜像，已中止批量刷写");
      }
    }
  }
  if (chosen.empty()) return Err("未检测到可刷写的有线连接设备");

  if (!g_job.Start([chosen, steamvr, restore](BackgroundJob& job) {
    ScopedReleaseAllHandles releaseAllGuard;
    const auto stop = [&](const std::string& message) {
      job.Log(message);
      job.Fail(message);
      return false;
    };
    for (size_t i = 0; i < chosen.size(); ++i) {
      if (lh::platform::OfflineRuntimeRunning()) {
        return stop("检测到 SteamVR 或本地追踪服务仍在运行，已中止后续有线刷写");
      }
      const auto& d = chosen[i];
      // A preceding readback may have waited for USB re-enumeration. Recheck
      // later targets and serial-less updater constraints before another write.
      if (i) {
        ScopedReleaseAllHandles release;
        const auto live = openhouse::installer::FindWiredDevicesEx(false, false);
        if (std::none_of(live.begin(), live.end(), [&](const auto& item) {
              return item.serial == d.serial && item.pid == d.pid && item.model.hwid == d.model.hwid &&
                     item.bootloader == d.bootloader;
            })) return stop(d.serial + ": 设备连接已变化，已停止后续刷写。");
        std::string reason;
        if (!openhouse::installer::ValidateWiredFlashBatchUniqueness(live, {d}, &reason)) return stop(reason);
      }
      const fs::path img = restore
          ? openhouse::installer::StockRadioImage(steamvr, d.model.hwid)
          : openhouse::installer::OurRadioImage(d.model.family);
      if (img.empty()) return stop(d.serial + ": 未找到匹配的无线电固件文件");
      job.Log(d.model.name + " (" + d.serial + "): 开始有线" +
              std::string(restore ? "恢复原厂固件" : "刷入 Doorman 无线电固件") +
              " (" + openhouse::installer::Utf8(img.filename()) + ")");
      std::string err;
      openhouse::installer::WiredReadback check;
      const bool ok = openhouse::installer::FlashWired(
          *job.FlashPermit(), steamvr, d, img,
          [&](float f, const std::string& st) {
            const float overall = (float(i) + f) / float(chosen.size());
            job.Status(overall, d.serial + ": " + st);
          },
          &err,
        [&](const std::string& line) { job.Log(line); }, &check);
      using openhouse::installer::WiredOutcome;
      if (check.outcome != WiredOutcome::NotRun) {
        job.RecordWiredCheck({{"serial", d.serial}, {"hwid", d.model.hwid}, {"pid", d.pid},
                              {"restore", restore}, {"expected", check.expected}, {"observed", check.observed},
                              {"state", check.outcome == WiredOutcome::Verified ? "verified" :
                                        check.outcome == WiredOutcome::Mismatch ? "mismatch" : "pending"}});
      }
      if (!ok || check.outcome != WiredOutcome::Verified) {
        if (i + 1 < chosen.size()) job.Log("已停止本批次后续刷写。");
        return stop(d.serial + ": " + err);
      }
      job.Log(d.serial + ": 已确认设备运行目标版本 " + FormatHex32(check.observed));
    }
    return true;
  }, true, true, std::move(reservation))) {
    return Err("当前已有另一个刷写任务正在运行");
  }
  return Ok(g_job.Snapshot());
}

char* ExitWiredBootloader(const json& params) {
  const fs::path steamvr = ResolveSteamVR(params);
  auto reservation = BackgroundJob::ReserveFlash(steamvr);
  if (lh::platform::OfflineRuntimeRunning()) {
    return Err("检测到 SteamVR 仍在运行，请先关闭 SteamVR 后再修复退出 Bootloader");
  }
  if (steamvr.empty()) return Err("退出 Bootloader 需要使用 SteamVR 工具链，请先确认 SteamVR 目录");

  if (!g_job.Start([steamvr](BackgroundJob& job) {
    if (lh::platform::OfflineRuntimeRunning()) {
      job.Fail("检测到 SteamVR 或本地追踪服务仍在运行，已中止退出 Bootloader");
      return false;
    }
    job.Log("正在执行 Watchman v3 Bootloader 退出指令 (-Rw3)...");
    std::string err;
    const bool ok = openhouse::installer::ExitWatchmanBootloader(
        *job.FlashPermit(), steamvr,
        [&](float f, const std::string& st) { job.Status(f, st); },
        &err,
        [&](const std::string& line) { job.Log(line); });
    if (!ok) {
      const std::string errText = err.empty() ? "退出 Watchman v3 Bootloader 失败" : err;
      job.Log("退出 Bootloader 失败: " + errText);
      job.Fail(errText);
      return false;
    }
    job.Log("Watchman v3 设备已退出 Bootloader 模式并恢复正常 USB 模式");
    job.Status(1.0f, "已退出 Bootloader 模式");
    return true;
  }, true, true, std::move(reservation))) {
    return Err("当前已有另一个刷写任务正在运行");
  }
  return Ok(g_job.Snapshot());
}

char* FlashWireless(const json& params) {
  const fs::path steamvr = ResolveSteamVR(params);
  auto reservation = BackgroundJob::ReserveFlash(steamvr);
  if (lh::platform::OfflineRuntimeRunning()) {
    return Err("检测到 SteamVR 仍在运行，请先关闭 SteamVR 后再进行无线固件刷写");
  }
  const bool restore = params.value("restore", false);
  if (restore && steamvr.empty()) return Err("还原原厂无线电固件需要指定 SteamVR 目录");
  const int stockIdx = params.value("stockModelIndex", -1);

  std::vector<std::string> requestedKeys;
  auto addKey = [&](const std::string& k) {
    if (!k.empty() && std::find(requestedKeys.begin(), requestedKeys.end(), k) == requestedKeys.end()) {
      requestedKeys.push_back(k);
    }
  };
  if (params.contains("keys") && params["keys"].is_array()) {
    for (const auto& k : params["keys"]) {
      if (k.is_string()) addKey(k.get<std::string>());
    }
  }
  if (requestedKeys.empty() && params.contains("expectedDevices") && params["expectedDevices"].is_array()) {
    for (const auto& item : params["expectedDevices"]) {
      if (item.is_object()) addKey(item.value("key", std::string{}));
    }
  }

  if (requestedKeys.empty()) return Err("请扫描并选择要写入的目标设备");
  std::vector<std::pair<openhouse::installer::WirelessDevice, fs::path>> chosen;
  {
    std::lock_guard scanLock(g_scanMutex);
    if (!PauseAllUsbForJob()) {
      return Err("接收器后台线程未能及时释放 USB 句柄，请稍后重试无线刷写");
    }
    ScopedReleaseAllHandles releaseAllGuard;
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

    for (const auto& key : requestedKeys) {
      auto it = std::find_if(allWireless.begin(), allWireless.end(), [&](const auto& d) { return d.Key() == key; });
      if (it == allWireless.end()) {
        return Err("目标无线设备当前不在线或已断开: " + key);
      }
      const auto& live = *it;
      if (live.model.family == openhouse::installer::RadioFamily::Unsupported) {
        return Err("不支持为该设备 (" + live.model.name + ") 刷写无线电固件");
      }
      const fs::path img = pickImage(live);
      if (img.empty()) {
        return Err("未找到与设备型号 " + live.model.name + " 匹配的无线电固件镜像");
      }
      chosen.emplace_back(live, img);
    }
  }
  if (chosen.empty()) return Err("未找到匹配的在线无线设备或对应原厂固件");

  if (!g_job.Start([chosen](BackgroundJob& job) {
    ScopedReleaseAllHandles releaseAllGuard;
    if (lh::platform::OfflineRuntimeRunning()) {
      job.Fail("检测到 SteamVR 仍在运行，请先关闭 SteamVR 后再进行无线固件刷写");
      return false;
    }
    bool allOk = true;
    for (size_t i = 0; i < chosen.size(); ++i) {
      if (i > 0 && lh::platform::OfflineRuntimeRunning()) {
        const std::string msg = "检测到 SteamVR 或本地追踪服务在批量刷写中途启动，已中止后续无线刷写";
        job.Log(msg);
        job.Fail(msg);
        return false;
      }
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
      job.Log(dev.model.name + " (" + dev.serial + (ok ? "): 固件已暂存，下次开机后核验版本" : "): 失败 - " + err));
      if (!ok) {
        job.Fail(dev.serial + ": " + err);
        allOk = false;
      }
    }
    return allOk;
  }, true, true, std::move(reservation))) {
    return Err("当前已有另一个刷写任务正在运行");
  }
  return Ok(g_job.Snapshot());
}

}  // namespace

bool FlashBatchUsbReceiver(BackgroundJob& job, const std::string& serial, int boardId, bool& skipped) {
  ScopedReleaseAllHandles release;
  const auto list = openhouse::installer::FindDoormanDongles();
  const auto selected = [&](const auto& d) { return OtaUsbSerialMatches(d.serial, serial); };
  if (std::count_if(list.begin(), list.end(), selected) != 1) throw std::runtime_error("目标接收器已离线或身份不唯一");
  const auto& d = *std::find_if(list.begin(), list.end(), selected);
  const auto* board = d.ExactBoard();
  if (!board || d.IndexRadio() || d.board != boardId || !d.firmware) throw std::runtime_error("接收器板型、布局或在线身份已变化");
  const auto fw = lh::dongle_firmware::Version(DongleFwFolder(), *board);
  const auto ext = lh::dongle_firmware::ExtensionVersion(DongleFwFolder(), *board);
  if (!fw) throw std::runtime_error("未找到该板型的固件版本");
  skipped = d.firmware > fw || (d.firmware == fw && d.xjbExtension >= ext);
  if (skipped) return true;
  if (!FlashReceiver(job, d, false, true)) return false;
  // Do not advance the queue on a bootloader timeout or on the appearance of another board.
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(6);
  do {
    openhouse::installer::ReleaseAllDeviceHandles();
    for (const auto& live : openhouse::installer::FindDoormanDongles())
      if (selected(live) && live.board == boardId && live.softDeviceBuild == d.softDeviceBuild &&
          live.firmware == fw && live.xjbExtension >= ext) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(200));
  } while (std::chrono::steady_clock::now() < deadline);
  throw std::runtime_error("已提交固件，但未确认原接收器重连和目标版本，请检查设备");
}

char* DispatchFirmware(const std::string& method, const json& params) {
  if (method == "firmware.flash_ota_batch") return StartOtaBatch(params);
  if (method == "firmware.scan_usb") return ScanUsb(params);
  if (method == "firmware.scan_all") return ScanAll(params);
  if (method == "firmware.flash_basestation") return FlashBasestation(params);
  if (method == "firmware.flash_dongle_uf2") return FlashDongleUf2(params);
  if (method == "firmware.flash_dongle_dfu") return FlashDongleDfu(params);
  if (method == "firmware.flash_slimevr") return FlashSlimevr(params);
  if (method == "firmware.flash_dongle_existing") return FlashDongleExisting(params);
  if (method == "firmware.flash_wired") return FlashWired(params);
  if (method == "firmware.exit_wired_bootloader") return ExitWiredBootloader(params);
  if (method == "firmware.flash_wireless") return FlashWireless(params);
  return Err("Unknown bridge method: " + method);
}
}  // namespace xjb::bridge
