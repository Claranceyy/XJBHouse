#include "driver_settings.hpp"
#include "platform/platform.hpp"

#include <cerrno>
#include <chrono>
#include <fstream>
#include <nlohmann/json.hpp>
#include <stdexcept>
#include <thread>

namespace lh::settings {
namespace fs = std::filesystem;
namespace {
class WriteLock {
 public:
  explicit WriteLock(fs::path path) {
    path += ".lock";
    const auto end = std::chrono::steady_clock::now() + std::chrono::seconds(2);
#ifdef _WIN32
    do {
      handle_ = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_ALWAYS,
                            FILE_ATTRIBUTE_NORMAL, nullptr);
      if (handle_ != INVALID_HANDLE_VALUE) return;
      const DWORD error = GetLastError();
      if (error != ERROR_SHARING_VIOLATION)
        throw std::system_error(error, std::system_category(), "opening settings lock");
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    } while (std::chrono::steady_clock::now() < end);
#else
    const int fd = ::open(path.c_str(), O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (fd < 0) throw std::system_error(errno, std::generic_category(), "opening settings lock");
    do {
      if (::flock(fd, LOCK_EX | LOCK_NB) == 0) { fd_ = fd; return; }
      const int error = errno;
      if (error != EWOULDBLOCK && error != EINTR) {
        ::close(fd);
        throw std::system_error(error, std::generic_category(), "locking settings");
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    } while (std::chrono::steady_clock::now() < end);
    ::close(fd);
#endif
    throw std::runtime_error("settings file is busy");
  }
  WriteLock(const WriteLock&) = delete;
  WriteLock& operator=(const WriteLock&) = delete;
  ~WriteLock() {
#ifdef _WIN32
    CloseHandle(handle_);
#else
    ::close(fd_);
#endif
  }
 private:
#ifdef _WIN32
  HANDLE handle_ = INVALID_HANDLE_VALUE;
#else
  int fd_ = -1;
#endif
};
}

nlohmann::json Read(const fs::path& path) {
  std::ifstream in(path, std::ios::binary);
  if (!in) {
    if (!fs::exists(path)) return nlohmann::json::object();
    throw std::runtime_error("cannot read " + platform::PathUtf8(path));
  }
  auto root = nlohmann::json::parse(in, nullptr, false);
  if (!root.is_object() || in.bad())
    throw std::runtime_error("settings.json isn't a readable JSON object: " + platform::PathUtf8(path));
  return root;
}

void Update(const fs::path& path, const std::function<bool(nlohmann::json&)>& change) {
  if (path.has_parent_path()) fs::create_directories(path.parent_path());
  WriteLock lock(path);
  auto root = Read(path);
  if (!change(root)) return;
  auto temp = path;
  temp += ".write-" + std::to_string(platform::ProcessId());
  try {
    std::ofstream out(temp, std::ios::binary | std::ios::trunc);
    out << root.dump(2, ' ', false, nlohmann::json::error_handler_t::replace) << '\n';
    out.close();
    if (!out) throw std::runtime_error("cannot write " + platform::PathUtf8(temp));
#ifdef _WIN32
    for (int attempt = 1;; ++attempt) {
      try { platform::ReplaceFile(temp, path); break; }
      catch (const std::system_error& e) {
        if (attempt >= 10 || (e.code().value() != ERROR_SHARING_VIOLATION && e.code().value() != ERROR_ACCESS_DENIED))
          throw;
        std::this_thread::sleep_for(std::chrono::milliseconds(40));
      }
    }
#else
    platform::ReplaceFile(temp, path);
#endif
  } catch (...) {
    std::error_code ignored;
    fs::remove(temp, ignored);
    throw;
  }
}
}  // namespace lh::settings
