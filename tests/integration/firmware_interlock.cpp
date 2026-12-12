// Windows process-level simulation. Links the real background job and process
// launcher but no USB library. The only executable launched is this test itself.
#include "bridge/bridge_runtime.hpp"
#include "system.hpp"

#include <iostream>
#include <string>
#include <thread>
#include <vector>

using namespace std::chrono_literals;
using namespace lh::platform;
using namespace openhouse::installer;
using namespace simulated;
using xjb::bridge::BackgroundJob;

namespace {
#define CHECK_LOCK(expr) do { if (!(expr)) throw std::runtime_error(std::string(#expr) + " at line " + std::to_string(__LINE__)); } while (0)

struct Shared {
  volatile LONG ready, start, readers, writers, desktop, conflicts;
  volatile LONG opened, offline, ota, denied;
  volatile LONG alive, canExit;
};

template<class F> void WaitUntil(F f) {
  const auto end = std::chrono::steady_clock::now() + 15s;
  while (!f()) {
    CHECK_LOCK(std::chrono::steady_clock::now() < end);
    std::this_thread::sleep_for(1ms);
  }
}

struct Simulation {
  std::string exe, token;
  fs::path root;
  HANDLE mapping = nullptr;
  Shared* shared = nullptr;
  explicit Simulation(const std::string& session) : token(session) {
    CHECK_LOCK(!token.empty() && token.find_first_not_of("0123456789-") == std::string::npos);
    wchar_t path[32768];
    const auto length = GetModuleFileNameW(nullptr, path, DWORD(std::size(path)));
    CHECK_LOCK(length > 0 && length < std::size(path));
    exe = Utf8(path);
    root = fs::temp_directory_path() / ("xjb-interlock-" + token);
    CHECK_LOCK(_wputenv_s(L"LOCALAPPDATA", root.c_str()) == 0);
    CHECK_LOCK(_wputenv_s(L"APPDATA", root.c_str()) == 0);
    CHECK_LOCK(_wputenv_s(L"LH_STEAM_ROOT", (root / "steam").c_str()) == 0);
    CHECK_LOCK(_wputenv_s(L"STEAMVR_PATH", L"") == 0);
    mapping = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, 0, sizeof(Shared),
                                 (L"Local\\xjb-interlock-" + ToWide(token)).c_str());
    CHECK_LOCK(mapping);
    shared = static_cast<Shared*>(MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, sizeof(Shared)));
    CHECK_LOCK(shared);
  }
  ~Simulation() {
    UnmapViewOfFile(shared);
    CloseHandle(mapping);
  }
  int Child(const std::string& action, int n = 1, int timeout = 0,
            const OfflineFlash* permit = nullptr,
            const std::function<void(const std::string&)>& output = {}) {
    return RunProcess({exe, action, token, std::to_string(n)}, output, timeout, permit);
  }

  // Distinct processes record time spent *inside* each real lock. Auto-OTA may
  // share a live driver, but it must never overlap another firmware writer.
  void Compete(bool driver, int rounds) {
    auto& s = *shared;
    InterlockedIncrement(&s.ready);
    WaitUntil([&] { return s.start != 0; });
    for (int i = 0; i < rounds; ++i) {
      if (driver) {
        TrackingUsbLease tracking;
        if (tracking.TryAcquire()) {
          InterlockedIncrement(&s.readers);
          if (s.desktop) InterlockedIncrement(&s.conflicts);
          InterlockedIncrement(&s.opened);
          FirmwareFlashLock lock;
          FirmwareActivity maintenance;
          if ((i % 3 == 0) && lock.TryAcquire(0) && maintenance.Acquire()) {
            if (InterlockedIncrement(&s.writers) != 1) InterlockedIncrement(&s.conflicts);
            InterlockedIncrement(&s.ota);
            std::this_thread::yield();
            InterlockedDecrement(&s.writers);
          }
          std::this_thread::yield();
          if (s.desktop) InterlockedIncrement(&s.conflicts);
          InterlockedDecrement(&s.readers);
        } else InterlockedIncrement(&s.denied);
      } else {
        auto permit = OfflineFlash::Reserve(nullptr, 0ms);
        if (permit) {
          if (InterlockedIncrement(&s.writers) != 1) InterlockedIncrement(&s.conflicts);
          InterlockedIncrement(&s.desktop);
          if (s.readers) InterlockedIncrement(&s.conflicts);
          InterlockedIncrement(&s.offline);
          std::this_thread::yield();
          if (s.readers) InterlockedIncrement(&s.conflicts);
          InterlockedDecrement(&s.desktop);
          InterlockedDecrement(&s.writers);
        } else InterlockedIncrement(&s.denied);
      }
      if (i % 8 == 0) std::this_thread::sleep_for(1ms);
    }
  }

  void Race(int n) {
    auto& s = *shared;
    std::vector<std::future<int>> children;
    for (int i = 0; i < 4; ++i)
      children.emplace_back(std::async(std::launch::async, [&, i] {
        return Child(i % 2 ? "driver" : "desktop", n);
      }));
    WaitUntil([&] { return s.ready == 4; });
    InterlockedExchange(&s.start, 1);
    for (auto& proc : children) CHECK_LOCK(proc.get() == 0);
    std::cout << "attempts=" << 4*n << " runtime=" << s.opened << " desktop=" << s.offline
              << " driverOTA=" << s.ota << " denied=" << s.denied << " overlaps=" << s.conflicts << std::endl;
    CHECK_LOCK(!s.conflicts && !s.readers && !s.writers && !s.desktop);
    CHECK_LOCK(s.opened > 0 && s.offline > 0 && s.ota > 0 && s.denied > 0);
    CHECK_LOCK(s.opened + s.offline + s.denied == 4*n);
  }

  fs::path Driver() const { return root / "SteamVR/drivers/lighthouse/bin/win64/driver_lighthouse.dll"; }

  void CheckLoader(bool permitted, int n) {
    // Only the test DLL is placed here. A stock loader doesn't use XJB's mutexes.
    const auto path = Driver();
    for (int i = 0; i < n; ++i) {
      HMODULE module = LoadLibraryW(path.c_str());
      if (module) {
        FreeLibrary(module);
        CHECK_LOCK(permitted);
      } else {
        const DWORD why = GetLastError();
        CHECK_LOCK(!permitted && why == ERROR_SHARING_VIOLATION);
      }
    }
  }

  void HoldDriver() {
    HMODULE module = LoadLibraryW(Driver().c_str());
    CHECK_LOCK(module);
    InterlockedExchange(&shared->alive, 1);
    WaitUntil([&] { return shared->canExit != 0; });
    CHECK_LOCK(FreeLibrary(module));
  }

  void DriverReplacement() {
    const auto dll = Driver();
    const auto backup = fs::path(dll) += ".stock";
    const auto paths = root / "openvr/openvrpaths.vrpath";
    const auto config = root / "lh/installer.json";
    fs::create_directories(dll.parent_path());
    fs::create_directories(paths.parent_path());
    fs::create_directories(config.parent_path());
    const auto runtime = Utf8(root / "SteamVR");
    std::string image;
    CHECK_LOCK(ReadFile(Path(LH_TEST_STOCK_DRIVER), &image));
    CHECK_LOCK(WriteFileAtomic(dll, image));
    CHECK_LOCK(WriteFileAtomic(paths, xjb::bridge::json{{"runtime", {runtime}}}.dump()));
    CHECK_LOCK(Child("load") == 0);
    {
      // Standalone stock installation with no XJB history remains usable only
      // during exclusive offline access.
      auto permit = BackgroundJob::ReserveFlash();
      CHECK_LOCK(Child("blocked", 100) == 0);
      CHECK_LOCK(!MoveFileW(dll.c_str(), backup.c_str()));
      CHECK_LOCK(GetLastError() == ERROR_SHARING_VIOLATION);
    }
    CHECK_LOCK(Child("load") == 0);
    CHECK_LOCK(WriteFileAtomic(backup, image));
    int refused = 0;
    const auto deny = [&](fs::path selected = {}) {
      std::string reason;
      CHECK_LOCK(!OfflineFlash::Reserve(&reason, 0ms, selected));
      CHECK_LOCK(!reason.empty() && !FirmwareFlashLock::IsLocked());
      ++refused;
    };
    deny(); // stock replaced XJB while SteamVR is stopped
    CHECK_LOCK(fs::remove(dll));
    deny(); // Steam has removed the DLL but hasn't installed the new one
    CHECK_LOCK(WriteFileAtomic(dll, "MZ"));
    deny();
    CHECK_LOCK(WriteFileAtomic(dll, image + "xjbhouse-version:1.3.6.05;"));
    deny(); // old driver, same release number, missing lock support
    const auto compatible = image + "xjbhouse-version:1.3.6.05;xjbhouse-flash-interlock:1;";
    CHECK_LOCK(WriteFileAtomic(dll, compatible));
    // The loader can have an arbitrary process name and no open file handles
    // after mapping the DLL. A successful process-name check alone isn't enough.
    auto loader = std::async(std::launch::async, [&] { return Child("preload"); });
    WaitUntil([&] { return shared->alive == 1; });
    deny();
    InterlockedExchange(&shared->canExit, 1);
    CHECK_LOCK(loader.get() == 0);
    InterlockedExchange(&shared->canExit, 0);
    InterlockedExchange(&shared->alive, 0);
    CHECK_LOCK(OfflineFlash::Reserve(nullptr, 0ms));
    CHECK_LOCK(SetFileAttributesW(dll.c_str(), FILE_ATTRIBUTE_READONLY));
    deny();
    CHECK_LOCK(SetFileAttributesW(dll.c_str(), FILE_ATTRIBUTE_NORMAL));
    HANDLE held = CreateFileW(dll.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr);
    CHECK_LOCK(held != INVALID_HANDLE_VALUE);
    deny();
    CloseHandle(held);
    const auto other = root / "another";
    const auto otherDll = other / "drivers/lighthouse/bin/win64/driver_lighthouse.dll";
    fs::create_directories(otherDll.parent_path());
    CHECK_LOCK(WriteFileAtomic(otherDll, image + "liblh session started"));
    deny(other);
    CHECK_LOCK(WriteFileAtomic(config, xjb::bridge::json{{"steamvr", Utf8(other)}}.dump()));
    deny(); // selection differs from the active OpenVR path
    CHECK_LOCK(WriteFileAtomic(otherDll, compatible));
    {
      auto permit = BackgroundJob::ReserveFlash();
      CHECK_LOCK(Child("blocked", 100) == 0);
      CHECK_LOCK(CreateFileW(otherDll.c_str(), GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr)
                 == INVALID_HANDLE_VALUE);
    }
    CHECK_LOCK(WriteFileAtomic(config, "{"));
    deny();
    CHECK_LOCK(fs::remove(config));
    CHECK_LOCK(fs::remove(otherDll));
    for (auto p = otherDll.parent_path(); p != root; p = p.parent_path()) CHECK_LOCK(fs::remove(p));
    CHECK_LOCK(fs::remove(config.parent_path()));
    CHECK_LOCK(WriteFileAtomic(paths, "invalid"));
    deny();
    CHECK_LOCK(WriteFileAtomic(paths, xjb::bridge::json{{"runtime", {runtime}}}.dump()));
    CHECK_LOCK(Child("load") == 0);
    std::string after;
    CHECK_LOCK(ReadFile(dll, &after) && after == compatible);
    std::cout << "covered, missing, incomplete, incompatible, busy and path failures rejected=" << refused
              << " blocked external fixture loads=200, preloaded and read-only rejected, bytes unchanged, recovery OK\n";
  }

  void CleanDrivers() {
    CHECK_LOCK(fs::remove(root / "openvr/openvrpaths.vrpath"));
    CHECK_LOCK(fs::remove(root / "openvr"));
    CHECK_LOCK(fs::remove(Driver()));
    CHECK_LOCK(fs::remove(fs::path(Driver()) += ".stock"));
    for (auto p = Driver().parent_path(); p != root; p = p.parent_path()) CHECK_LOCK(fs::remove(p));
  }

  void ChildLifetime() {
    auto path = root / "xjbhouse" / "maintenance.lock";
    HANDLE updating = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr,
                                  OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    CHECK_LOCK(updating != INVALID_HANDLE_VALUE);
    CHECK_LOCK(!OfflineFlash::Reserve(nullptr, 0ms) && !FirmwareFlashLock::IsLocked());
    CloseHandle(updating);
    auto permit = BackgroundJob::ReserveFlash();
    host = Host::Updater;
    CHECK_LOCK(Child("slow", 1, 0, permit.get()) == -1 && !shared->alive);
    host = Host::None;
    // Even an exception in logging or a timeout must leave the test writer alive
    // until the scheduled acknowledgement. No actual tool or device is used.
    CHECK_LOCK(Child("slow", 1, 10, permit.get()) == 124);
    CHECK_LOCK(shared->alive == 2);
    InterlockedExchange(&shared->alive, 0);
    bool caught = false;
    try {
      Child("slow", 1, 0, permit.get(), [](const std::string&) { throw std::runtime_error("log"); });
    } catch (const std::runtime_error& e) { caught = std::string(e.what()) == "log"; }
    CHECK_LOCK(caught && shared->alive == 2);
    permit.reset();
    InterlockedExchange(&shared->alive, 0);
    CHECK_LOCK(Child("parent") == 0); // Simulated parent exits before the writer.
    WaitUntil([&] { return shared->alive == 1; });
    TrackingUsbLease driver;
    CHECK_LOCK(FirmwareFlashLock::IsLocked() && !driver.TryAcquire());
    CHECK_LOCK(!OfflineFlash::Reserve(nullptr, 0ms));
    CHECK_LOCK(!FileAvailable(L"maintenance.lock") && !FileAvailable(L"tracking_usb.lock"));
    CHECK_LOCK(Child("blocked", 100) == 0);
    InterlockedExchange(&shared->canExit, 1);
    WaitUntil([&] { return shared->alive == 2 && !FirmwareFlashLock::IsLocked(); });
    WaitUntil([&] { return FileAvailable(L"maintenance.lock") && FileAvailable(L"tracking_usb.lock"); });
    CHECK_LOCK(Child("load") == 0);
    CHECK_LOCK(OfflineFlash::Reserve(nullptr, 0ms));
    std::cout << "writer timeout, log exception, parent loss, inherited leases, 100 blocked loads and release OK\n";
  }

  bool FileAvailable(const wchar_t* file) {
    const HANDLE probe = CreateFileW((root / L"xjbhouse" / file).c_str(), GENERIC_READ, 0,
                                     nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (probe == INVALID_HANDLE_VALUE) return false;
    CloseHandle(probe);
    return true;
  }
};

