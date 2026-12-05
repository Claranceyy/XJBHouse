#include "bridge_runtime.hpp"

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

bool Uf2HasSoftDevice(const openhouse::installer::Uf2Drive& d) {
  const std::string sd = lh::slimevr_flash::Upper(lh::slimevr_flash::Trim(d.softDevice));
  return !sd.empty() && sd != "NOT FOUND" && sd != "NONE";
}

std::string FormatUf2Label(const openhouse::installer::Uf2Drive& d) {
  std::string text;
  if (!d.model.empty()) text = d.model;
  if (!d.board.empty()) {
    if (!text.empty()) text += " / ";
    text += d.board;
  }
  if (text.empty()) text = d.name.empty() ? "UF2 刷机盘" : d.name;
  if (Uf2HasSoftDevice(d)) {
    text += " (UF2 · " + lh::slimevr_flash::Trim(d.softDevice) + ")";
  } else {
    text += " (UF2)";
  }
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

std::set<std::string> OnlineDongleSerials() {
  std::set<std::string> seen;
  for (const auto& d : openhouse::installer::FindDoormanDongles()) seen.insert(lh::slimevr_flash::NormalizeSerial(d.serial));
  return seen;
}

bool VerifyExpectedDoormanAfterFlash(BackgroundJob& job, const std::string& expectedSerial, int board, bool softDevice,
                                     const std::set<std::string>& serialsBefore, const std::string& expectedLocation) {
  if (expectedSerial.empty() && expectedLocation.empty()) { job.Fail("缺少目标设备身份，无法核验刷写结果"); return false; }
  const auto start = std::chrono::steady_clock::now();
  const auto limit = std::chrono::seconds(20);
  for (;;) {
    const auto elapsed = std::chrono::steady_clock::now() - start;
    if (elapsed >= limit) break;
    const float frac = std::chrono::duration<float>(elapsed) / std::chrono::duration<float>(limit);
    job.Status(0.8f + 0.2f * frac, "正在等待目标接收器重启并核验身份...");
    for (const auto& d : openhouse::installer::FindDoormanDongles()) {
      if (d.board != board || d.softDeviceBuild != softDevice || !d.Board()) continue;
      const auto pkgVer = lh::dongle_firmware::Version(DongleFwFolder(), *d.Board());
      const auto ext = lh::dongle_firmware::ExtensionVersion(DongleFwFolder(), *d.Board());
      if (!pkgVer || d.xjbExtension < ext) continue;
      const lh::slimevr_flash::DoormanProbe probe{d.serial, d.board, d.firmware};
      const std::string loc = expectedLocation.empty() ? std::string{} : lh::dfu::DoormanUsbLocation(d.serial);
      if (lh::slimevr_flash::MatchesExpectedDoorman(probe, expectedSerial, board, pkgVer,
                                                    serialsBefore, expectedLocation, loc)) {
        char buf[128];
        std::snprintf(buf, sizeof buf, "%s 已就绪 (固件版本 %04X)", DongleLabel(d).c_str(), d.firmware);
        job.Log(buf);
        job.Status(1.0f, "刷写并核验完成");
        return true;
      }
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(120));
  }
  job.Fail("刷写后未检测到目标接收器重新上线（或固件版本/板型不匹配），请重新插拔检查");
  return false;
}

bool DoFlashUf2(BackgroundJob& job, const openhouse::installer::Uf2Drive& drive, int board,
                const std::string& expectedSerial = {}, const std::set<std::string>& serialsBefore = {},
                const std::string& expectedLocation = {}) {
  const lh::doorman_boards::Board* b = nullptr;
  std::string error;
  if (!lh::slimevr_flash::ValidateUf2Layout(board, drive.softDevice, &b, &error)) {
    job.Fail(error);
    return false;
  }
  const fs::path boardZip = DongleFwFolder() / lh::doorman_boards::ZipName(*b);
  std::error_code ec;
  if (!fs::is_regular_file(boardZip, ec)) {
    job.Fail("未找到对应板型的 UF2 固件包: " + lh::doorman_boards::ZipName(*b));
    return false;
  }
  job.Log("使用固件包: " + lh::doorman_boards::ZipName(*b));
  if (!openhouse::installer::CopyUf2(drive, boardZip, &error, [&](float f) { job.Status(f * 0.8f, "正在写入 UF2 分区..."); })) {
    job.Fail(error);
    return false;
  }
  return VerifyExpectedDoormanAfterFlash(job, expectedSerial, board, b->softdevice, serialsBefore, expectedLocation);
}

bool DoFlashNordicDfu(BackgroundJob& job, const lh::dfu::BootloaderPort& boot, int board,
                      const std::string& expectedSerial = {}, const std::set<std::string>& serialsBefore = {},
                      const std::string& expectedLocation = {}) {
  const auto* b = lh::doorman_boards::Find(board, false);
  const fs::path file = InstallImageForBoard(board, false);
  if (!b || file.empty()) {
    job.Fail("未找到对应板型的 HEX 固件镜像 (firmwares/dongle)");
    return false;
  }
  job.Log("使用固件包: " + lh::doorman_boards::ZipName(*b));
  lh::dfu::Image image;
  std::string error;
  if (!lh::dfu::LoadHex(openhouse::installer::Utf8(file), 0x1000, 0x10000, &image, &error)) {
    job.Fail(error);
    return false;
  }
  if (image.base != 0x1000) {
    job.Fail("固件基址不匹配 Nordic Open DFU Bootloader (0x1000)");
    return false;
  }
  job.Log("串口 DFU 端口: " + boot.port);
  const auto samePort = [&] { return openhouse::installer::DfuPortStillConnected(boot); };
  if (!lh::dfu::Flash(boot.port, image, [&](float f) { job.Status(f * 0.8f, "正在通过串口 DFU 刷写..."); }, &error, nullptr, samePort)) {
    job.Fail(error);
    return false;
  }
  return VerifyExpectedDoormanAfterFlash(job, expectedSerial, board, b->softdevice, serialsBefore, expectedLocation);
}

bool TransitionAndFlash(BackgroundJob& job, int boardId, const std::string& expectedSoc, bool isNordicDfu,
                        const std::string& serial, const std::string& location, const std::set<std::string>& serialsBefore,
                        const std::function<bool(std::string*)>& enter) {
  openhouse::installer::ReceiverBootloader target;
  std::string error;
  job.Status(0.08f, "正在等待所选接收器进入刷机模式...");
  if (!openhouse::installer::EnterReceiverBootloader(isNordicDfu, expectedSoc, serial, location, enter, &target, &error)) {
    job.Fail(error);
    return false;
  }
  if (const auto* port = std::get_if<lh::dfu::BootloaderPort>(&target))
    return DoFlashNordicDfu(job, *port, boardId, serial, serialsBefore, location);
  return DoFlashUf2(job, std::get<openhouse::installer::Uf2Drive>(target), boardId, serial, serialsBefore, location);
}

char* ScanAll(const json& params) {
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
    bs.push_back({{"name", d.name}, {"mount", openhouse::installer::Utf8(d.mount)}, {"device", d.device}, {"usbSerial", d.usbSerial},
                  {"usbPort", d.usbPort}, {"attachment", d.attachment}});
  }

  json uf2 = json::array();
  for (const auto& d : openhouse::installer::FindUf2Drives()) {
    uf2.push_back({
      {"name", d.name},
      {"mount", openhouse::installer::Utf8(d.mount)},
      {"board", d.board},
      {"model", d.model},
      {"softDevice", Uf2HasSoftDevice(d)},
      {"softDeviceText", d.softDevice},
      {"usbSerial", d.usbSerial}, {"usbPort", d.usbPort}, {"attachment", d.attachment},
      {"is52833", d.is52833},
      {"is52840", d.is52840}
    });
  }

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

  json dfuPorts = json::array();
  json dfuDevices = json::array();
  for (const auto& p : lh::dfu::FindBootloaderPortsWithIdentity()) {
    dfuPorts.push_back(p.port);
    dfuDevices.push_back({{"port", p.port}, {"serial", p.serial}, {"location", p.location}});
  }

  json dongles = json::array();
  for (const auto& d : openhouse::installer::FindDoormanDongles()) {
    const auto* b = d.Board();
    const auto version = b ? lh::dongle_firmware::Version(DongleFwFolder(), *b) : 0;
    const auto ext = b ? lh::dongle_firmware::ExtensionVersion(DongleFwFolder(), *b) : 0;
    const bool needsFw = version && (d.firmware < version || (d.firmware == version && d.xjbExtension < ext));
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
    {"indexRadios", idxRadios},
    {"pickedIndexRadio", openhouse::installer::PickIndexRadio(idxRadios)},
    {"indexBootloaders", idxBoot},
    {"wiredDevices", wired},
    {"wirelessDevices", wireless},
    {"stockModels", stockModels}
  });
}

