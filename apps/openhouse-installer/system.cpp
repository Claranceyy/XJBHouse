#include "system.hpp"

#include <nlohmann/json.hpp>

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <fstream>
#include <exception>
#include <iterator>
#include <mutex>
#include <set>
#include <stdexcept>
#include <thread>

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
#include <shlobj.h>
#include <shellapi.h>
#include <tlhelp32.h>
#else
#include <dirent.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>
extern char** environ;
#endif

#include "platform/firmware_access.hpp"

namespace openhouse::installer {

fs::path Path(const std::string& utf8) {
  return fs::path(std::u8string(reinterpret_cast<const char8_t*>(utf8.data()), reinterpret_cast<const char8_t*>(utf8.data()) + utf8.size()));
}
std::string Utf8(const fs::path& p) {
  const std::u8string s = p.u8string();
  return std::string(reinterpret_cast<const char*>(s.data()), s.size());
}

namespace {
#ifdef _WIN32
std::wstring Wide(const std::string& s) {
  if (s.empty()) return {};
  const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), int(s.size()), nullptr, 0);
  std::wstring w(size_t(n), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), int(s.size()), w.data(), n);
  return w;
}
fs::path EnvPath(const wchar_t* name) {
  wchar_t buffer[MAX_PATH * 2];
  const DWORD n = GetEnvironmentVariableW(name, buffer, DWORD(std::size(buffer)));
  return n && n < std::size(buffer) ? fs::path(buffer) : fs::path();
}
#else
fs::path EnvPath(const char* name) {
  const char* v = std::getenv(name);
  return v && *v ? Path(v) : fs::path();
}
#endif
}  // namespace

fs::path HomeDirectory() {
#ifdef _WIN32
  return EnvPath(L"USERPROFILE");
#else
  return EnvPath("HOME");
#endif
}

fs::path ExeDirectory() {
#ifdef _WIN32
  wchar_t self[MAX_PATH * 2]{};
  GetModuleFileNameW(nullptr, self, DWORD(std::size(self)));
  return fs::path(self).parent_path();
#else
  std::error_code ec;
  const fs::path self = fs::read_symlink("/proc/self/exe", ec);
  return ec ? fs::current_path() : self.parent_path();
#endif
}

void CleanLegacyOpenhouseDataDir(const fs::path& legacyDir) {
  std::error_code ec;
  if (!fs::is_directory(legacyDir, ec)) return;
  for (const char* name : {
           "openhouse-overlay", "openhouse-overlay.exe", "openhouse-overlay.vrmanifest",
           "doorman-dongle-manager", "doorman-dongle-manager.exe",
           "openhouse-installer", "openhouse-installer.exe",
           "update-checker", "update-checker.exe", "update-checker.vrmanifest",
           "openhouse-check", "openhouse-check.exe", "openhouse-check.vrmanifest"}) {
    RemoveFile(legacyDir / name);
  }
  fs::remove_all(legacyDir / "package", ec);
}

fs::path DataDirectory() {
#ifdef _WIN32
  const fs::path base = EnvPath(L"LOCALAPPDATA");
#else
  const fs::path xdg = EnvPath("XDG_DATA_HOME");
  const fs::path base = xdg.empty() ? HomeDirectory() / ".local" / "share" : xdg;
#endif
  const fs::path dst = base / "xjbhouse";
  const fs::path src = base / "openhouse";
  std::error_code ec;
  if (!fs::exists(dst, ec) && fs::is_directory(src, ec)) {
    fs::create_directories(dst, ec);
    for (const auto& entry : fs::directory_iterator(src, ec)) {
      if (entry.is_regular_file(ec) && entry.path().extension() == ".json") {
        fs::copy_file(entry.path(), dst / entry.path().filename(), fs::copy_options::skip_existing, ec);
      }
    }
  }
  static std::once_flag legacyCleaned;
  std::call_once(legacyCleaned, [&src] { CleanLegacyOpenhouseDataDir(src); });
  return dst;
}

fs::path ConfigDirectory() {
#ifdef _WIN32
  return EnvPath(L"APPDATA") / "lh";
#else
  const fs::path xdg = EnvPath("XDG_CONFIG_HOME");
  return (xdg.empty() ? HomeDirectory() / ".config" : xdg) / "lh";
#endif
}