enum class Pause { Ok, Fail, Runtime };
std::atomic<Pause> pauseMode{Pause::Ok};

void Jobs() {
  for (auto blocked : {Host::Driver, Host::Monitor, Host::Steam, Host::Service,
                       Host::Updater, Host::NoSnapshot, Host::NoFirst, Host::NoNext}) {
    host = blocked;
    CHECK_LOCK(!OfflineFlash::Reserve(nullptr, 0ms));
    CHECK_LOCK(!FirmwareFlashLock::IsLocked());
    CHECK_LOCK(FirmwareUpdaterRunning() == (blocked == Host::Updater || blocked == Host::NoSnapshot ||
                                           blocked == Host::NoFirst || blocked == Host::NoNext));
  }
  host = Host::None;
  {
    TrackingUsbLease runtime;
    CHECK_LOCK(runtime.TryAcquire());
    CHECK_LOCK(!OfflineFlash::Reserve(nullptr, 0ms));
    auto flash = std::async(std::launch::async, [] { return OfflineFlash::Reserve(); });
    WaitUntil([] { return FirmwareFlashLock::IsLocked(); });
    runtime.Release(); // simulate a watchdog draining its last HID handle
    CHECK_LOCK(flash.get());
  }
  BackgroundJob job;
  int writes = 0;
  for (auto mode : {Pause::Fail, Pause::Runtime}) {
    pauseMode = mode;
    CHECK_LOCK(job.Start([&](BackgroundJob&) { ++writes; return true; }, true, true));
    job.Join();
    host = Host::None;
    CHECK_LOCK(!writes && !job.Running() && job.Snapshot()["ok"] == false);
    CHECK_LOCK(!FirmwareFlashLock::IsLocked());
  }
  pauseMode = Pause::Ok;
  std::promise<void> started, proceed;
  auto go = proceed.get_future();
  auto wait = started.get_future();
  CHECK_LOCK(job.Start([&](BackgroundJob& j) {
    j.Log("first");
    started.set_value();
    go.wait();
    ++writes;
    j.Log("second");
    return true;
  }));
  const bool ready = wait.wait_for(5s) == std::future_status::ready;
  const auto first = job.Snapshot();
  const bool locked = FirmwareFlashLock::IsLocked() && !TrackingUsbLease().TryAcquire();
  const bool duplicate = job.Start([](BackgroundJob&) { return true; });
  proceed.set_value();
  job.Join();
  CHECK_LOCK(ready && first["running"] == true && first["finished"] == false && locked && !duplicate);
  const auto id = first["jobId"].get<uint64_t>();
  CHECK_LOCK(id && writes == 1 && job.Snapshot(id, 1)["logs"] == xjb::bridge::json::array({"second"}));
  CHECK_LOCK(job.Snapshot(id, 3)["logOffset"] == 0 && job.Snapshot(id, 2)["logs"].empty());
  // A fresh runtime between targets blocks the next transaction, without
  // tearing down the existing reservation mid-transfer.
  CHECK_LOCK(job.Start([&](BackgroundJob& j) {
    std::string why;
    if (!CanStartOfflineWrite(&why)) return false;
    ++writes;
    host = Host::Driver;
    if (CanStartOfflineWrite(&why) || !FirmwareFlashLock::IsLocked()) ++writes;
    j.Fail(why);
    return false;
  }, false));
  job.Join();
  host = Host::None;
  CHECK_LOCK(writes == 2 && !job.Snapshot()["error"].get<std::string>().empty());
  job.Reset();
  CHECK_LOCK(job.Start([](BackgroundJob& j) -> bool { j.Log("new"); throw std::runtime_error("USB lost"); }));
  job.Join();
  const auto other = job.Snapshot(id, 1);
  CHECK_LOCK(other["jobId"] != id && other["logOffset"] == 0 && other["logs"].size() == 1);
  CHECK_LOCK(other["finished"] == true && other["ok"] == false && !FirmwareFlashLock::IsLocked());
  std::cout << "process denials, watchdog, USB timeout, late runtime, single job, deltas and failure OK\n";
}
}  // namespace

