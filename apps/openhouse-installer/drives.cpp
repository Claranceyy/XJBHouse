#include "drives.hpp"
#include "common/nordic_dfu.hpp"
#include "common/slimevr_flash.hpp"

#include <nlohmann/json.hpp>

#include <algorithm>
#include <cctype>
#include <cstring>
#include <fstream>
#include <sstream>

#ifdef _WIN32
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#elif _WIN32_WINNT < 0x0601
#undef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <initguid.h>
#include <winioctl.h>
#include <setupapi.h>
#include <cfgmgr32.h>
#include <devpkey.h>
#else
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <unistd.h>
#include <cstdlib>
#endif

#include "platform/platform.hpp"

namespace openhouse::installer {
namespace {

constexpr const char* kBaseLabel = "CRP DISABLD";
constexpr size_t kBaseFlash = 131072;

#ifdef _WIN32
// Suppresses modal Windows "Insert a disk / No Disk" dialogs when probing empty card readers
// or accessing removable UF2/LPC bootloader volumes that detach mid-transfer.
class ScopedSuppressCriticalErrors {
 public:
  ScopedSuppressCriticalErrors() {
    DWORD oldMode = 0;
    if (SetThreadErrorMode(SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX, &oldMode)) {
      oldMode_ = oldMode;
      active_ = true;
    }
  }
  ~ScopedSuppressCriticalErrors() {
    if (active_) {
      DWORD unused = 0;
      SetThreadErrorMode(oldMode_, &unused);
    }
  }
  ScopedSuppressCriticalErrors(const ScopedSuppressCriticalErrors&) = delete;
  ScopedSuppressCriticalErrors& operator=(const ScopedSuppressCriticalErrors&) = delete;