bool ReadFile(const fs::path& p, std::string* out) {
  std::ifstream in(p, std::ios::binary);
  if (!in) return false;
  out->assign(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
  return !in.bad();
}

bool WriteFileAtomic(const fs::path& p, const std::string& data) {
  std::error_code ec;
  fs::create_directories(p.parent_path(), ec);
  fs::path temp = p;
  temp += ".new";
  {
    std::ofstream out(temp, std::ios::binary | std::ios::trunc);
    out << data;
    out.close();
    if (!out) return false;
  }
#ifdef _WIN32
  // Steam or a virus scanner can hold the file for a moment: tried for a few seconds.
  for (int i = 0; i < 20; ++i) {
    if (MoveFileExW(temp.c_str(), p.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(250));
  }
  fs::remove(temp, ec);
  return false;
#else
  fs::rename(temp, p, ec);
  return !ec;
#endif
}

void CopyOver(const fs::path& from, const fs::path& to) {
#ifdef _WIN32
  // CopyFileW, not std::filesystem::copy_file: some MinGW builds ignore overwrite_existing.
  for (int i = 0;; ++i) {
    const DWORD attrs = GetFileAttributesW(to.c_str());
    if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_READONLY))
      SetFileAttributesW(to.c_str(), attrs & ~DWORD(FILE_ATTRIBUTE_READONLY));
    if (CopyFileW(from.c_str(), to.c_str(), FALSE)) return;
    const DWORD err = GetLastError();
    // ERROR_USER_MAPPED_FILE: a program has the DLL loaded.
    const bool locked = err == ERROR_SHARING_VIOLATION || err == ERROR_LOCK_VIOLATION || err == ERROR_USER_MAPPED_FILE;
    if (locked && i < 20) {
      std::this_thread::sleep_for(std::chrono::milliseconds(250));
      continue;
    }
    // Still held: a loaded DLL can't be written over, but it can be renamed. The old copy is moved
    // aside (deleted at the next restart, or by the next install), and the new one goes in its place.
    if (locked) {
      fs::path aside = to;
      aside += ".old-" + std::to_string(GetTickCount64());
      if (MoveFileExW(to.c_str(), aside.c_str(), 0)) {
        if (CopyFileW(from.c_str(), to.c_str(), FALSE)) {
          if (!DeleteFileW(aside.c_str())) MoveFileExW(aside.c_str(), nullptr, MOVEFILE_DELAY_UNTIL_REBOOT);
          return;
        }
        MoveFileExW(aside.c_str(), to.c_str(), 0);   // put the old one back
      }
    }
    if (locked) throw std::runtime_error("Couldn't write " + Utf8(to) + ": a program still has it open. Close Steam and SteamVR completely, then try again.");
    if (err == ERROR_ACCESS_DENIED) throw std::runtime_error("Couldn't write " + Utf8(to) + ": access denied. Run the installer as administrator.");
    throw std::runtime_error("Couldn't copy " + Utf8(from) + " to " + Utf8(to) + " (error " + std::to_string(err) + ")");
  }
#else
  // A new file renamed over the old one, never written over: a running process (Steam loads
  // the driver too) keeps its old copy, where an overwritten one crashed it.
  std::error_code ec;
  fs::path temp = to;
  temp += ".new";
  fs::remove(temp, ec);
  if (fs::is_symlink(from)) {
    fs::create_symlink(fs::read_symlink(from), temp, ec);
  } else {
    fs::copy_file(from, temp, fs::copy_options::overwrite_existing, ec);
    // Its permissions, and always writable by the owner: a copy out of the read-only Nix store
    // kept them read-only.
    if (!ec) fs::permissions(temp, fs::status(from).permissions() | fs::perms::owner_write, ec);
  }
  if (!ec) fs::rename(temp, to, ec);
  if (ec) throw std::runtime_error("Couldn't copy " + Utf8(from) + " to " + Utf8(to) + ": " + ec.message());
#endif
}

void RemoveFile(const fs::path& p) {
#ifdef _WIN32
  const DWORD attrs = GetFileAttributesW(p.c_str());
  if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_READONLY)) {
    SetFileAttributesW(p.c_str(), attrs & ~DWORD(FILE_ATTRIBUTE_READONLY));
  }
#endif
  std::error_code ec;
  fs::remove(p, ec);
}

namespace {
fs::path SettingsFile() { return ConfigDirectory() / "installer.json"; }
nlohmann::json LoadSettings() {
  std::string text;
  if (!ReadFile(SettingsFile(), &text)) return nlohmann::json::object();
  nlohmann::json j = nlohmann::json::parse(text, nullptr, false);
  return j.is_object() ? j : nlohmann::json::object();
}
}  // namespace

std::string LoadSetting(const std::string& key) {
  const nlohmann::json j = LoadSettings();
  const auto it = j.find(key);
  return it != j.end() && it->is_string() ? it->get<std::string>() : std::string();
}

void SaveSetting(const std::string& key, const std::string& value) {
  nlohmann::json j = LoadSettings();
  j[key] = value;
  WriteFileAtomic(SettingsFile(), j.dump(2) + "\n");
}

// ---- processes ----

