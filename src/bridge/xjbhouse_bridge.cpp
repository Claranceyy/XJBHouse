#define XJBHOUSE_BRIDGE_EXPORTS
#include "lh/xjbhouse_bridge.h"
#include "bridge_commands.hpp"
#include "bridge_runtime.hpp"
#include "driver_install.hpp"
#include "radio.hpp"
#include "lh/version.hpp"

#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#ifdef XJB_HAVE_OPENVR
#include "openvr_runtime.hpp"
#include "xjb_logo_rgba.h"
#endif

namespace xjb::bridge {

char* AllocRawFallback(const char* rawJson) noexcept {
  if (!rawJson) return nullptr;
  const size_t len = std::strlen(rawJson);
  char* out = static_cast<char*>(std::malloc(len + 1));
  if (!out) return nullptr;
  std::memcpy(out, rawJson, len + 1);
  return out;
}

char* AllocJson(const json& j) {
  try {
    const std::string text = j.dump(-1, ' ', false, json::error_handler_t::replace);
    char* out = static_cast<char*>(std::malloc(text.size() + 1));
    if (!out) return nullptr;
    std::memcpy(out, text.c_str(), text.size() + 1);
    return out;
  } catch (...) {
    return AllocRawFallback(R"({"ok":false,"error":"bridge serialization failed","accessDenied":false})");
  }
}

char* Ok(json data) {
  return AllocJson(json{{"ok", true}, {"data", std::move(data)}});
}

char* Err(const std::string& message, bool accessDenied) {
  return AllocJson(json{{"ok", false}, {"error", message}, {"accessDenied", accessDenied}});
}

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

bool ContainsAccessDenied(const std::string& msg) {
  std::string lower = msg;
  for (char& c : lower) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  return lower.find("access denied") != std::string::npos ||
         lower.find("permission denied") != std::string::npos;
}

fs::path ResolveSteamVR(const json& params) {
  if (params.is_object()) {
    const auto it = params.find("steamvr");
    if (it != params.end() && it->is_string()) {
      const std::string s = it->get<std::string>();
      if (!s.empty()) return openhouse::installer::Path(s);
    }
  }
  return openhouse::installer::FindSteamVR().root;
}

fs::path DongleFwFolder() {
  return openhouse::installer::FirmwareFolder() / "dongle";
}

}  // namespace xjb::bridge

using namespace xjb::bridge;

