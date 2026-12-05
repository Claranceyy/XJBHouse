// Process-wide mutex serializing hidapi calls that mutate its global error string
// (notably hid_open_path / hid_enumerate on Windows, where concurrent calls can double-free it).
#pragma once

#include <hidapi/hidapi.h>

#include <mutex>

namespace lh {

inline std::mutex& HidApiMutex() {
  static std::mutex m;
  return m;
}

inline hid_device* HidOpenPathLocked(const char* path) {
  std::lock_guard<std::mutex> lock(HidApiMutex());
  return hid_open_path(path);
}

inline hid_device_info* HidEnumerateLocked(unsigned short vid, unsigned short pid) {
  std::lock_guard<std::mutex> lock(HidApiMutex());
  return hid_enumerate(vid, pid);
}

}  // namespace lh