char* FlashBasestation(const json& params) {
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
    openhouse::installer::Drive expected;
    expected.mount = openhouse::installer::Path(mount);
    expected.usbSerial = params.value("expectedSerial", std::string{});
    expected.usbPort = params.value("expectedPort", std::string{});
    expected.attachment = params.value("expectedAttachment", std::string{});
    const auto* matched = openhouse::installer::MatchBaseStation(expected, drives);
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
        "无法核对所选基站的 USB 身份或连接已变化，请仅连接目标基站并重新扫描。"
      });
    }
    target = *matched;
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

char* FlashDongleUf2(const json& params) {
  if (g_job.Running()) return Err("当前已有另一个刷写任务正在运行");
  const int board = params.value("board", -1);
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

    const lh::doorman_boards::Board* selectedBoard = nullptr;
    std::string layoutErr;
    if (!lh::slimevr_flash::ValidateUf2Layout(board, target.softDevice, &selectedBoard, &layoutErr)) {
      return ErrDeviceMismatch({
        openhouse::installer::Utf8(target.mount),
        FormatBoardLabel(selectedMeta, board),
        FormatUf2Label(target),
        "UF2 SoftDevice 布局严格校验不通过：" + layoutErr
      });
    }
    if (!selectedBoard || std::strcmp(selectedBoard->bootloader, "uf2") != 0) {
      return ErrDeviceMismatch({
        openhouse::installer::Utf8(target.mount),
        FormatBoardLabel(selectedBoard, board),
        FormatUf2Label(target),
        "当前选中的接收器型号使用 " + BootloaderDisplay(selectedBoard ? selectedBoard->bootloader : nullptr) +
            " 方式，与实际接入的 UF2 刷机盘不匹配。"
      });
    }

    const std::string expectedSerial = params.value("expectedSerial", std::string{});
    const std::string expectedPort = params.value("expectedPort", std::string{});
    const std::string expectedAttachment = params.value("expectedAttachment", std::string{});
    if (!lh::slimevr_flash::SerialMatches(target.usbSerial, expectedSerial) ||
        (!expectedPort.empty() && target.usbPort != expectedPort) ||
        (!expectedAttachment.empty() && target.attachment != expectedAttachment)) {
      return Err("无法核对 UF2 接收器的序列号或 USB 连接已更换，请重新扫描");
    }
    if ((!expectedBoard.empty() && target.board != expectedBoard) ||
        (!expectedModel.empty() && target.model != expectedModel) ||
        (hasExpectedSd && Uf2HasSoftDevice(target) != expectedSd)) {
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

  if (!g_job.Start([target, board](BackgroundJob& job) { return DoFlashUf2(job, target, board, target.usbSerial, {}, target.usbPort); })) {
    return Err("当前已有另一个刷写任务正在运行");
  }
  return Ok(g_job.Snapshot());
}

char* FlashDongleDfu(const json& params) {
  if (g_job.Running()) return Err("当前已有另一个刷写任务正在运行");
  const int board = params.value("board", -1);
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

  const auto serial = params.value("expectedSerial", std::string{});
  const auto location = params.value("expectedLocation", std::string{});
  if (port.empty() || (serial.empty() && location.empty())) return Err("请选择可核对 USB 身份的 DFU 接收器");
  {
    std::lock_guard scanLock(g_scanMutex);
    PauseAllUsbForJob();
    const auto ports = lh::dfu::FindBootloaderPortsWithIdentity();
    if (std::none_of(ports.begin(), ports.end(), [&](const auto& p) {
      return p.port == port && (serial.empty() || p.serial == serial) &&
             (location.empty() || p.location == location);
    })) return Err("所选 DFU 接收器已断开或身份发生变化，请重新扫描");
  }
  if (!g_job.Start([port, board, serial, location](BackgroundJob& job) {
    const auto before = OnlineDongleSerials();
    const bool deviceAddress = lh::slimevr_flash::NormalizeSerial(serial).size() == 12;
    if (deviceAddress && location.empty()) { job.Fail("此串口缺少重启后可核验的 USB 位置"); return false; }
    return DoFlashNordicDfu(job, {port, serial, location}, board, deviceAddress ? std::string{} : serial, before, location);
  })) {
    return Err("当前已有另一个刷写任务正在运行");
  }
  return Ok(g_job.Snapshot());
}

char* FlashSlimevr(const json& params) {
  if (g_job.Running()) return Err("当前已有另一个刷写任务正在运行");
  const std::string port = params.value("port", std::string{});
  lh::dfu::SlimeVrPort target;
  const lh::doorman_boards::Board* board = nullptr;
  std::set<std::string> serialsBefore;
  {
    std::lock_guard scanLock(g_scanMutex);
    PauseAllUsbForJob();
    const auto found = lh::dfu::FindSlimeVrReceivers();
    bool matched = false;
    for (const auto& p : found) {
      if (p.port != port || port.empty()) continue;
      const auto serial = params.value("expectedSerial", std::string{});
      const auto location = params.value("expectedLocation", std::string{});
      if ((serial.empty() && location.empty()) || (!serial.empty() && serial != p.serial) ||
          (!location.empty() && location != p.location) || params.value("expectedBoard", "") != p.board ||
          params.value("expectedTarget", "") != p.target) return Err("SlimeVR 接收器身份或板型已变化，请重新扫描");
      target = p; matched = true; break;
    }
    if (!matched) return Err("未检测到目标 SlimeVR nRF 接收器 (1209:7690)");
    if (const std::string why = lh::doorman_boards::SlimeVrUnsupportedReason(target.board, target.target); !why.empty()) return Err(why);
    board = lh::doorman_boards::BySlimeVrBoard(target.board, target.target);
    if (!board) return Err("未识别的 SlimeVR 接收器板型: " + target.board);
    std::string idErr;
    if (!lh::slimevr_flash::HasVerificationIdentity(target.serial, target.location, *board, &idErr)) {
      return Err(idErr);
    }
    for (const auto& d : openhouse::installer::FindDoormanDongles()) {
      serialsBefore.insert(lh::slimevr_flash::NormalizeSerial(d.serial));
    }
  }
  const int boardId = board->id;
  const std::string expectedSoc = board->soc;
  const bool isNordicDfu = std::strcmp(board->bootloader, "nordic_dfu") == 0;
  if (!g_job.Start([target, boardId, expectedSoc, isNordicDfu, serialsBefore](BackgroundJob& job) {
    return TransitionAndFlash(job, boardId, expectedSoc, isNordicDfu, target.serial, target.location, serialsBefore,
      [&](std::string* err) { return lh::dfu::SendSlimeVrDfu(target, err); });
  })) {
    return Err("当前已有另一个刷写任务正在运行");
  }
  return Ok(g_job.Snapshot());
}

char* FlashDongleExisting(const json& params) {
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
    auto it = std::find_if(dongles.begin(), dongles.end(), [&](const auto& d) { return !serial.empty() && d.serial == serial; });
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
    const auto* board = targetDongle.Board();
    if (!board || !targetDongle.firmware) { job.Fail("接收器板型或固件未应答"); return false; }
    const auto packagedFw = lh::dongle_firmware::Version(DongleFwFolder(), *board);
    const auto extension = lh::dongle_firmware::ExtensionVersion(DongleFwFolder(), *board);
    if (!packagedFw) { job.Fail("缺少所选板型的固件版本"); return false; }
    if (targetDongle.firmware > packagedFw) { job.Fail("接收器固件高于当前包，已中止降级"); return false; }
    const auto location = lh::dfu::DoormanUsbLocation(targetDongle.serial);
    const auto before = OnlineDongleSerials();

    if (updateRadios) {
      const auto slots = openhouse::installer::ScanDongleSlots(targetDongle);
      for (const auto& s : slots) {
        if (!s.answered || !s.device.model.known || !openhouse::installer::IsDoormanRadio(s.device.radioVersion)) continue;
        const uint32_t ourVer = openhouse::installer::OurRadioVersion(s.device.model.family);
        if (!ourVer) { job.Fail("缺少槽位 " + std::to_string(s.slot + 1) + " 对应的无线电固件"); return false; }
        if (s.device.radioVersion >= ourVer) continue;
        openhouse::installer::RadioImage rImg;
        std::string err;
        if (!openhouse::installer::LoadRadioImage(openhouse::installer::OurRadioImage(s.device.model.family), &rImg, &err)) {
          job.Fail("槽位 " + std::to_string(s.slot + 1) + " 的无线电固件读取失败: " + err);
          return false;
        }
        job.Log("正在无线升级槽位 " + std::to_string(s.slot + 1) + " (" + s.device.serial + ")...");
        if (openhouse::installer::FlashWireless(s.device, rImg, [&](float f, const std::string& st) {
              job.Status(f * 0.45f, "无线升级槽位 " + std::to_string(s.slot + 1) + ": " + st);
            }, &err)) {
          job.Log("槽位 " + std::to_string(s.slot + 1) + " 固件已暂存，下次开机后核验版本");
        } else {
          job.Fail("槽位 " + std::to_string(s.slot + 1) + " 无线升级未完成: " + err);
          return false;
        }
      }
    }

    if (targetDongle.firmware == packagedFw && targetDongle.xjbExtension >= extension) {
      job.Log("接收器本身已是最新固件版本");
      job.Status(1.0f, "升级完成");
      return true;
    }

    if (targetDongle.IndexRadio()) {
      std::string err;
      const fs::path img = IndexImageFile();
      const std::string pkg = openhouse::installer::IndexRadioPackage(openhouse::installer::Utf8(steamvr));
      if (!openhouse::installer::FlashIndexRadio(targetDongle.serial, [targetDongle] { return openhouse::installer::RebootToBootloader(targetDongle); },
                                                 openhouse::installer::Utf8(img), pkg,
                                                 [&](float p, const std::string& st) { job.Status(0.45f + p * 0.4f, st); }, &err)) {
        job.Fail(err);
        return false;
      }
      return VerifyExpectedDoormanAfterFlash(job, targetDongle.serial, targetDongle.board, targetDongle.softDeviceBuild, before, location);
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
      return VerifyExpectedDoormanAfterFlash(job, targetDongle.serial, targetDongle.board, targetDongle.softDeviceBuild, before, location);
    }

    return TransitionAndFlash(job, targetDongle.board, board->soc, targetDongle.NordicDfu(), targetDongle.serial,
      location, before, [&](std::string* err) {
        if (openhouse::installer::RebootToBootloader(targetDongle)) return true;
        *err = "无法切换接收器至 Bootloader 模式"; return false;
      });
  })) {
    return Err("当前已有另一个刷写任务正在运行");
  }
  return Ok(g_job.Snapshot());
}