 private:
  DWORD oldMode_ = 0;
  bool active_ = false;
};
#else
struct ScopedSuppressCriticalErrors {};
#endif

#ifdef _WIN32
bool IsSmallUsbFixedDrive(const wchar_t* root) {
  // Only allow fixed drives that sit on USB and look like a small bootloader volume (<= 64 MiB),
  // matching Linux's MountSmallRemovables cap so local disks / sleeping HDDs are never touched.
  const wchar_t volume[] = {L'\\', L'\\', L'.', L'\\', root[0], L':', 0};
  HANDLE h = CreateFileW(volume, 0, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr);
  if (h == INVALID_HANDLE_VALUE) return false;
  STORAGE_PROPERTY_QUERY query{};
  query.PropertyId = StorageDeviceProperty;
  query.QueryType = PropertyStandardQuery;
  BYTE descBuf[sizeof(STORAGE_DEVICE_DESCRIPTOR) + 256]{};
  DWORD bytes = 0;
  const bool gotBus = DeviceIoControl(h, IOCTL_STORAGE_QUERY_PROPERTY, &query, sizeof(query),
                                      descBuf, sizeof(descBuf), &bytes, nullptr) &&
                      bytes >= sizeof(STORAGE_DEVICE_DESCRIPTOR);
  const auto busType = gotBus ? reinterpret_cast<const STORAGE_DEVICE_DESCRIPTOR*>(descBuf)->BusType : BusTypeUnknown;
  CloseHandle(h);
  if (busType != BusTypeUsb) return false;

  ULARGE_INTEGER totalBytes{};
  if (!GetDiskFreeSpaceExW(root, nullptr, &totalBytes, nullptr)) return false;
  constexpr ULONGLONG kMaxBootloaderBytes = 64ULL * 1024 * 1024;
  return totalBytes.QuadPart > 0 && totalBytes.QuadPart <= kMaxBootloaderBytes;
}

std::vector<Drive> AllDrives() {
  std::vector<Drive> out;
  const DWORD mask = GetLogicalDrives();
  for (int i = 2; i < 26; ++i) {  // from C:, skipping floppies
    if (!(mask & (1u << i))) continue;
    wchar_t root[] = {wchar_t(L'A' + i), L':', L'\\', 0};
    const UINT type = GetDriveTypeW(root);
    if (type != DRIVE_REMOVABLE && !(type == DRIVE_FIXED && IsSmallUsbFixedDrive(root))) continue;
    Drive d;
    d.mount = root;
    d.name = std::string(1, char('A' + i)) + ":";
    out.push_back(d);
  }
  return out;
}
std::string Label(const Drive& d) {
  wchar_t label[MAX_PATH + 1]{};
  if (!GetVolumeInformationW(d.mount.c_str(), label, MAX_PATH, nullptr, nullptr, nullptr, nullptr, 0)) return {};
  return Utf8(fs::path(label));
}
#else
// /proc/mounts escapes spaces as \040.
std::string Unescape(const std::string& s) {
  std::string out;
  for (size_t i = 0; i < s.size(); ++i) {
    if (s[i] == '\\' && i + 3 < s.size()) {
      out += char(std::strtol(s.substr(i + 1, 3).c_str(), nullptr, 8));
      i += 3;
    } else {
      out += s[i];
    }
  }
  return out;
}
std::vector<Drive> MountedDrives() {
  std::vector<Drive> out;
  std::string text;
  if (!ReadFile("/proc/mounts", &text)) return out;
  std::istringstream in(text);
  std::string device, mount, rest;
  while (in >> device >> mount && std::getline(in, rest)) {
    if (device.rfind("/dev/", 0) != 0) continue;
    Drive d;
    d.device = device;
    d.mount = Unescape(mount);
    d.name = device.substr(5);
    out.push_back(d);
  }
  return out;
}
std::string Mount(const std::string& device) {
  std::string where;
  RunProcess({"udisksctl", "mount", "--no-user-interaction", "-b", device}, [&](const std::string& l) {
    // "Mounted /dev/sdb at /run/media/user/LABEL"
    const size_t at = l.find(" at ");
    if (at != std::string::npos) {
      where = l.substr(at + 4);
      while (!where.empty() && (where.back() == '.' || where.back() == ' ')) where.pop_back();
    }
  });
  return where;
}
// Small removable USB disks not mounted yet: a base station or a dongle in its bootloader.
// Only those are mounted, never a user's other disks.
void MountSmallRemovables() {
  if (!HaveProgram("udisksctl")) return;
  std::vector<std::string> mounted;
  for (const auto& d : MountedDrives()) mounted.push_back(d.device);
  std::error_code ec;
  for (const auto& e : fs::directory_iterator("/sys/block", ec)) {
    const std::string name = Utf8(e.path().filename());
    if (name.rfind("sd", 0) != 0) continue;
    std::string removable, size;
    ReadFile(e.path() / "removable", &removable);
    ReadFile(e.path() / "size", &size);
    const long long sectors = std::atoll(size.c_str());
    if (removable.rfind("1", 0) != 0 || sectors <= 0 || sectors > 2 * 1024 * 64) continue;  // up to 64 MiB
    // The disk itself, or its one partition.
    std::string device = "/dev/" + name;
    for (const auto& part : fs::directory_iterator(e.path(), ec)) {
      const std::string partName = Utf8(part.path().filename());
      if (partName.rfind(name, 0) == 0 && partName != name) device = "/dev/" + partName;
    }
    if (std::find(mounted.begin(), mounted.end(), device) != mounted.end()) continue;
    Mount(device);
  }
}
std::string Label(const Drive& d) {
  std::error_code ec;
  // A by-label symlink can represent only one of two identical bootloader volumes.
  struct stat st{};
  if (stat(d.device.c_str(), &st) == 0 && S_ISBLK(st.st_mode)) {
    std::ifstream udev("/run/udev/data/b" + std::to_string(major(st.st_rdev)) + ":" + std::to_string(minor(st.st_rdev)));
    std::string line;
    while (std::getline(udev, line)) {
      if (line == R"(E:ID_FS_LABEL_ENC=CRP\x20DISABLD)" || line == "E:ID_FS_LABEL=CRP DISABLD")
        return kBaseLabel;
    }
  }
  for (const auto& e : fs::directory_iterator("/dev/disk/by-label", ec)) {
    const fs::path target = fs::canonical(e.path(), ec);
    if (!ec && target == d.device) {
      // by-label escapes spaces as \x20
      std::string label = Utf8(e.path().filename()), out;
      for (size_t i = 0; i < label.size(); ++i) {
        if (label.compare(i, 2, "\\x") == 0 && i + 3 < label.size()) {
          out += char(std::strtol(label.substr(i + 2, 2).c_str(), nullptr, 16));
          i += 3;
        } else {
          out += label[i];
        }
      }
      return out;
    }
  }
  return {};
}
std::vector<Drive> AllDrives() {
  MountSmallRemovables();
  return MountedDrives();
}
#endif

std::string Field(const std::string& info, const char* key) {
  const size_t at = info.find(key);
  if (at == std::string::npos) return {};
  size_t start = at + std::strlen(key);
  while (start < info.size() && (info[start] == ':' || info[start] == ' ')) ++start;
  const size_t end = info.find_first_of("\r\n", start);
  return info.substr(start, end == std::string::npos ? std::string::npos : end - start);
}
#ifdef _WIN32
bool StorageNumber(const wchar_t* path, STORAGE_DEVICE_NUMBER* number) {
  HANDLE h = CreateFileW(path, 0, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr);
  if (h == INVALID_HANDLE_VALUE) return false;
  DWORD bytes = 0;
  const bool ok = DeviceIoControl(h, IOCTL_STORAGE_GET_DEVICE_NUMBER, nullptr, 0,
                                  number, sizeof(*number), &bytes, nullptr) && bytes == sizeof(*number);
  CloseHandle(h);
  return ok;
}

void ReadUsbNode(DEVINST node, Drive* drive) {
  for (;;) {
    wchar_t id[MAX_DEVICE_ID_LEN]{};
    if (CM_Get_Device_IDW(node, id, MAX_DEVICE_ID_LEN, 0) != CR_SUCCESS) return;
    const std::wstring instance(id);
    if (instance.rfind(L"USB\\VID_", 0) == 0 && instance.find(L"&MI_") == std::wstring::npos) {
      const auto serial = instance.substr(instance.rfind(L'\\') + 1);
      // Without a USB serial Windows synthesizes a location-based ID containing '&'.
      DWORD caps = 0;
      ULONG capSize = sizeof(caps);
      if (!serial.empty() && serial.find(L'&') == std::wstring::npos &&
          CM_Get_DevNode_Registry_PropertyW(node, CM_DRP_CAPABILITIES, nullptr, &caps, &capSize, 0) == CR_SUCCESS &&
          (caps & CM_DEVCAP_UNIQUEID)) drive->usbSerial = Utf8(serial);
      wchar_t location[1024]{};
      ULONG size = sizeof(location);
      if (CM_Get_DevNode_Registry_PropertyW(node, CM_DRP_LOCATION_PATHS, nullptr, location, &size, 0) == CR_SUCCESS)
        drive->usbPort = Utf8(location);
      FILETIME arrival{};
      DEVPROPTYPE type = 0;
      size = sizeof(arrival);
      if (CM_Get_DevNode_PropertyW(node, &DEVPKEY_Device_LastArrivalDate, &type,
                                   reinterpret_cast<BYTE*>(&arrival), &size, 0) == CR_SUCCESS &&
          type == DEVPROP_TYPE_FILETIME && size == sizeof(arrival) && (arrival.dwHighDateTime || arrival.dwLowDateTime))
        drive->attachment = std::to_string(arrival.dwHighDateTime) + "-" + std::to_string(arrival.dwLowDateTime);
      return;
    }
    DEVINST parent;
    if (CM_Get_Parent(&parent, node, 0) != CR_SUCCESS) return;
    node = parent;
  }
}

void IdentifyDrive(Drive* drive) {
  const auto volume = std::wstring(L"\\\\.\\") + drive->mount.root_name().wstring();
  STORAGE_DEVICE_NUMBER wanted{};
  if (!StorageNumber(volume.c_str(), &wanted)) return;
  const auto devices = SetupDiGetClassDevsW(&GUID_DEVINTERFACE_DISK, nullptr, nullptr, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE);
  if (devices == INVALID_HANDLE_VALUE) return;
  SP_DEVICE_INTERFACE_DATA iface{sizeof(iface)};
  for (DWORD i = 0; SetupDiEnumDeviceInterfaces(devices, nullptr, &GUID_DEVINTERFACE_DISK, i, &iface); ++i) {
    DWORD bytes = 0;
    SetupDiGetDeviceInterfaceDetailW(devices, &iface, nullptr, 0, &bytes, nullptr);
    if (bytes < sizeof(SP_DEVICE_INTERFACE_DETAIL_DATA_W)) continue;
    std::vector<BYTE> buf(bytes);
    auto* detail = reinterpret_cast<SP_DEVICE_INTERFACE_DETAIL_DATA_W*>(buf.data());
    detail->cbSize = sizeof(*detail);
    SP_DEVINFO_DATA device{sizeof(device)};
    if (!SetupDiGetDeviceInterfaceDetailW(devices, &iface, detail, bytes, nullptr, &device)) continue;
    STORAGE_DEVICE_NUMBER disk{};
    if (StorageNumber(detail->DevicePath, &disk) && disk.DeviceType == wanted.DeviceType && disk.DeviceNumber == wanted.DeviceNumber) {
      ReadUsbNode(device.DevInst, drive);
      break;
    }
  }
  SetupDiDestroyDeviceInfoList(devices);
}
#else
void IdentifyDrive(Drive* drive) {
  std::error_code ec;
  const auto dev = fs::canonical(drive->device, ec);
  if (ec) return;
  auto node = fs::canonical(fs::path("/sys/class/block") / dev.filename(), ec);
  for (; !ec && node.has_relative_path(); node = node.parent_path()) {
    if (!fs::exists(node / "idVendor", ec)) continue;
    drive->usbPort = Utf8(node);
    std::string serial, bus, address;
    std::getline(std::ifstream(node / "serial"), serial);
    drive->usbSerial = lh::slimevr_flash::Upper(lh::slimevr_flash::Trim(serial));
    if (std::ifstream(node / "busnum") >> bus && std::ifstream(node / "devnum") >> address)
      drive->attachment = bus + "-" + address;
    break;
  }
}
#endif

std::vector<Drive> MountedBaseStations(const std::vector<Drive>& volumes) {
  std::vector<Drive> out;
  std::error_code ec;
  for (auto d : volumes) {
    if (Label(d) != kBaseLabel || fs::file_size(d.mount / "firmware.bin", ec) != kBaseFlash || ec) continue;
    IdentifyDrive(&d);
    out.push_back(std::move(d));
  }
  return out;
}
}  // namespace

std::vector<Drive> FindBaseStations() {
  ScopedSuppressCriticalErrors errorModeGuard;
  return MountedBaseStations(AllDrives());
}

bool ReadBaseStation(const Drive& d, std::string* image) {
  ScopedSuppressCriticalErrors errorModeGuard;
  // Straight from the device, not a cached copy.
#ifdef _WIN32
  HANDLE h = CreateFileW((d.mount / "firmware.bin").c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                         OPEN_EXISTING, FILE_FLAG_NO_BUFFERING, nullptr);
  if (h == INVALID_HANDLE_VALUE) return false;
  void* buffer = VirtualAlloc(nullptr, kBaseFlash, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  DWORD got = 0;
  const bool ok = buffer && ::ReadFile(h, buffer, DWORD(kBaseFlash), &got, nullptr) && got == kBaseFlash;
  if (ok) image->assign(static_cast<const char*>(buffer), kBaseFlash);
  if (buffer) VirtualFree(buffer, 0, MEM_RELEASE);
  CloseHandle(h);
  return ok;
#else
  int fd = open((d.mount / "firmware.bin").c_str(), O_RDONLY | O_NOFOLLOW | O_DIRECT);
  if (fd < 0) fd = open((d.mount / "firmware.bin").c_str(), O_RDONLY | O_NOFOLLOW);
  if (fd < 0) return false;
  void* buffer = nullptr;
  if (posix_memalign(&buffer, 4096, kBaseFlash) != 0) { close(fd); return false; }
  size_t total = 0;
  while (total < kBaseFlash) {
    const ssize_t n = pread(fd, static_cast<char*>(buffer) + total, kBaseFlash - total, off_t(total));
    if (n <= 0) break;
    total += size_t(n);
  }
  close(fd);
  const bool ok = total == kBaseFlash;
  if (ok) image->assign(static_cast<const char*>(buffer), kBaseFlash);
  free(buffer);
  return ok;
#endif
}

std::string CheckBaseStationImage(const std::string& image) {
  if (image.size() < 1024) return "it's too small to be base station firmware";
  if (image.size() > kBaseFlash) return "it's larger than the base station's 128 KiB flash";
  // The LPC11U37 refuses to boot an image whose first 8 words don't add up to zero.
  uint32_t sum = 0;
  for (int i = 0; i < 8; ++i) {
    uint32_t w;
    std::memcpy(&w, image.data() + 4 * i, 4);
    sum += w;
  }
  if (sum != 0) return "its vector checksum is wrong (it isn't base station firmware)";
  // A code read protection word at 0x2FC would lock out the USB bootloader for good.
  uint32_t crp;
  std::memcpy(&crp, image.data() + 0x2FC, 4);
  if (crp == 0x4E697370 || crp == 0x12345678 || crp == 0x87654321 || crp == 0x43218765)
    return "it would lock the base station's bootloader";
  return {};
}

fs::path SelectBaseStationImage(const fs::path& basestationDir, const fs::path& buildJsonPath) {
  std::string sourceCommit;
  const fs::path jsonFile =
      buildJsonPath.empty() ? basestationDir.parent_path().parent_path() / "BUILD.json" : buildJsonPath;
  std::string text;
  if (ReadFile(jsonFile, &text)) {
    const nlohmann::json j = nlohmann::json::parse(text, nullptr, false);
    if (j.is_object() && j.contains("source_commit") && j["source_commit"].is_string()) {
      sourceCommit = j["source_commit"].get<std::string>();
    }
  }
  std::vector<BaseStationImageCandidate> candidates;
  std::error_code ec;
  for (const auto& e : fs::directory_iterator(basestationDir, ec)) {
    std::error_code entryEc;
    if (!e.is_regular_file(entryEc) || entryEc) continue;
    const auto ft = fs::last_write_time(e.path(), entryEc);
    const int64_t ticks = entryEc ? 0 : static_cast<int64_t>(ft.time_since_epoch().count());
    candidates.push_back({e.path(), ticks});
  }
  return SelectBaseStationImage(candidates, sourceCommit);
}

bool WriteBaseStation(const Drive& d, const std::string& image, std::string* error, const std::function<void(float)>& progress) {
  ScopedSuppressCriticalErrors errorModeGuard;
  const auto invalid = CheckBaseStationImage(image);
  if (!invalid.empty()) { *error = invalid; return false; }
  if (!lh::platform::CanStartOfflineWrite(error)) return false;
  const size_t padded = (image.size() + 511) / 512 * 512;
  constexpr size_t kChunk = 4096;
#ifdef _WIN32
  HANDLE h = CreateFileW((d.mount / "firmware.bin").c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                         FILE_FLAG_WRITE_THROUGH | FILE_FLAG_NO_BUFFERING, nullptr);
  if (h == INVALID_HANDLE_VALUE) { *error = "couldn't open the base station's firmware.bin for writing"; return false; }
  char* buffer = static_cast<char*>(VirtualAlloc(nullptr, padded, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE));
  if (!buffer) { CloseHandle(h); *error = "out of memory"; return false; }
  std::memset(buffer, 0xFF, padded);
  std::memcpy(buffer, image.data(), image.size());
  bool ok = true;
  for (size_t off = 0; off < padded && ok; off += kChunk) {
    const DWORD n = DWORD(std::min(kChunk, padded - off));
    DWORD wrote = 0;
    ok = WriteFile(h, buffer + off, n, &wrote, nullptr) && wrote == n;
    if (progress) progress(float(off + n) / float(padded));
  }
  ok = ok && FlushFileBuffers(h);
  VirtualFree(buffer, 0, MEM_RELEASE);
  CloseHandle(h);
#else
  int fd = open((d.mount / "firmware.bin").c_str(), O_WRONLY | O_NOFOLLOW | O_DIRECT);
  if (fd < 0) fd = open((d.mount / "firmware.bin").c_str(), O_WRONLY | O_NOFOLLOW);  // never O_TRUNC: written in place
  if (fd < 0) { *error = "couldn't open the base station's firmware.bin for writing"; return false; }
  void* raw = nullptr;
  if (posix_memalign(&raw, 4096, padded) != 0) { close(fd); *error = "out of memory"; return false; }
  char* buffer = static_cast<char*>(raw);
  std::memset(buffer, 0xFF, padded);
  std::memcpy(buffer, image.data(), image.size());
  bool ok = true;
  for (size_t off = 0; off < padded && ok; off += kChunk) {
    const size_t n = std::min(kChunk, padded - off);
    ok = pwrite(fd, buffer + off, n, off_t(off)) == ssize_t(n);
    if (progress) progress(float(off + n) / float(padded));
  }
  ok = ok && fsync(fd) == 0;
  free(raw);
  close(fd);
  sync();
#endif
  if (!ok) *error = "writing the base station firmware failed";
  return ok;
}

std::vector<Uf2Drive> FindUf2Drives() {
  ScopedSuppressCriticalErrors errorModeGuard;
  std::vector<Uf2Drive> out;
  for (const auto& d : AllDrives()) {
    const fs::path infoPath = d.mount / "INFO_UF2.TXT";
    std::error_code ec;
    const auto sz = fs::file_size(infoPath, ec);
    if (ec || sz == 0 || sz > 65536) continue;
    std::string info;
    if (!ReadFile(infoPath, &info)) continue;
    Uf2Drive u;
    static_cast<Drive&>(u) = d;
    u.board = Field(info, "Board-ID");
    u.model = Field(info, "Model");
    if (info.find("UF2 Bootloader") == std::string::npos && u.board.empty() && u.model.empty()) continue;
    IdentifyDrive(&u);
    u.softDevice = Field(info, "SoftDevice");
    std::string idAll = u.board + " " + u.model;
    std::transform(idAll.begin(), idAll.end(), idAll.begin(), [](unsigned char c) { return char(std::tolower(c)); });
    u.is52833 = idAll.find("52833") != std::string::npos || idAll.find("pca10100") != std::string::npos ||
                idAll.find("cheesecake") != std::string::npos || idAll.find("recv33") != std::string::npos;
    u.is52840 = idAll.find("52840") != std::string::npos || idAll.find("promicro") != std::string::npos ||
                idAll.find("nice!nano") != std::string::npos || idAll.find("xiao") != std::string::npos;
    out.push_back(u);
  }
  return out;
}

namespace {
bool WriteUf2ToMount(const Uf2Drive& d, const std::vector<uint8_t>& data, std::string* error,
                     const std::function<void(float)>& progress) {
  ScopedSuppressCriticalErrors errorModeGuard;
  if (!ValidateUf2Image(data, error)) {
    return false;
  }
  if (d.mount.empty()) {
    if (error) *error = "missing UF2 drive mount path";
    return false;
  }
  if (!lh::platform::CanStartOfflineWrite(error)) return false;
  const auto path = d.mount / "FIRMWARE.UF2";
#ifdef _WIN32
  HANDLE h = CreateFileW(path.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr, OPEN_ALWAYS, FILE_FLAG_WRITE_THROUGH, nullptr);
  if (h == INVALID_HANDLE_VALUE) {
    if (error) *error = "couldn't open the dongle's UF2 file";
    return false;
  }
  bool complete = SetEndOfFile(h) != 0;
#else
  int fd = open(path.c_str(), O_WRONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) {
    if (error) *error = "couldn't open the dongle's UF2 file";
    return false;
  }
  bool complete = ftruncate(fd, 0) == 0;
#endif
  if (complete) {
    complete = WriteUf2Blocks(
        data,
        [&](const uint8_t* ptr, size_t size, bool isFinalBlock) {
#ifdef _WIN32
          (void)isFinalBlock;
          DWORD written = 0;
          return WriteFile(h, ptr, static_cast<DWORD>(size), &written, nullptr) && written == size;
#else
          const bool ok = write(fd, ptr, size) == static_cast<ssize_t>(size);
          if (!ok) return false;
          // Some bootloaders detach as the last complete block arrives.
          if (fsync(fd) != 0 && !isFinalBlock) return false;
          return true;
#endif
        },
        progress, /*tolerateFinalBlockDetach=*/true);
  }
#ifdef _WIN32
  CloseHandle(h);
#else
  close(fd);
#endif
  if (!complete && error) *error = "couldn't write UF2 firmware to the dongle drive";
  return complete;
}
}  // namespace

bool CopyUf2(const Uf2Drive& d, const fs::path& boardZip, std::string* error, const std::function<void(float)>& progress) {
  std::vector<uint8_t> data;
  const std::string package = Utf8(boardZip);
  if (!lh::dfu::ReadZipEntry(package, "install.uf2", &data)) {
    if (error) *error = "couldn't read install.uf2 from " + package;
    return false;
  }
  return WriteUf2ToMount(d, data, error, progress);
}

bool CopyUf2Image(const Uf2Drive& d, const lh::doorman_boards::Board& /*board*/, const std::vector<uint8_t>& data,
                  std::string* error, const std::function<void(float)>& progress) {
  ScopedSuppressCriticalErrors errorModeGuard;
  return WriteUf2ToMount(d, data, error, progress);
}

void Eject(const Drive& d) {
  ScopedSuppressCriticalErrors errorModeGuard;
#ifndef _WIN32
  if (!d.device.empty()) RunProcess({"udisksctl", "unmount", "--no-user-interaction", "-b", d.device}, nullptr);
#else
  (void)d;
#endif
}

}  // namespace openhouse::installer