namespace {
#ifdef _WIN32
const wchar_t* kHosts[] = {L"steam.exe", L"steamwebhelper.exe", L"vrserver.exe", L"vrmonitor.exe", L"vrcompositor.exe",
                           L"vrdashboard.exe", L"vrwebhelper.exe", L"vrstartup.exe", L"vrservice.exe", L"monado-service.exe",
                           L"lhsession.exe", L"doorman-dongle-manager.exe", L"openhouse-installer.exe",
                           L"openhouse-overlay.exe", L"update-checker.exe", L"openhouse-check.exe"};
std::vector<std::pair<DWORD, std::string>> Hosts() {
  std::vector<std::pair<DWORD, std::string>> found;
  const DWORD selfPid = GetCurrentProcessId();
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return found;
  PROCESSENTRY32W e{};
  e.dwSize = sizeof e;
  for (BOOL ok = Process32FirstW(snap, &e); ok; ok = Process32NextW(snap, &e)) {
    if (e.th32ProcessID == selfPid) continue;
    for (const wchar_t* name : kHosts)
      if (_wcsicmp(e.szExeFile, name) == 0) found.emplace_back(e.th32ProcessID, Utf8(fs::path(e.szExeFile)));
  }
  CloseHandle(snap);
  return found;
}
bool ProcessCommandLineContainsFlag(DWORD pid, const wchar_t* flagLower) {
  struct UnicodeString {
    USHORT Length;
    USHORT MaximumLength;
    PWSTR Buffer;
  };
  using NtQueryInfoFn = LONG(NTAPI*)(HANDLE, ULONG, PVOID, ULONG, PULONG);
  static const auto ntQuery = reinterpret_cast<NtQueryInfoFn>(
      reinterpret_cast<void*>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationProcess")));
  if (!ntQuery) return false;
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) return false;
  constexpr ULONG kProcessCommandLineInformation = 60;
  ULONG needed = 0;
  (void)ntQuery(h, kProcessCommandLineInformation, nullptr, 0, &needed);
  if (needed < sizeof(UnicodeString) || needed > 65536) {
    CloseHandle(h);
    return false;
  }
  std::vector<BYTE> buf(needed + 256);
  ULONG got = 0;
  const LONG status = ntQuery(h, kProcessCommandLineInformation, buf.data(), ULONG(buf.size()), &got);
  CloseHandle(h);
  if (status < 0 || got < sizeof(UnicodeString)) return false;
  const auto* us = reinterpret_cast<const UnicodeString*>(buf.data());
  if (!us->Buffer || us->Length == 0) return false;
  const auto* bufStart = buf.data();
  const auto* bufEnd = buf.data() + buf.size();
  const auto* strStart = reinterpret_cast<const BYTE*>(us->Buffer);
  if (strStart < bufStart || strStart > bufEnd || size_t(bufEnd - strStart) < us->Length) return false;
  std::wstring cmd(us->Buffer, us->Length / sizeof(wchar_t));
  for (wchar_t& ch : cmd) {
    if (ch >= L'A' && ch <= L'Z') ch = wchar_t(ch - L'A' + L'a');
  }
  const std::wstring needle(flagLower);
  size_t pos = 0;
  while ((pos = cmd.find(needle, pos)) != std::wstring::npos) {
    const bool leftOk = (pos == 0 || cmd[pos - 1] == L' ' || cmd[pos - 1] == L'\t' || cmd[pos - 1] == L'"');
    const size_t after = pos + needle.size();
    const bool rightOk = (after == cmd.size() || cmd[after] == L' ' || cmd[after] == L'\t' ||
                          cmd[after] == L'"' || cmd[after] == L'=');
    if (leftOk && rightOk) return true;
    pos = after;
  }
  return false;
}

std::vector<DWORD> ExternalXjbProcesses() {
  std::vector<DWORD> pids;
  const DWORD selfPid = GetCurrentProcessId();
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return pids;
  PROCESSENTRY32W e{};
  e.dwSize = sizeof e;
  for (BOOL ok = Process32FirstW(snap, &e); ok; ok = Process32NextW(snap, &e)) {
    if (e.th32ProcessID != selfPid && _wcsicmp(e.szExeFile, L"xjbhouse.exe") == 0 &&
        ProcessCommandLineContainsFlag(e.th32ProcessID, L"--overlay")) {
      pids.push_back(e.th32ProcessID);
    }
  }
  CloseHandle(snap);
  return pids;
}

std::wstring QuoteWindowsArg(const std::wstring& w) {
  if (!w.empty() && w.find_first_of(L" \t\n\v\"") == std::wstring::npos) {
    return w;
  }
  std::wstring out;
  out.push_back(L'"');
  size_t backslashes = 0;
  for (wchar_t c : w) {
    if (c == L'\\') {
      ++backslashes;
    } else if (c == L'"') {
      out.append(backslashes * 2 + 1, L'\\');
      out.push_back(L'"');
      backslashes = 0;
    } else {
      if (backslashes) {
        out.append(backslashes, L'\\');
        backslashes = 0;
      }
      out.push_back(c);
    }
  }
  if (backslashes) {
    out.append(backslashes * 2, L'\\');
  }
  out.push_back(L'"');
  return out;
}
#else
const char* kHosts[] = {"vrserver", "vrmonitor", "vrcompositor", "vrdashboard", "vrwebhelper", "vrstartup",
                        "monado-service", "wivrn-server", "lhsession", "doorman-dongle-manager", "openhouse-installer"};
std::vector<std::pair<int, std::string>> Hosts() {
  std::vector<std::pair<int, std::string>> found;
  const int selfPid = int(getpid());
  DIR* d = opendir("/proc");
  if (!d) return found;
  while (dirent* e = readdir(d)) {
    const int pid = std::atoi(e->d_name);
    if (pid <= 0 || pid == selfPid) continue;
    std::string comm;
    if (!ReadFile(fs::path("/proc") / e->d_name / "comm", &comm)) continue;
    while (!comm.empty() && (comm.back() == '\n' || comm.back() == ' ')) comm.pop_back();
    for (const char* name : kHosts)
      if (comm == name) found.emplace_back(pid, comm);
  }
  closedir(d);
  return found;
}
#endif
}  // namespace

