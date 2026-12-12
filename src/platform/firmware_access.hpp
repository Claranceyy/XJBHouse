#pragma once

#include "tracking_usb_lease.hpp"
#include "steamvr_flash_guard.hpp"

namespace lh::platform {

// Only a successfully reserved operation can lend access to a queued worker.
// No public constructor, unlock method or "caller has lock" flag.
class OfflineFlash {
 public:
  using Permit = std::shared_ptr<const OfflineFlash>;
  static Permit Reserve(std::string* error = nullptr,
                        std::chrono::milliseconds drain = std::chrono::milliseconds(1500),
                        const std::filesystem::path& steamvr = {}) {
    const auto fail = [error](const char* why) -> Permit {
      if (error) *error = why;
      return {};
    };
    std::shared_ptr<OfflineFlash> hold(new OfflineFlash);
    if (!hold->writer_.TryAcquire())
      return fail("接收器正由另一项硬件操作使用，已拦截并发写入，请等待完成后再试");
    if (OfflineRuntimeRunning()) return fail("检测到 Steam、SteamVR、追踪服务或刷写工具仍在运行，或无法确认进程状态");
    // Steam's watchdog checks the writer every second. Keep it out while it closes
    // any existing handles. A wedged opener must block flashing even after timeout.
    const auto deadline = std::chrono::steady_clock::now() + drain;
    while (!hold->usb_.Open(true)) {
      if (std::chrono::steady_clock::now() >= deadline)
        return fail("追踪服务尚未释放 USB 设备，已中止刷写，请关闭 SteamVR 后再试");
      std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }
    if (!hold->maintenance_.Acquire()) return fail("桌面更新占用维护通道，无法开始硬件任务");
#ifdef _WIN32
    if (const char* reason = hold->drivers_.Acquire(steamvr)) return fail(reason);
#else
    (void)steamvr;
#endif
    if (OfflineRuntimeRunning()) return fail("Steam、追踪服务或刷写工具已启动，已中止硬件任务");
    return hold;
  }

#ifdef _WIN32
  // A wired updater can outlive its parent. Give that one child its own references
  // using an explicit process handle list. The original handles never inherit.
  bool DuplicateForChild(std::vector<HANDLE>& copies) const {
    std::vector<HANDLE> originals{writer_.file_, usb_.file_, maintenance_.file_};
    originals.insert(originals.end(), drivers_.Files().begin(), drivers_.Files().end());
    copies.resize(originals.size());
    for (size_t i = 0; i < originals.size(); ++i) {
      if (!DuplicateHandle(GetCurrentProcess(), originals[i], GetCurrentProcess(), &copies[i],
                           0, TRUE, DUPLICATE_SAME_ACCESS)) {
        while (i > 0) CloseHandle(copies[--i]);
        copies.clear();
        return false;
      }
    }
    return true;
  }
#endif

 private:
  OfflineFlash() = default;
  FirmwareFlashLock writer_;
  TrackingUsbLease usb_;
  FirmwareActivity maintenance_;
#ifdef _WIN32
  SteamVrFlashGuard drivers_;
#endif
};
}  // namespace lh::platform
