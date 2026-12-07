// Clean JSON-over-C-ABI bridge for XJBHouse Rust / Tauri app.
// Only UTF-8 C strings cross the shared library boundary so MSVC <-> MinGW / GCC
// callers remain 100% ABI- and allocator-safe.
#pragma once

#ifdef _WIN32
  #ifdef XJBHOUSE_BRIDGE_EXPORTS
    #define XJB_BRIDGE_API __declspec(dllexport)
  #else
    #define XJB_BRIDGE_API __declspec(dllimport)
  #endif
#else
  #define XJB_BRIDGE_API __attribute__((visibility("default")))
#endif

#ifdef __cplusplus
extern "C" {
#endif

// Returns static version string (e.g. "2.0.0"). Do not free.
XJB_BRIDGE_API const char* xjb_bridge_version(void);

// Executes a synchronous or queued hardware/installer command.
// `method`: UTF-8 method name (e.g. "installer.status", "dongles.snapshot").
// `params_json`: UTF-8 JSON object string (may be NULL or "{}").
// Returns heap-allocated UTF-8 JSON string `{"ok":true,"data":...}` or `{"ok":false,"error":"..."}`.
// Caller MUST release the returned pointer via `xjb_bridge_free()`.
XJB_BRIDGE_API char* xjb_bridge_call(const char* method, const char* params_json);

// Frees a string returned by `xjb_bridge_call()`.
XJB_BRIDGE_API void xjb_bridge_free(char* ptr);

// Signals active Dongle worker threads to stop without blocking or tearing down global state.
// Call before acquiring exclusive USB locks during process shutdown.
XJB_BRIDGE_API void xjb_bridge_request_stop(void);

// Stops background USB scanner/worker threads cleanly before process exit.
XJB_BRIDGE_API void xjb_bridge_shutdown(void);

// ---- Full-Featured SteamVR Dashboard Overlay C ABI ----
// Starts IVROverlay dashboard panel (`xjbhouse.overlay`). Returns 1 on success, 0 on error.
XJB_BRIDGE_API int xjb_vr_overlay_start(const char* key, const char* name, int width, int height, float width_meters);

// Polls OpenVR events and visibility. Returns heap-allocated JSON string (free via `xjb_bridge_free`):
// `{"visible":bool,"quit":bool,"events":[{"kind":"move"|"down"|"up"|"scroll"|"key_done"|"leave",...}]}`
XJB_BRIDGE_API char* xjb_vr_overlay_poll(void);

// Submits a native VRAM `ID3D11Texture2D*` directly to SteamVR `IVROverlay::SetOverlayTexture` (zero CPU copy).
XJB_BRIDGE_API int xjb_vr_overlay_submit_d3d11(void* d3d11_texture);

// Cross-platform RGBA buffer submission fallback (`SetOverlayRaw`).
XJB_BRIDGE_API int xjb_vr_overlay_submit_rgba(const unsigned char* rgba, unsigned int width, unsigned int height);

// Opens SteamVR virtual keyboard for text entry inside VR headset.
XJB_BRIDGE_API int xjb_vr_overlay_show_keyboard(const char* description, const char* existing_text, unsigned long long user_value);

// Sends a SteamVR in-headset notification (transient or persistent) with the bundled XJBHouse logo.
// Returns 1 on VRNotificationError_OK, 0 otherwise.
XJB_BRIDGE_API int xjb_vr_notify(const char* text, int persistent);

// Shuts down OpenVR overlay connection cleanly.
XJB_BRIDGE_API void xjb_vr_overlay_stop(void);

#ifdef __cplusplus
}
#endif