void StopExternalOverlayProcess() {
#ifdef _WIN32
  if (HANDLE ev = OpenEventW(EVENT_MODIFY_STATE, FALSE, L"Local\\XJBHouseVrOverlayStop")) {
    SetEvent(ev);
    CloseHandle(ev);
  }
  if (ExternalXjbProcesses().empty()) return;
  for (int i = 0; i < 40; ++i) {
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
    if (ExternalXjbProcesses().empty()) return;
  }
#endif
}

static std::string RuntimeId(unsigned long pid, const std::string& name) {
  return name + "#" + std::to_string(pid);
}

std::vector<std::string> RunningRuntimes(std::vector<std::string>* ids) {
  std::vector<std::string> names;
  if (ids) ids->clear();
  for (const auto& [pid, name] : Hosts()) {
    if (ids) ids->push_back(RuntimeId(pid, name));
    if (std::find(names.begin(), names.end(), name) == names.end()) names.push_back(name);
  }
#ifdef _WIN32
  const auto overlays = ExternalXjbProcesses();
  if (!overlays.empty()) names.push_back("xjbhouse.exe (--overlay)");
  if (ids) {
    for (DWORD pid : overlays) ids->push_back(RuntimeId(pid, "xjbhouse.exe (--overlay)"));
  }
#endif
  return names;
}

bool CloseRuntimes(const lh::platform::FirmwareFlashLock& guard, const std::vector<std::string>* approved) {
  if (!guard.Held() || lh::platform::FirmwareUpdaterRunning()) return false;
  const auto permitted = [approved](unsigned long pid, const std::string& name) {
    return !approved || std::find(approved->begin(), approved->end(), RuntimeId(pid, name)) != approved->end();
  };
#ifdef _WIN32
  const auto overlays = ExternalXjbProcesses();
  for (DWORD pid : overlays) {
    if (!permitted(pid, "xjbhouse.exe (--overlay)")) return false;
  }
  if (!overlays.empty()) StopExternalOverlayProcess();
  std::set<DWORD> terminatedPids;
  auto terminatePass = [&](bool* allUnkillable) -> bool {
    const auto hosts = Hosts();
    const bool busy = lh::platform::FirmwareUpdaterRunning();
    for (const auto& host : hosts) {
      if (!permitted(host.first, host.second) || busy) {
        if (allUnkillable) *allUnkillable = true;
        return false;
      }
    }
    if (hosts.empty()) {
      if (allUnkillable) *allUnkillable = false;
      return true;
    }
    bool anyProgressOrPending = false;
    bool anyDenied = false;
    for (const auto& host : hosts) {
      const DWORD pid = host.first;
      if (terminatedPids.count(pid) > 0) {
        // Already sent TerminateProcess to this PID; wait for kernel teardown.
        anyProgressOrPending = true;
        continue;
      }
      HANDLE h = OpenProcess(PROCESS_TERMINATE, FALSE, pid);
      if (h) {
        TerminateProcess(h, 0);
        CloseHandle(h);
        terminatedPids.insert(pid);
        anyProgressOrPending = true;
      } else {
        const DWORD err = GetLastError();
        if (err == ERROR_ACCESS_DENIED) {
          anyDenied = true;
        } else {
          // Process likely exited between snapshot and OpenProcess.
          anyProgressOrPending = true;
        }
      }
    }
    if (allUnkillable) *allUnkillable = (anyDenied && !anyProgressOrPending);
    return false;
  };

  bool allUnkillable = false;
  if (!terminatePass(&allUnkillable) && !allUnkillable) {
    for (int i = 0; i < 50; ++i) {
      std::this_thread::sleep_for(std::chrono::milliseconds(200));
      if (terminatePass(&allUnkillable)) break;
      if (allUnkillable) break;
    }
  }
  for (DWORD pid : ExternalXjbProcesses()) {
    if (!permitted(pid, "xjbhouse.exe (--overlay)") || lh::platform::FirmwareUpdaterRunning()) return false;
    if (HANDLE h = OpenProcess(PROCESS_TERMINATE, FALSE, pid)) {
      TerminateProcess(h, 0);
      CloseHandle(h);
    }
  }
  for (int i = 0; i < 20 && !ExternalXjbProcesses().empty(); ++i) {
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
  }
  if (!Hosts().empty() || !ExternalXjbProcesses().empty()) return false;
  std::this_thread::sleep_for(std::chrono::milliseconds(500));  // file handles go a moment after the process
  return Hosts().empty() && ExternalXjbProcesses().empty();
#else
  std::set<int> signaledPids;
  auto signalPass = [&](int sig, bool* allDenied) -> bool {
    const auto hosts = Hosts();
    for (const auto& host : hosts) {
      if (!permitted(host.first, host.second)) {
        if (allDenied) *allDenied = true;
        return false;
      }
    }
    if (hosts.empty()) {
      if (allDenied) *allDenied = false;
      return true;
    }
    bool anyProgressOrPending = false;
    bool anyPermDenied = false;
    for (const auto& host : hosts) {
      const int pid = host.first;
      if (sig == SIGTERM && signaledPids.count(pid) > 0) {
        anyProgressOrPending = true;
        continue;
      }
      if (kill(pid, sig) == 0) {
        if (sig == SIGTERM) signaledPids.insert(pid);
        anyProgressOrPending = true;
      } else if (errno == EPERM) {
        anyPermDenied = true;
      } else {
        anyProgressOrPending = true;
      }
    }
    if (allDenied) *allDenied = (anyPermDenied && !anyProgressOrPending);
    return false;
  };

  bool allDenied = false;
  if (!signalPass(SIGTERM, &allDenied) && !allDenied) {
    for (int i = 0; i < 50; ++i) {
      std::this_thread::sleep_for(std::chrono::milliseconds(200));
      if (signalPass(SIGTERM, &allDenied)) break;
      if (allDenied) break;
    }
  }
  if (!allDenied && !Hosts().empty()) {
    signalPass(SIGKILL, &allDenied);
    for (int i = 0; i < 10 && !Hosts().empty(); ++i) std::this_thread::sleep_for(std::chrono::milliseconds(200));
  }
  if (!Hosts().empty()) return false;
  std::this_thread::sleep_for(std::chrono::milliseconds(500));  // file handles go a moment after the process
  return Hosts().empty();
#endif
}

