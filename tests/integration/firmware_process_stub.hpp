// Forced include in the isolated Windows interlock test only. Never enumerate
// real runtimes, load a USB library or start a real updater in these tests.
#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#include <windows.h>
#include <tlhelp32.h>
#include <atomic>
#include <cwchar>

namespace simulated {
enum class Host { None, Driver, Updater, Monitor, Steam, Service, NoSnapshot, NoFirst, NoNext };
inline std::atomic<Host> host{Host::None};
inline HANDLE WINAPI Snapshot(DWORD, DWORD) {
  if (host == Host::NoSnapshot) return INVALID_HANDLE_VALUE;
  return CreateEventW(nullptr, TRUE, FALSE, nullptr);
}
inline BOOL WINAPI First(HANDLE, LPPROCESSENTRY32W e) {
  if (host == Host::NoFirst) return FALSE;
  e->th32ProcessID = GetCurrentProcessId() + 1;
  const auto name = host == Host::Driver ? L"vrserver.exe" :
                    host == Host::Steam ? L"Steam.exe" :
                    host == Host::Service ? L"vrservice.exe" :
                    host == Host::Monitor ? L"VRMONITOR.exe" :
                    host == Host::Updater ? L"lighthouse_watchman_update.exe" : L"test.exe";
  std::wcscpy(e->szExeFile, name);
  return TRUE;
}
inline BOOL WINAPI Next(HANDLE, LPPROCESSENTRY32W) {
  SetLastError(host == Host::NoNext ? ERROR_BAD_LENGTH : ERROR_NO_MORE_FILES);
  return FALSE;
}
}  // namespace simulated

#define CreateToolhelp32Snapshot simulated::Snapshot
#define Process32FirstW simulated::First
#define Process32NextW simulated::Next
