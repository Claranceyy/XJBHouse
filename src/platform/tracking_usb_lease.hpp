#pragma once

#include "platform.hpp"
#include <memory>

namespace lh::platform {

// A process-name check or a momentary IsLocked() probe cannot cover an asynchronous
// HID open. Driver sessions hold a reader through the last close, desktop firmware
// jobs hold the writer. Driver OTA still serializes with every writer via the
// original FirmwareFlashLock, without trying to upgrade its own reader.
class TrackingUsbLease {
 public:
  TrackingUsbLease() = default;
  TrackingUsbLease(const TrackingUsbLease&) = delete;
  TrackingUsbLease& operator=(const TrackingUsbLease&) = delete;
  ~TrackingUsbLease() { Release(); }

  bool TryAcquire() {
    if (Held()) return true;
    return !FirmwareFlashLock::IsLocked() && !FirmwareUpdaterRunning() && Open(false);
  }
  void Release() {
#ifdef _WIN32
    if (Held()) { CloseHandle(file_); file_ = INVALID_HANDLE_VALUE; }
#else
    if (Held()) { ::close(fd_); fd_ = -1; }
#endif
  }

 private:
  friend class OfflineFlash;
  bool Open(bool exclusive) {
    std::error_code ec;
#ifdef _WIN32
    const wchar_t* local = _wgetenv(L"LOCALAPPDATA");
    const auto base = local && *local ? std::filesystem::path(local) : std::filesystem::temp_directory_path(ec);
    if (ec) return false;
    const auto dir = base / L"xjbhouse";
#else
    const auto dir = FsPath(DataDirectory());
#endif
    std::filesystem::create_directories(dir, ec);
    if (ec) return false;
    const auto path = dir / "tracking_usb.lock";
#ifdef _WIN32
    file_ = CreateFileW(path.c_str(), GENERIC_READ, exclusive ? 0 : FILE_SHARE_READ, nullptr,
                        OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
#else
    fd_ = ::open(path.c_str(), O_RDWR | O_CREAT | O_CLOEXEC, 0600);
    if (fd_ >= 0 && flock(fd_, (exclusive ? LOCK_EX : LOCK_SH) | LOCK_NB) != 0) Release();
#endif
    return Held();
  }
#ifdef _WIN32
  bool Held() const { return file_ != INVALID_HANDLE_VALUE; }
  HANDLE file_ = INVALID_HANDLE_VALUE;
#else
  bool Held() const { return fd_ >= 0; }
  int fd_ = -1;
#endif
};
}  // namespace lh::platform