int RunProcess(const std::vector<std::string>& argv, const std::function<void(const std::string&)>& onLine,
               int timeoutMs, const lh::platform::OfflineFlash* firmware) {
  if (argv.empty()) return -1;
  if (firmware && lh::platform::OfflineRuntimeRunning()) return -1;
  // Drain and reap the writer even if the UI/log sink has already gone away.
  std::exception_ptr callbackError;
  const auto line = [&](const std::string& text) {
    if (onLine && !callbackError) {
      try { onLine(text); } catch (...) { callbackError = std::current_exception(); }
    }
  };
  std::string pending;
  auto feed = [&](const char* data, size_t n) {
    for (size_t i = 0; i < n; ++i) {
      const char c = data[i];
      if (c == '\n' || c == '\r') {
        if (!pending.empty()) line(pending);
        pending.clear();
      } else {
        pending += c;
      }
    }
  };
#ifdef _WIN32
  auto hasNonAsciiW = [](const std::wstring& w) {
    return std::any_of(w.begin(), w.end(), [](wchar_t c) { return static_cast<unsigned>(c) >= 0x80u; });
  };
  auto tryShortAsciiW = [&](const std::wstring& w) -> std::wstring {
    if (w.empty() || !hasNonAsciiW(w)) return w;
    const DWORD needed = GetShortPathNameW(w.c_str(), nullptr, 0);
    if (needed > 0) {
      std::wstring buf(needed, L'\0');
      const DWORD got = GetShortPathNameW(w.c_str(), buf.data(), needed);
      if (got > 0 && got < needed) {
        buf.resize(got);
        if (!buf.empty() && GetFileAttributesW(buf.c_str()) != INVALID_FILE_ATTRIBUTES) return buf;
      }
    }
    return w;
  };
  const std::wstring rawExe = Wide(argv[0]);
  const std::wstring cmdExe = tryShortAsciiW(rawExe);
  std::wstring command;
  for (size_t i = 0; i < argv.size(); ++i) {
    command += (command.empty() ? L"" : L" ");
    command += QuoteWindowsArg(i == 0 ? cmdExe : Wide(argv[i]));
  }
  // 32-bit ANSI tools (e.g. SteamVR's lighthouse_watchman_update.exe) can fail if %TEMP%/%TMP%
  // points into a non-ASCII user folder; give only the child process an ASCII temp dir when needed.
  std::vector<wchar_t> unicodeEnv;
  {
    wchar_t curTmp[MAX_PATH * 2]{};
    const DWORD tn = GetTempPathW(DWORD(std::size(curTmp)), curTmp);
    const std::wstring curTmpW = (tn > 0 && tn < std::size(curTmp)) ? std::wstring(curTmp, tn) : std::wstring();
    if (hasNonAsciiW(curTmpW)) {
      auto envDirW = [](const wchar_t* name) -> fs::path {
        wchar_t b[MAX_PATH * 2]{};
        const DWORD n = GetEnvironmentVariableW(name, b, DWORD(std::size(b)));
        return (n > 0 && n < std::size(b)) ? fs::path(b) : fs::path();
      };
      std::vector<fs::path> candidates;
      if (const fs::path pd = envDirW(L"ProgramData"); !pd.empty()) candidates.push_back(pd / "xjbhouse" / "tmp");
      if (const fs::path sd = envDirW(L"SystemDrive"); !sd.empty()) {
        std::wstring root = sd.wstring();
        if (!root.empty() && root.back() != L'\\' && root.back() != L'/') root += L'\\';
        candidates.push_back(fs::path(root) / "Users" / "Public" / "xjbhouse-tmp");
      }
      candidates.push_back(fs::path(L"C:\\Users\\Public\\xjbhouse-tmp"));
      std::wstring asciiTmp;
      for (const auto& cand : candidates) {
        const std::wstring cw = cand.wstring();
        if (cw.empty() || hasNonAsciiW(cw)) continue;
        std::error_code ec;
        fs::create_directories(cand, ec);
        if (!ec) { asciiTmp = cw; break; }
      }
      if (!asciiTmp.empty()) {
        if (LPWCH raw = GetEnvironmentStringsW()) {
          bool sawTemp = false, sawTmp = false;
          for (const wchar_t* p = raw; *p;) {
            const size_t len = std::wcslen(p);
            std::wstring entry(p, len);
            const size_t eq = entry.find(L'=', 1);  // skip leading '=' hidden drive entries
            if (eq != std::wstring::npos) {
              const std::wstring key = entry.substr(0, eq);
              if (_wcsicmp(key.c_str(), L"TEMP") == 0) { entry = L"TEMP=" + asciiTmp; sawTemp = true; }
              else if (_wcsicmp(key.c_str(), L"TMP") == 0) { entry = L"TMP=" + asciiTmp; sawTmp = true; }
            }
            unicodeEnv.insert(unicodeEnv.end(), entry.begin(), entry.end());
            unicodeEnv.push_back(L'\0');
            p += len + 1;
          }
          FreeEnvironmentStringsW(raw);
          if (!sawTemp) {
            const std::wstring e = L"TEMP=" + asciiTmp;
            unicodeEnv.insert(unicodeEnv.end(), e.begin(), e.end());
            unicodeEnv.push_back(L'\0');
          }
          if (!sawTmp) {
            const std::wstring e = L"TMP=" + asciiTmp;
            unicodeEnv.insert(unicodeEnv.end(), e.begin(), e.end());
            unicodeEnv.push_back(L'\0');
          }
          unicodeEnv.push_back(L'\0');
        }
      }
    }
  }
  SECURITY_ATTRIBUTES sa{sizeof sa, nullptr, TRUE};
  HANDLE nulIn = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                             &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  HANDLE readEnd = nullptr, writeEnd = nullptr;
  if (!CreatePipe(&readEnd, &writeEnd, &sa, 0)) {
    if (nulIn != INVALID_HANDLE_VALUE) CloseHandle(nulIn);
    return -1;
  }
  SetHandleInformation(readEnd, HANDLE_FLAG_INHERIT, 0);

  STARTUPINFOEXW siex{};
  siex.StartupInfo.cb = sizeof(STARTUPINFOEXW);
  siex.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
  siex.StartupInfo.wShowWindow = SW_HIDE;
  siex.StartupInfo.hStdOutput = writeEnd;
  siex.StartupInfo.hStdError = writeEnd;
  siex.StartupInfo.hStdInput = (nulIn != INVALID_HANDLE_VALUE) ? nulIn : nullptr;

  std::vector<HANDLE> firmwareHandles;
  if (firmware && !firmware->DuplicateForChild(firmwareHandles)) {
    CloseHandle(readEnd);
    CloseHandle(writeEnd);
    if (nulIn != INVALID_HANDLE_VALUE) CloseHandle(nulIn);
    return -1;
  }
  std::vector<HANDLE> inheritHandles{writeEnd};
  if (nulIn != INVALID_HANDLE_VALUE) inheritHandles.push_back(nulIn);
  inheritHandles.insert(inheritHandles.end(), firmwareHandles.begin(), firmwareHandles.end());

  SIZE_T attrSize = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &attrSize);
  std::vector<BYTE> attrBuf;
  bool haveAttrList = false;
  if (attrSize > 0) {
    attrBuf.resize(attrSize);
    siex.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attrBuf.data());
    if (InitializeProcThreadAttributeList(siex.lpAttributeList, 1, 0, &attrSize)) {
      if (UpdateProcThreadAttribute(siex.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                    inheritHandles.data(), inheritHandles.size() * sizeof(HANDLE), nullptr, nullptr)) {
        haveAttrList = true;
      } else {
        DeleteProcThreadAttributeList(siex.lpAttributeList);
        siex.lpAttributeList = nullptr;
      }
    } else {
      siex.lpAttributeList = nullptr;
    }
  }

  PROCESS_INFORMATION pi{};
  const std::wstring dir = tryShortAsciiW(Wide(Utf8(Path(argv[0]).parent_path())));
  const wchar_t* appName = (!rawExe.empty() && GetFileAttributesW(rawExe.c_str()) != INVALID_FILE_ATTRIBUTES)
      ? rawExe.c_str()
      : nullptr;
  void* envPtr = unicodeEnv.empty() ? nullptr : unicodeEnv.data();
  const DWORD envFlags = unicodeEnv.empty() ? 0 : CREATE_UNICODE_ENVIRONMENT;
  DWORD creationFlags = CREATE_NO_WINDOW | envFlags;
  if (haveAttrList) {
    creationFlags |= EXTENDED_STARTUPINFO_PRESENT;
  } else {
    siex.StartupInfo.cb = sizeof(STARTUPINFOW);
  }
  std::wstring cmdCopy = command;
  // A wired writer must inherit only the active leases and its standard streams.
  // Do not fall back to unrestricted inheritance for a firmware process.
  const bool allowLaunch = !firmware || (haveAttrList && !lh::platform::OfflineRuntimeRunning());
  BOOL created = allowLaunch && CreateProcessW(appName, cmdCopy.data(), nullptr, nullptr, TRUE, creationFlags, envPtr,
                                              dir.empty() ? nullptr : dir.c_str(), &siex.StartupInfo, &pi);
  if (firmware) for (HANDLE h : firmwareHandles) CloseHandle(h);
  if (!created && haveAttrList && !firmware) {
    // Fallback without EXTENDED_STARTUPINFO_PRESENT if a security hook rejects handle-list init.
    DeleteProcThreadAttributeList(siex.lpAttributeList);
    siex.lpAttributeList = nullptr;
    haveAttrList = false;
    siex.StartupInfo.cb = sizeof(STARTUPINFOW);
    cmdCopy = command;
    created = CreateProcessW(appName, cmdCopy.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW | envFlags, envPtr,
                             dir.empty() ? nullptr : dir.c_str(), &siex.StartupInfo, &pi);
  }
  if (haveAttrList) {
    DeleteProcThreadAttributeList(siex.lpAttributeList);
    siex.lpAttributeList = nullptr;
  }
  CloseHandle(writeEnd);
  if (nulIn != INVALID_HANDLE_VALUE) CloseHandle(nulIn);
  if (!created) {
    CloseHandle(readEnd);
    return -1;
  }

  auto drainPipe = [&](bool* gotAny) -> bool {
    if (gotAny) *gotAny = false;
    char buffer[512];
    for (int round = 0; round < 64; ++round) {
      DWORD avail = 0;
      if (!PeekNamedPipe(readEnd, nullptr, 0, nullptr, &avail, nullptr)) {
        return false;
      }
      if (avail == 0) break;
      DWORD n = 0;
      if (!::ReadFile(readEnd, buffer, std::min<DWORD>(avail, DWORD(sizeof buffer)), &n, nullptr) || n == 0) {
        return false;
      }
      feed(buffer, n);
      if (gotAny) *gotAny = true;
    }
    return true;
  };

  const auto deadline = timeoutMs > 0
      ? std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs)
      : std::chrono::steady_clock::time_point::max();
  bool timedOut = false;
  for (;;) {
    bool gotAny = false;
    drainPipe(&gotAny);
    const DWORD waitRes = WaitForSingleObject(pi.hProcess, gotAny ? 0 : 25);
    if (waitRes == WAIT_OBJECT_0) {
      // Drain any remaining buffered output without blocking on lingering grandchildren.
      const auto postExitEnd = std::chrono::steady_clock::now() + std::chrono::milliseconds(200);
      while (std::chrono::steady_clock::now() < postExitEnd) {
        bool more = false;
        if (!drainPipe(&more) || !more) break;
      }
      break;
    }
    if (!timedOut && timeoutMs > 0 && std::chrono::steady_clock::now() >= deadline) {
      timedOut = true;
      if (firmware) {
        line("刷写工具超时，正在等待工具退出，设备锁仍在占用");
        continue;
      }
      TerminateProcess(pi.hProcess, 1);
      WaitForSingleObject(pi.hProcess, 2000);
      drainPipe(nullptr);
      break;
    }
  }
  CloseHandle(readEnd);
  DWORD code = 1;
  if (timedOut) {
    if (!pending.empty()) {
      line(pending);
      pending.clear();
    }
    line("Error: process timed out after " + std::to_string(timeoutMs) + " ms");
    code = 124;
  } else {
    GetExitCodeProcess(pi.hProcess, &code);
  }
  CloseHandle(pi.hProcess);
  CloseHandle(pi.hThread);