namespace xjb::bridge {
bool PauseAllUsbForJob(int) {
  if (pauseMode == Pause::Runtime) host = Host::Driver;
  return pauseMode != Pause::Fail;
}
}  // namespace xjb::bridge

int main(int argc, char** argv) {
  try {
    const bool child = argc == 4;
    const auto token = child ? std::string(argv[2]) : std::to_string(GetCurrentProcessId()) + "-" +
                                                     std::to_string(GetTickCount64());
    Simulation sim(token);
    if (child) {
      const std::string mode(argv[1]);
      if (mode == "driver" || mode == "desktop") sim.Compete(mode == "driver", std::stoi(argv[3]));
      else if (mode == "load" || mode == "blocked") sim.CheckLoader(mode == "load", std::stoi(argv[3]));
      else if (mode == "preload") sim.HoldDriver();
      else if (mode == "parent") {
        auto permit = BackgroundJob::ReserveFlash();
        sim.Child("orphan", 1, 0, permit.get(), [](const std::string& line) {
          if (line == "ready") ExitProcess(0);  // test helper only, no C++ destructors
        });
        return 2;
      } else if (mode == "slow" || mode == "orphan") {
        InterlockedExchange(&sim.shared->alive, 1);
        std::cout << "ready" << std::endl;
        if (mode == "slow") std::this_thread::sleep_for(120ms);
        else WaitUntil([&] { return sim.shared->canExit != 0; });
        InterlockedExchange(&sim.shared->alive, 2);
      } else return 2;
      return 0;
    }
    const int n = argc == 2 ? std::stoi(argv[1]) : 250;
    CHECK_LOCK(n >= 100 && n <= 100000);
    Jobs();
    sim.DriverReplacement();
    sim.ChildLifetime();
    sim.Race(n);
    sim.CleanDrivers();
    const auto dir = sim.root / "xjbhouse";
    for (const auto* file : {"maintenance.lock", "tracking_usb.lock", "firmware_flash.lock"})
      CHECK_LOCK(fs::remove(dir / file));
    fs::remove(dir);
    fs::remove(sim.root);
    return 0;
  } catch (const std::exception& e) {
    std::cerr << e.what() << std::endl;
    return 1;
  }
}