char* FlashIndexRadio(const json& params) {
  if (g_job.Running()) return Err("当前已有另一个刷写任务正在运行");
  const std::string serial = params.value("serial", std::string{});
  const bool restore = params.value("restore", false);
  const bool fromBootloader = params.value("fromBootloader", false);
  if (serial.empty()) return Err("请选择目标 Index 无线电后重试");
  const fs::path steamvr = ResolveSteamVR(params);
  if (steamvr.empty()) return Err("未找到有效的 SteamVR 目录");
  const std::string pkg = openhouse::installer::IndexRadioPackage(openhouse::installer::Utf8(steamvr));
  const fs::path img = IndexImageFile();
  if (pkg.empty()) return Err("未找到 SteamVR Index 无线电基准固件包");
  if (!restore) return Err("当前内置 Index 镜像没有与之匹配的厂商签名包");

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
    std::string err, chip;
    auto enterFn = [serial, fromBootloader]() -> bool {
      if (fromBootloader) return true;
      return openhouse::installer::TriggerIndexRadioDfu(serial);
    };
    if (!openhouse::installer::FlashIndexRadio(serial, enterFn, restore ? std::string{} : openhouse::installer::Utf8(img), pkg,
                                               [&](float f, const std::string& st) { job.Status(f * 0.85f, st); }, &err, &chip)) {
      job.Fail(err);
      return false;
    }
    for (int i = 0; i < 80; ++i) {
      const auto radios = openhouse::installer::FindIndexRadios();
      if (std::any_of(radios.begin(), radios.end(), [&](const auto& r) {
        return UpperAscii(r.substr(0, r.find('-'))) == chip;
      })) { job.Status(1.0f, "已恢复原厂固件，目标 Index 无线电已重新枚举"); return true; }
      std::this_thread::sleep_for(std::chrono::milliseconds(250));
    }
    job.Fail("固件已发送，但未检测到目标 Index 无线电重新上线");
    return false;
  })) {
    return Err("当前已有另一个刷写任务正在运行");
  }
  return Ok(g_job.Snapshot());
}