#else
  int fds[2];
  if (pipe(fds) != 0) return -1;
  fcntl(fds[0], F_SETFD, FD_CLOEXEC);
  fcntl(fds[1], F_SETFD, FD_CLOEXEC);
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0);
  posix_spawn_file_actions_adddup2(&actions, fds[1], 1);
  posix_spawn_file_actions_adddup2(&actions, fds[1], 2);
  posix_spawn_file_actions_addclose(&actions, fds[0]);
  posix_spawn_file_actions_addclose(&actions, fds[1]);
  std::vector<char*> args;
  for (const auto& a : argv) args.push_back(const_cast<char*>(a.c_str()));
  args.push_back(nullptr);
  pid_t pid = 0;
  const int rc = posix_spawnp(&pid, args[0], &actions, nullptr, args.data(), environ);
  posix_spawn_file_actions_destroy(&actions);
  close(fds[1]);
  if (rc != 0) { close(fds[0]); return -1; }
  const int fl = fcntl(fds[0], F_GETFL, 0);
  if (fl >= 0) fcntl(fds[0], F_SETFL, fl | O_NONBLOCK);

  auto drainFd = [&](bool* eofOut) {
    char buffer[512];
    for (int round = 0; round < 64; ++round) {
      const ssize_t n = read(fds[0], buffer, sizeof buffer);
      if (n > 0) {
        feed(buffer, size_t(n));
      } else if (n == 0) {
        if (eofOut) *eofOut = true;
        break;
      } else {
        if (errno == EINTR) continue;
        if (errno != EAGAIN && errno != EWOULDBLOCK && eofOut) *eofOut = true;
        break;
      }
    }
  };

  const auto deadline = timeoutMs > 0
      ? std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs)
      : std::chrono::steady_clock::time_point::max();
  bool timedOut = false;
  bool eof = false;
  int status = 0;
  pid_t waited = 0;
  for (;;) {
    int waitMs = 25;
    if (!timedOut && timeoutMs > 0) {
      const auto now = std::chrono::steady_clock::now();
      if (now >= deadline) {
        timedOut = true;
        if (!firmware) break;
        line("刷写工具超时，正在等待工具退出，设备锁仍在占用");
        continue;
      }
      const auto rem = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
      if (rem < waitMs) waitMs = std::max<int>(1, int(rem));
    }
    if (!eof) {
      pollfd p{fds[0], POLLIN, 0};
      const int pr = poll(&p, 1, waitMs);
      if (pr > 0 && (p.revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL))) {
        drainFd(&eof);
      }
    } else {
      std::this_thread::sleep_for(std::chrono::milliseconds(std::min(waitMs, 10)));
    }
    waited = waitpid(pid, &status, WNOHANG);
    if (waited == pid) {
      drainFd(&eof);
      break;
    }
    if (waited < 0 && errno != EINTR) {
      break;
    }
  }
  if (timedOut && !firmware) {
    kill(pid, SIGKILL);
    do { waited = waitpid(pid, &status, 0); } while (waited < 0 && errno == EINTR);
    drainFd(&eof);
  }
  close(fds[0]);
  int code = -1;
  if (timedOut) {
    if (!pending.empty()) {
      line(pending);
      pending.clear();
    }
    line("Error: process timed out after " + std::to_string(timeoutMs) + " ms");
    code = 124;
  } else {
    code = waited == pid && WIFEXITED(status) ? WEXITSTATUS(status) : -1;
  }