extern "C" {

XJB_BRIDGE_API const char* xjb_bridge_version(void) {
  return lh::kVersion;
}

XJB_BRIDGE_API void xjb_bridge_free(char* ptr) {
  std::free(ptr);
}

XJB_BRIDGE_API void xjb_bridge_request_stop(void) {
  try {
    RequestStopAllDongles();
  } catch (const std::exception&) {
  } catch (...) {
  }
}

XJB_BRIDGE_API void xjb_bridge_shutdown(void) {
  try {
    // 1. Signal all active Dongle workers to stop (without calling hid_exit) so any in-flight OTA unblocks.
    RequestStopAllDongles();
    // 2. Join any running BackgroundJob thread.
    g_job.Join();
    // 3. Close all installer HidPool handles BEFORE DongleManager::~DongleManager calls hid_exit().
    openhouse::installer::ReleaseAllDeviceHandles();
    // 4. Destroy DongleManager (waits for g_dropping == 0 and calls hid_exit() last).
    ShutdownDongles();
  } catch (const std::exception&) {
  } catch (...) {
  }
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
  try {
#ifdef XJB_HAVE_OPENVR
    std::lock_guard lock(g_vrMutex);
    if (g_vrActive) return 1;
    // The overlay may be launched as a separate process while the desktop is flashing.
    lh::platform::TrackingUsbLease startup;
    if (!startup.TryAcquire()) return 0;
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
  } catch (const std::exception&) {
    return 0;
  } catch (...) {
    return 0;
  }
}

XJB_BRIDGE_API char* xjb_vr_overlay_poll(void) {
  try {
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
  } catch (const std::exception&) {
    return AllocRawFallback(R"({"active":false,"visible":false,"quit":false,"events":[]})");
  } catch (...) {
    return AllocRawFallback(R"({"active":false,"visible":false,"quit":false,"events":[]})");
  }
}

XJB_BRIDGE_API int xjb_vr_overlay_submit_d3d11(void* d3d11_texture) {
  try {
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
  } catch (const std::exception&) {
    return 0;
  } catch (...) {
    return 0;
  }
}

XJB_BRIDGE_API int xjb_vr_overlay_submit_rgba(const unsigned char* rgba, unsigned int width, unsigned int height) {
  try {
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
  } catch (const std::exception&) {
    return 0;
  } catch (...) {
    return 0;
  }
}

XJB_BRIDGE_API int xjb_vr_overlay_show_keyboard(const char* description, const char* existing_text, unsigned long long user_value) {
  try {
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
  } catch (const std::exception&) {
    return 0;
  } catch (...) {
    return 0;
  }
}

XJB_BRIDGE_API int xjb_vr_notify(const char* text, int persistent) {
  try {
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
  } catch (const std::exception&) {
    return 0;
  } catch (...) {
    return 0;
  }
}

XJB_BRIDGE_API void xjb_vr_overlay_stop(void) {
  try {
#ifdef XJB_HAVE_OPENVR
    std::lock_guard lock(g_vrMutex);
    if (!g_vrActive) return;
    g_vrActive = false;
    g_vrMain = vr::k_ulOverlayHandleInvalid;
    g_vrThumb = vr::k_ulOverlayHandleInvalid;
    vr::VR_Shutdown();
#endif
  } catch (const std::exception&) {
  } catch (...) {
  }
}

XJB_BRIDGE_API char* xjb_bridge_call(const char* methodRaw, const char* paramsRaw) {
  try {
    if (!methodRaw) return Err("method is null");
    const std::string method(methodRaw);
    json params = json::object();
    if (paramsRaw && *paramsRaw) {
      params = json::parse(paramsRaw, nullptr, false);
      if (!params.is_object()) return Err("命令参数必须是 JSON 对象");
    }

    if (method == "bridge.capabilities") return Ok({{"flashInterlock", 1}});
    if (g_job.Running() && method.rfind("dongles.", 0) == 0 && method != "dongles.snapshot") {
      return Err("硬件任务正在使用接收器，请等待任务结束");
    }
    // ---- Job Polling ----
    if (method == "job.status") {
      const auto cursor = [&](const char* key) -> uint64_t {
        auto it = params.find(key);
        return it != params.end() && it->is_number_unsigned() ? it->get<uint64_t>() : 0;
      };
      return Ok(g_job.Snapshot(cursor("jobId"), cursor("logOffset")));
    }
    if (method == "job.reset") {
      g_job.Reset();
      return Ok(g_job.Snapshot());
    }

    if (method.starts_with("installer.") || method.starts_with("runtimes."))
      return InstallerCommand(method, params);

    if (method.starts_with("dongles.")) return DongleCommand(method, params);

    if (method.starts_with("firmware.")) return DispatchFirmware(method, params);

    if (method.starts_with("devicetype.")) return DeviceTypeCommand(method, params);

    if (method.starts_with("ble.")) return BaseChannelCommand(method, params);

    if (method == "spacecalib.external_status" || method == "spacecalib.set_external_enabled") return ExternalCalibCommand(method, params);

    if (method == "spacecalib.get_saved_config" || method == "spacecalib.update_saved_config" ||
        method == "facetracking.get_saved_config" || method == "facetracking.update_saved_config" ||
        method == "tracking.get_saved_config" || method == "tracking.update_saved_config")
      return SettingsCommand(method, params);

    return Err("Unknown bridge method: " + method);
  } catch (const std::exception& e) {
    try {
      const std::string msg = e.what();
      return Err(msg, ContainsAccessDenied(msg));
    } catch (...) {
      return AllocRawFallback(R"({"ok":false,"error":"internal bridge exception","accessDenied":false})");
    }
  } catch (...) {
    return AllocRawFallback(R"({"ok":false,"error":"unknown bridge exception","accessDenied":false})");
  }
}

}  // extern "C"