char* FlashWired(const json& params) {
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

  if (expected.empty()) return Err("请扫描并选择要写入的目标设备");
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

char* FlashWireless(const json& params) {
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

  if (expected.empty()) return Err("请扫描并选择要写入的目标设备");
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
          (!exp.serial.empty() && live.serial != exp.serial) ||
          (!exp.dongle.empty() && live.dongle != exp.dongle) ||
          (exp.slot >= 0 && live.slot != exp.slot) ||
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
      job.Log(dev.model.name + " (" + dev.serial + (ok ? "): 固件已暂存，下次开机后核验版本" : "): 失败 - " + err));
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

}  // namespace

char* DispatchFirmware(const std::string& method, const json& params) {
  if (method == "firmware.scan_all") return ScanAll(params);
  if (method == "firmware.flash_basestation") return FlashBasestation(params);
  if (method == "firmware.flash_dongle_uf2") return FlashDongleUf2(params);
  if (method == "firmware.flash_dongle_dfu") return FlashDongleDfu(params);
  if (method == "firmware.flash_slimevr") return FlashSlimevr(params);
  if (method == "firmware.flash_dongle_existing") return FlashDongleExisting(params);
  if (method == "firmware.flash_index_radio") return FlashIndexRadio(params);
  if (method == "firmware.flash_wired") return FlashWired(params);
  if (method == "firmware.flash_wireless") return FlashWireless(params);
  return Err("Unknown bridge method: " + method);
}
}  // namespace xjb::bridge