#endif
  if (!pending.empty()) line(pending);
  if (callbackError) std::rethrow_exception(callbackError);
  return int(code);
}

bool HaveProgram(const char* name) {
#ifdef _WIN32
  (void)name;
  return false;
#else
  const char* path = std::getenv("PATH");
  if (!path) return false;
  std::string p = path;
  size_t start = 0;
  while (start <= p.size()) {
    const size_t end = p.find(':', start);
    const std::string dir = p.substr(start, end == std::string::npos ? std::string::npos : end - start);
    if (!dir.empty() && access((dir + "/" + name).c_str(), X_OK) == 0) return true;
    if (end == std::string::npos) break;
    start = end + 1;
  }
  return false;
#endif
}

std::string PickFolder(const std::string& title) {
#ifdef _WIN32
  auto browseOnSta = [&]() -> std::string {
    const std::wstring wtitle = Wide(title);
    BROWSEINFOW bi{};
    bi.hwndOwner = nullptr;
    bi.lpszTitle = wtitle.c_str();
    bi.ulFlags = BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE;
    PIDLIST_ABSOLUTE item = SHBrowseForFolderW(&bi);
    if (!item) return {};
    wchar_t path[MAX_PATH * 2]{};
    const bool ok = SHGetPathFromIDListW(item, path);
    CoTaskMemFree(item);
    return ok ? Utf8(fs::path(path)) : std::string();
  };
  const HRESULT co = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  if (SUCCEEDED(co)) {
    std::string result = browseOnSta();
    CoUninitialize();
    return result;
  }
  if (co == RPC_E_CHANGED_MODE) {
    // Current thread (e.g. Tokio worker) is MTA: run STA folder picker on a dedicated STA thread.
    std::string result;
    std::thread([&] {
      const HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
      if (SUCCEEDED(hr)) {
        result = browseOnSta();
        CoUninitialize();
      }
    }).join();
    return result;
  }
  return {};
#else
  std::string chosen;
  auto run = [&](std::vector<std::string> argv) {
    chosen.clear();
    const int rc = RunProcess(argv, [&](const std::string& l) { if (chosen.empty() && !l.empty() && l[0] == '/') chosen = l; }, 0);
    return rc == 0 && !chosen.empty();
  };
  if (HaveProgram("zenity") && run({"zenity", "--file-selection", "--directory", "--title=" + title})) return chosen;
  if (HaveProgram("kdialog") && run({"kdialog", "--getexistingdirectory", Utf8(HomeDirectory()), "--title", title})) return chosen;
  return {};
#endif
}

