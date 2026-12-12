#include "stock_driver.hpp"
#include "common/sha256.hpp"
#include "platform/flash_interlock_version.hpp"

#include <cstdint>
#include <stdexcept>
#include <string_view>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <fcntl.h>
#include <sys/file.h>
#include <unistd.h>
#endif

namespace openhouse::installer {

DriverInstallLock::DriverInstallLock(const fs::path& dir) {
#ifdef _WIN32
  HANDLE file = CreateFileW((dir / L".xjbhouse-install.lock").c_str(), GENERIC_WRITE | DELETE, 0, nullptr,
                            OPEN_ALWAYS, FILE_ATTRIBUTE_HIDDEN | FILE_FLAG_DELETE_ON_CLOSE, nullptr);
  if (file != INVALID_HANDLE_VALUE) { handle_ = reinterpret_cast<std::intptr_t>(file); return; }
  const DWORD error = GetLastError();
  if (error == ERROR_ACCESS_DENIED)
    throw std::runtime_error("Couldn't lock " + Utf8(dir) + ": access denied. Run the installer as administrator.");
  if (error == ERROR_SHARING_VIOLATION || error == ERROR_LOCK_VIOLATION)
    throw std::runtime_error("Another install or uninstall is using " + Utf8(dir));
#else
  int fd = open(dir.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (fd >= 0) {
    if (flock(fd, LOCK_EX | LOCK_NB) == 0) { handle_ = fd; return; }
    close(fd);
  }
#endif
  throw std::runtime_error("Couldn't lock the SteamVR driver directory. Check permissions and wait for any other installation to finish.");
}

DriverInstallLock::~DriverInstallLock() {
#ifdef _WIN32
  CloseHandle(reinterpret_cast<HANDLE>(handle_));
#else
  close(static_cast<int>(handle_));
#endif
}

namespace {

bool Fits(std::string_view image, uint64_t at, uint64_t size) {
  return at <= image.size() && size <= image.size() - at;
}

// Read little-endian fields after the enclosing table or header has been bounds checked.
uint64_t Field(std::string_view image, size_t at, int bytes) {
  uint64_t value = 0;
  for (int i = 0; i < bytes; ++i) value |= uint64_t(static_cast<uint8_t>(image[at + i])) << (8 * i);
  return value;
}

// Reject empty, truncated, unrelated and wrong-architecture files without loading code.
// A file from a later Steam update has no recorded digest yet. An existing backup is retained
// separately before adopting that file, even when its binary layout is complete.
bool CompleteDriverImage(std::string_view image) {
  if (image.find("HmdDriverFactory") == image.npos) return false;
#ifdef _WIN32
  if (!Fits(image, 0, 64) || image.substr(0, 2) != "MZ") return false;
  const size_t pe = Field(image, 0x3c, 4);
  if (!Fits(image, pe, 24) || image.substr(pe, 4) != std::string_view("PE\0\0", 4) ||
      Field(image, pe + 4, 2) != 0x8664 || !(Field(image, pe + 22, 2) & 0x2000)) return false;
  const size_t sections = Field(image, pe + 6, 2), optional = Field(image, pe + 20, 2);
  const size_t opt = pe + 24, table = opt + optional;
  if (optional < 112 || !Fits(image, opt, optional) || Field(image, opt, 2) != 0x20b ||
      !sections || !Fits(image, table, sections * 40)) return false;
  for (size_t i = 0; i < sections; ++i) {
    const size_t entry = table + i * 40;
    if (!Fits(image, Field(image, entry + 20, 4), Field(image, entry + 16, 4))) return false;
  }
  // A PE certificate table stores a file offset rather than a virtual address.
  if (optional >= 152 && Field(image, opt + 108, 4) > 4 &&
      !Fits(image, Field(image, opt + 144, 4), Field(image, opt + 148, 4))) return false;
#else
  if (!Fits(image, 0, 64) || image.substr(0, 6) != std::string_view("\177ELF\2\1", 6) ||
      Field(image, 16, 2) != 3 || Field(image, 18, 2) != 62) return false;
  const uint64_t ph = Field(image, 32, 8), sh = Field(image, 40, 8);
  const size_t phSize = Field(image, 54, 2), phCount = Field(image, 56, 2);
  const size_t shSize = Field(image, 58, 2), shCount = Field(image, 60, 2);
  if (!phCount || phSize < 56 || !Fits(image, ph, phSize * phCount) ||
      (shCount && (shSize < 64 || !Fits(image, sh, shSize * shCount)))) return false;
  for (size_t i = 0; i < phCount; ++i) {
    const size_t entry = ph + i * phSize;
    if (!Fits(image, Field(image, entry + 8, 8), Field(image, entry + 32, 8))) return false;
  }
  for (size_t i = 0; i < shCount; ++i) {
    const size_t entry = sh + i * shSize;
    if (Field(image, entry + 4, 4) != 8 &&  // SHT_NOBITS has no bytes in the file
        !Fits(image, Field(image, entry + 24, 8), Field(image, entry + 32, 8))) return false;
  }
#endif
  return true;
}

bool IsStockCandidate(std::string_view image) {
  for (const char* marker : {kOpenhouseDriverMarker, "xjbhouse-version:", "openhouse-version:",
                             "xjbhouse-build-time:", "openhouse-build-time:"}) {
    if (image.find(marker) != image.npos) return false;
  }
  return CompleteDriverImage(image);
}

std::string ReadImage(const fs::path& path) {
  std::string bytes;
  if (!ReadFile(path, &bytes)) throw std::runtime_error("Couldn't read " + Utf8(path));
  return bytes;
}

std::string ImageSha256(const std::string& bytes) {
  static constexpr char digits[] = "0123456789abcdef";
  std::string value;
  for (uint8_t b : lh::Sha256({reinterpret_cast<const uint8_t*>(bytes.data()), bytes.size()})) {
    value += digits[b >> 4];
    value += digits[b & 15];
  }
  return value;
}

std::string Fingerprint(const std::string& bytes) {
  return std::to_string(bytes.size()) + " " + ImageSha256(bytes);
}

fs::path Receipt(const fs::path& backup) { return fs::path(backup) += ".sha256"; }

std::string CheckedFingerprint(const fs::path& backup, const std::string& bytes) {
  if (!IsStockCandidate(bytes))
    throw std::runtime_error("The saved SteamVR driver is incomplete or unrecognized. Verify SteamVR's files in Steam. Backup kept: " + Utf8(backup));
  const std::string digest = Fingerprint(bytes);
  const auto record = Receipt(backup);
  if (fs::exists(record) && ("\n" + ReadImage(record)).find("\n" + digest + "\n") == std::string::npos)
    throw std::runtime_error("The saved SteamVR driver no longer matches its recorded SHA-256. Backup kept: " + Utf8(backup));
  return digest;
}

void SaveChecked(const fs::path& path, const std::string& bytes) {
  if (!WriteFileAtomic(path, bytes) || ReadImage(path) != bytes)
    throw std::runtime_error("Couldn't save a verified copy at " + Utf8(path));
}

void KeepDriverPermissions(const fs::path& source, const fs::path& backup) {
#ifndef _WIN32
  const auto permissions = fs::status(source).permissions();
  fs::permissions(backup, permissions | fs::perms::owner_write);
  const auto readers = fs::perms::owner_read | fs::perms::group_read | fs::perms::others_read;
  fs::permissions(Receipt(backup), (permissions & readers) | fs::perms::owner_read | fs::perms::owner_write);
#else
  (void)source; (void)backup;
#endif
}

}  // namespace

std::string CheckPackagedDriver(const fs::path& source, const std::string& version) {
  if (!fs::is_regular_file(source)) throw std::runtime_error("The package's lighthouse driver is missing. Extract the whole package and retry.");
  auto image = ReadImage(source);
  if (image.find(kOpenhouseDriverMarker) == image.npos || !CompleteDriverImage(image))
    throw std::runtime_error("The packaged XJBHouse lighthouse driver is incomplete. Extract the whole official package and retry.");
  if (version.empty()) return {};  // Ordinary installer, including legacy packages.
  if (image.find("xjbhouse-version:" + version + ";") == image.npos ||
      image.find(LH_FLASH_INTERLOCK_MARKER) == image.npos)
    throw std::runtime_error("更新包内的定位驱动版本或刷机互斥协议不匹配，已中止更新");
  return ImageSha256(image);
}

std::string DriverSha256(const fs::path& path) {
  return ImageSha256(ReadImage(path));
}

void KeepStockDriver(const fs::path& target, const fs::path& backup, const InstallLog& log) {
  const std::string current = fs::exists(target) ? ReadImage(target) : std::string();
  std::string previous;
  std::string previousHash;
  if (fs::exists(backup)) {
    previous = ReadImage(backup);
    previousHash = CheckedFingerprint(backup, previous);
  }
  if (previousHash.empty() && !IsStockCandidate(current))
    throw std::runtime_error("No intact SteamVR lighthouse driver to back up. Verify SteamVR's files in Steam before installing.");
  if (current == previous || !IsStockCandidate(current)) {
    if (!fs::exists(Receipt(backup))) {
      SaveChecked(Receipt(backup), previousHash + "\n");
      KeepDriverPermissions(backup, backup);
    }
    log("Kept the verified SteamVR driver backup");
    return;
  }
  // The old and new receipts are committed first. Either primary remains verifiable after
  // power loss between the two atomic replacements.
  const std::string nextHash = Fingerprint(current);
  if (!previousHash.empty()) {
    const fs::path older = fs::path(backup) += ".previous";
    SaveChecked(older, previous);
    SaveChecked(Receipt(older), previousHash + "\n");
    KeepDriverPermissions(backup, older);
  }
  SaveChecked(Receipt(backup), (previousHash.empty() ? "" : previousHash + "\n") + nextHash + "\n");
  SaveChecked(backup, current);
  KeepDriverPermissions(target, backup);
  log("Saved SteamVR's lighthouse driver and its SHA-256");
}

void RestoreStockDriver(const fs::path& target, const fs::path& backup, const InstallLog& log) {
  const std::string current = fs::exists(target) ? ReadImage(target) : std::string();
  if (IsStockCandidate(current)) {
    // Steam may already have installed an updated binary. Its shape alone is insufficient
    // evidence to delete the last independently saved stock copy.
    log("Kept the current SteamVR driver and any existing stock backup");
    return;
  }
  if (!fs::exists(backup)) throw std::runtime_error("SteamVR's driver backup is missing. Verify SteamVR's files in Steam.");
  const std::string stock = ReadImage(backup);
  CheckedFingerprint(backup, stock);
  CopyOver(backup, target);
  if (ReadImage(target) != stock) throw std::runtime_error("Couldn't restore SteamVR's driver. Its backup was kept.");
  if (current.find(kOpenhouseDriverMarker) != current.npos && CompleteDriverImage(current)) {
    RemoveFile(backup);
    if (!fs::exists(backup)) RemoveFile(Receipt(backup));
  }
  log("Restored and verified SteamVR's lighthouse driver");
}

}  // namespace openhouse::installer
