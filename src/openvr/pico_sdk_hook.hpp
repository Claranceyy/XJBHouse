#pragma once

#include <cstdint>
#include <string>
#include <vector>

#include "openvr/pico_eye_proto.hpp"

namespace lh::face {

enum class PicoSdkHookStatus : uint8_t {
  Disabled = 0,
  Installed,
  ModuleNotLoaded,
  IncompatibleLayout,
  PatchFailed,
  UnsupportedPlatform,
};

struct PicoNotifyHookSlot {
  void** slotAddress = nullptr;
  void* originalEntry = nullptr;
  uint32_t vtableRva = 0;
  uint32_t slotIndex = 0;
  uint32_t entryRva = 0;
  uint32_t targetRva = 0;
  uint32_t functionSize = 0;
  uint32_t psRpcEventCalleeCount = 0;
  uint32_t ssoCompareCount = 0;
  std::string ownerClassName;
};

using PicoNativeEyeCallback = void (*)(const PicoEyeSample& sample, const PicoOpenVrGazeSample& openVrSample, bool hasValidGaze, void* userData);

// Cross-CRT (/MT, MinGW-w64) safe in-process vtable hook for PICO Connect 20.x SDK DLLs:
// - `ps_steamvr_driver_sdk.dll` (hosted inside SteamVR `vrserver.exe`)
// - `ps_openxr_sdk.dll` (hosted inside `XJBXR.dll` / OpenXR app process)
//
// Only activated when the user explicitly selects `pico_space_pro`.
class PicoSdkHook {
 public:
  // Dynamic RTTI + x64 ABI locator (exposed for unit tests against real PE images).
  static bool LocateNotifySlots(
      const void* moduleBase,
      std::vector<PicoNotifyHookSlot>& outSlots,
      void (**outCrtFree)(void*),
      std::string& outReason);

  static bool IsAddressRangeWithinPeImage(const void* moduleBase, const void* address, size_t size);

  static void SetCallback(PicoNativeEyeCallback cb, void* userData);
  static PicoSdkHookStatus TryInstall();
  static void Uninstall();

  static bool IsInstalled();
  static std::string HookedModuleName();
  static std::string LastDiagnostic();

  // Executes `fn(ctx)` inside the Windows x64 hardware-fault SEH guard (`__try` on MSVC,
  // table-driven `.pdata`/`.xdata` `__C_specific_handler` trampoline on MinGW-w64).
  // Returns 0 if a hardware exception is caught; lets C++ exceptions unwind normally.
  static int RunHardwareFaultProtected(int (*fn)(void*), void* ctx);
};

}  // namespace lh::face