void StartApp(const fs::path& exe) {
#ifdef _WIN32
  // Launch asynchronously: ShellExecuteW on the GUI thread can stall for seconds on Defender /
  // SmartScreen checks for freshly extracted binaries. Prefer CreateProcessW for direct .exe
  // launches, falling back to ShellExecuteW on the worker thread if needed.
  std::thread([exe] {
    std::wstring cmd = L"\"" + exe.wstring() + L"\"";
    const std::wstring dir = exe.parent_path().wstring();
    STARTUPINFOW si{sizeof si};
    PROCESS_INFORMATION pi{};
    if (CreateProcessW(exe.c_str(), cmd.data(), nullptr, nullptr, FALSE, CREATE_NEW_PROCESS_GROUP, nullptr,
                       dir.empty() ? nullptr : dir.c_str(), &si, &pi)) {
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      return;
    }
    const HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    ShellExecuteW(nullptr, L"open", exe.c_str(), nullptr, dir.empty() ? nullptr : dir.c_str(), SW_SHOWNORMAL);
    if (SUCCEEDED(hr)) CoUninitialize();
  }).detach();
#else
  std::thread([exe] { RunProcess({Utf8(exe)}, nullptr, 0); }).detach();
#endif
}

void OpenInFileManager(const fs::path& p) {
#ifdef _WIN32
  std::thread([p] {
    const HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    ShellExecuteW(nullptr, L"open", p.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
    if (SUCCEEDED(hr)) CoUninitialize();
  }).detach();
#else
  std::thread([p] { RunProcess({"xdg-open", Utf8(p)}, nullptr, 0); }).detach();
#endif
}

}  // namespace openhouse::installer
