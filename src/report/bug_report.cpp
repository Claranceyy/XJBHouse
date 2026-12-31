#include "lh/bug_report.hpp"

#include <zlib.h>

#include <algorithm>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <ctime>
#include <filesystem>
#include <fstream>
#include <limits>
#include <sstream>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#include "lh/version.hpp"
#include "common/headset_profiles.hpp"
#include "platform/platform.hpp"

#ifdef _WIN32
#include <knownfolders.h>
#include <shlobj.h>
#else
#include <sys/utsname.h>
#endif

namespace lh {
namespace {
namespace fs = std::filesystem;

std::tm LocalTime(std::time_t time) {
  std::tm local{};
#ifdef _WIN32
  localtime_s(&local, &time);
#else
  localtime_r(&time, &local);
#endif
  return local;
}

// A plain zip (deflate, data descriptors, no zip64: 4 GB per file and in total).
class ZipWriter {
 public:
  ~ZipWriter() {
    if (out_) std::fclose(out_);
    if (out_ || failed_) {
      std::error_code ec;
      fs::remove(path_, ec);
    }
  }
  // Exclusive creation protects previous reports even across processes and PID reuse.
  bool Open(const fs::path& path) {
    path_ = path;
#ifdef _WIN32
    out_ = _wfopen(path.c_str(), L"wbx");
#else
    out_ = std::fopen(path.c_str(), "wbx");
#endif
    return out_ != nullptr;
  }
  bool AddText(const std::string& name, const std::string& text) {
    std::istringstream in(text);
    return Add(name, in);
  }
  // An already compressed file (a gzip one: recordings are written that way) is stored as it is: compressing
  // it again only took a long while (100+ MB after a recording stopped) for nothing.
  bool AddFile(const std::string& name, const fs::path& source) {
    std::ifstream in(source, std::ios::binary);
    if (!in) return false;
    char magic[2] = {};
    in.read(magic, 2);
    const bool gzip = in.gcount() == 2 && uint8_t(magic[0]) == 0x1f && uint8_t(magic[1]) == 0x8b;
    in.clear();
    in.seekg(0);
    return Add(name, in, gzip);
  }
  bool Close() {
    const uint64_t start = Offset();
    for (const auto& e : entries_) {
      U32(0x02014b50); U16(20); U16(20); U16(0x0808); U16(e.method); U16(time_); U16(date_);
      U32(e.crc); U32(uint32_t(e.compressed)); U32(uint32_t(e.size));
      U16(uint16_t(e.name.size())); U16(0); U16(0); U16(0); U16(0); U32(0); U32(uint32_t(e.offset));
      Write(e.name.data(), std::streamsize(e.name.size()));
    }
    const uint64_t size = Offset() - start;
    if (start > kMax || size > kMax) return false;
    U32(0x06054b50); U16(0); U16(0); U16(uint16_t(entries_.size())); U16(uint16_t(entries_.size()));
    U32(uint32_t(size)); U32(uint32_t(start)); U16(0);
    if (std::fclose(std::exchange(out_, nullptr)) != 0) failed_ = true;
    return !failed_;
  }

 private:
  static constexpr uint64_t kMax = std::numeric_limits<uint32_t>::max();
  struct Entry { std::string name; uint32_t crc = 0; uint64_t size = 0, compressed = 0, offset = 0; uint16_t method = 8; };

  uint64_t Offset() const { return bytes_; }
  void Write(const char* data, size_t size) {
    if (failed_) return;
    const size_t written = std::fwrite(data, 1, size, out_);
    bytes_ += written;
    failed_ = written != size;
  }
  void U16(uint16_t v) { const char b[2] = {char(v), char(v >> 8)}; Write(b, 2); }
  void U32(uint32_t v) { U16(uint16_t(v)); U16(uint16_t(v >> 16)); }

  bool Add(const std::string& name, std::istream& in, bool store = false) {
    if (!time_) Stamp();
    Entry e{name, 0, 0, 0, Offset(), uint16_t(store ? 0 : 8)};
    // Flag 0x0808: sizes and CRC follow the data (data descriptor), names are UTF-8.
    U32(0x04034b50); U16(20); U16(0x0808); U16(e.method); U16(time_); U16(date_);
    U32(0); U32(0); U32(0); U16(uint16_t(name.size())); U16(0);
    Write(name.data(), std::streamsize(name.size()));
    std::vector<char> input(1 << 16), output(1 << 16);
    uLong crc = crc32(0, nullptr, 0);
    if (store) {
      for (;;) {
        in.read(input.data(), std::streamsize(input.size()));
        const auto got = size_t(in.gcount());
        if (got == 0) break;
        crc = crc32(crc, reinterpret_cast<const Bytef*>(input.data()), uInt(got));
        Write(input.data(), std::streamsize(got));
        e.size += got;
      }
      e.compressed = e.size;
    } else {
    z_stream z{};
    if (deflateInit2(&z, 6, Z_DEFLATED, -15, 8, Z_DEFAULT_STRATEGY) != Z_OK) return false;
    int flush = Z_NO_FLUSH;
    do {
      in.read(input.data(), std::streamsize(input.size()));
      const auto got = size_t(in.gcount());
      crc = crc32(crc, reinterpret_cast<const Bytef*>(input.data()), uInt(got));
      e.size += got;
      flush = in.eof() || got == 0 ? Z_FINISH : Z_NO_FLUSH;
      z.next_in = reinterpret_cast<Bytef*>(input.data());
      z.avail_in = uInt(got);
      do {
        z.next_out = reinterpret_cast<Bytef*>(output.data());
        z.avail_out = uInt(output.size());
        deflate(&z, flush);
        const size_t made = output.size() - z.avail_out;
        Write(output.data(), std::streamsize(made));
        e.compressed += made;
      } while (z.avail_out == 0);
    } while (flush != Z_FINISH);
    deflateEnd(&z);
    }
    e.crc = uint32_t(crc);
    if (e.size > kMax || e.compressed > kMax || e.offset > kMax) return false;
    U32(0x08074b50); U32(e.crc); U32(uint32_t(e.compressed)); U32(uint32_t(e.size));
    entries_.push_back(std::move(e));
    return !failed_;
  }
  void Stamp() {
    const std::time_t t = std::time(nullptr);
    const std::tm local = LocalTime(t);
    time_ = uint16_t(local.tm_hour << 11 | local.tm_min << 5 | local.tm_sec / 2);
    date_ = uint16_t((local.tm_year - 80) << 9 | (local.tm_mon + 1) << 5 | local.tm_mday);
  }

  fs::path path_;
  std::FILE* out_ = nullptr;
  uint64_t bytes_ = 0;
  bool failed_ = false;
  std::vector<Entry> entries_;
  uint16_t time_ = 0, date_ = 0;
};

std::string SystemLine() {
#ifdef _WIN32
  OSVERSIONINFOW v{};
  v.dwOSVersionInfoSize = sizeof v;
  // RtlGetVersion: GetVersionEx lies about Windows 10/11 without a manifest.
  using Fn = LONG(WINAPI*)(OSVERSIONINFOW*);
  if (const auto fn = reinterpret_cast<Fn>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "RtlGetVersion")); fn && fn(&v) == 0)
    return "Windows " + std::to_string(v.dwMajorVersion) + "." + std::to_string(v.dwMinorVersion) + " build " +
           std::to_string(v.dwBuildNumber);
  return "Windows";
#else
  std::string name = "Linux";
  std::ifstream release("/etc/os-release");
  for (std::string line; std::getline(release, line);)
    if (line.rfind("PRETTY_NAME=", 0) == 0) {
      name = line.substr(12);
      name.erase(std::remove(name.begin(), name.end(), '"'), name.end());
    }
  utsname u{};
  if (uname(&u) == 0) name += std::string(", kernel ") + u.release;
  return name;
#endif
}

std::string Timestamp(const char* format) {
  const std::time_t t = std::time(nullptr);
  char text[64];
  const std::tm local = LocalTime(t);
  std::strftime(text, sizeof text, format, &local);
  return text;
}

// For names in the zip (flagged UTF-8) and messages. path::string() converts to the
// Windows code page and throws for what it can't hold (nothing here may throw).
std::string Utf8(const fs::path& p) {
  const auto s = p.u8string();
  return std::string(s.begin(), s.end());
}

// The newest *.lhraw in dir (the settings page's recordings), if any.
fs::path NewestRecording(const fs::path& dir) {
  std::error_code ec;
  fs::path best;
  fs::file_time_type bestTime{};
  for (const auto& e : fs::directory_iterator(dir, ec))
    if (e.path().extension() == ".lhraw" && (best.empty() || e.last_write_time(ec) > bestTime)) {
      best = e.path();
      bestTime = e.last_write_time(ec);
    }
  return best;
}

}  // namespace

std::string BugReportDirectory() {
  return platform::DataDirectory() + "/logs/reports";
}

namespace {
std::string SaveBugReportOnce(const BugReportOptions& options, std::string* error) {
  auto fail = [&](const std::string& why) {
    if (error) *error = why;
    return std::string();
  };
  const fs::path dir = platform::FsPath(BugReportDirectory());
  std::error_code ec;
  fs::create_directories(dir, ec);
  if (ec) return fail("cannot create " + Utf8(dir) + ": " + ec.message());
  // (name in the zip, source); a missing one is listed as such in info.txt.
  std::vector<std::pair<std::string, fs::path>> files;
  const fs::path config = platform::FsPath(platform::ConfigDirectory());
  fs::path roomDir = config;
  std::string settings;
  {
    // A report only needs the last selected headset, not the other profiles'
    // serial numbers, calibrations or layouts. Keep the replay config portable.
    std::ifstream in(config / "settings.json", std::ios::binary);
    auto saved = nlohmann::json::parse(in, nullptr, false);
    if (saved.is_object()) {
      if (saved.contains("headsetProfiles")) {
        const auto id = headsets::LastId(saved);
        if (!id.empty()) {
          roomDir = config / "headsets" / id;
          const auto calibration = headsets::Calibration(saved, id);
          if (calibration.is_object()) saved["spaceCalibration"] = calibration;
          else saved.erase("spaceCalibration");
        }
        saved.erase("headsetProfiles");
      }
      saved.erase("headsetCalibrations");
      settings = saved.dump(2);
    }
  }
  for (const char* name : {"roommap.json", "hostframe.json"})
    files.push_back({std::string("config/") + name, roomDir / name});
  for (const char* name : {"overlay.json", "dongle.json", "ui.json", "viewer.json"})
    files.push_back({std::string("config/") + name, config / name});
  // SteamVR's own: its base stations (calibration, 2.0 channels) and universes, without which a replay had to
  // be pieced together by hand, and the play areas set up.
  files.push_back({"steamvr/lighthousedb.json", platform::FsPath(platform::SteamConfigDirectory()) / "lighthousedb.json"});
  files.push_back({"steamvr/chaperone_info.vrchap", platform::FsPath(platform::SteamRoot()) / "config" / "chaperone_info.vrchap"});
  for (const auto& e : fs::directory_iterator(config / "preinit", ec))
    if (e.path().extension() == ".json") files.push_back({"config/preinit/" + Utf8(e.path().filename()), e.path()});
  const fs::path recording = !options.recording.empty() ? platform::FsPath(options.recording)
                                                         : NewestRecording(platform::FsPath(platform::DataDirectory()) / "recordings");
  if (!recording.empty()) {
    files.push_back({"recording/" + Utf8(recording.filename()), recording});
    // What SteamVR was given meanwhile (the driver writes it next to a Record session recording).
    fs::path poses = recording;
    poses.replace_extension(".driver.jsonl.gz");
    if (fs::exists(poses, ec)) files.push_back({"recording/" + Utf8(poses.filename()), poses});
  }
  const fs::path logs = platform::FsPath(platform::SteamRoot()) / "logs";
  // Collect all relevant SteamVR components, not just vrserver. Do not include
  // unrelated Steam account/content logs, previous ZIPs or raw memory dumps.
  for (fs::directory_iterator it(logs, fs::directory_options::skip_permission_denied, ec), end;
       !ec && it != end; it.increment(ec)) {
    const auto name = Utf8(it->path().filename());
    const bool vr = name.starts_with("vr") || name.starts_with("driver_") ||
                    name.starts_with("lighthouse") || name.starts_with("openvr") || name.starts_with("steamvr") ||
                    name.starts_with("watchman") || name == "basestation_wireless.txt" || name == "controller.txt";
    if (it->is_regular_file(ec) && !it->is_symlink(ec) &&
        ((vr && (name.ends_with(".txt") || name.ends_with(".log"))) ||
         name == "vrhw_steamvr.vdf" || name == "vrhw_usb.vdf" ||
         (name.starts_with("index.") && name.ends_with(".vrstats")) ||
         (name.starts_with("vrlink_aftm_") && name.ends_with(".csv"))))
      files.push_back({"steamvr/logs/" + name, it->path()});
    ec.clear();
  }
  ec.clear();
  const fs::path ourLogs = platform::FsPath(platform::DataDirectory()) / "logs";
  for (fs::recursive_directory_iterator it(ourLogs, fs::directory_options::skip_permission_denied, ec), end;
       !ec && it != end; it.increment(ec)) {
    const auto name = Utf8(it->path().filename());
    if (it->is_directory(ec) && (name == "reports" || it->is_symlink(ec))) {
      it.disable_recursion_pending();
    } else if (it->is_regular_file(ec) && !it->is_symlink(ec) &&
               (name.ends_with(".txt") || name.ends_with(".log") || name.ends_with(".jsonl") ||
                name.ends_with(".json") || name.ends_with(".log.gz") || name.ends_with(".jsonl.gz") || name.ends_with(".txt.gz"))) {
      const auto relative = it->path().lexically_relative(ourLogs).generic_u8string();
      files.push_back({"logs/" + std::string(relative.begin(), relative.end()), it->path()});
    }
    ec.clear();
  }
  ec.clear();

  std::ostringstream info;
  info << "openhouse " << kVersion << "\n"
       << "saved " << Timestamp("%Y-%m-%d %H:%M:%S") << "\n"
       << "system: " << SystemLine() << "\n";
  if (settings.empty()) info << "missing or unreadable: settings.json\n";
  if (recording.empty()) info << "recording: none (turn on Record session in SteamVR's openhouse settings)\n";
  else info << "recording: " << Utf8(recording.filename()) << "\n";
  std::vector<std::pair<std::string, fs::path>> present;
  for (const auto& f : files) {
    // Present if it opens: one that is there but unreadable lost the whole report.
    if (fs::is_regular_file(f.second, ec) && std::ifstream(f.second, std::ios::binary)) present.push_back(f);
    else info << "missing: " << Utf8(f.second) << "\n";
  }
  if (!options.summary.empty()) info << "\n" << options.summary << (options.summary.back() == '\n' ? "" : "\n");

  // SteamVR's settings, the parts about tracking only (the rest names apps, accounts' preferences and so on).
  std::string vrsettings;
  {
    std::ifstream in(platform::FsPath(platform::SteamRoot()) / "config" / "steamvr.vrsettings", std::ios::binary);
    const auto all = nlohmann::json::parse(in, nullptr, false);
    if (all.is_object()) {
      nlohmann::json kept = nlohmann::json::object();
      for (const auto& [key, value] : all.items())
        if (key == "steamvr" || key == "lighthouse" || key == "trackers" || key.rfind("driver_", 0) == 0) kept[key] = value;
      vrsettings = kept.dump(2);
    }
  }
  if (vrsettings.empty()) info << "missing: steamvr.vrsettings\n";

  ZipWriter writer;
  const std::string stem = "openhouse-report-" + Timestamp("%Y%m%d-%H%M%S") + "-" +
                           std::to_string(platform::ProcessId());
  fs::path zip;
  for (unsigned int index = 0;; ++index) {
    zip = dir / (stem + (index ? "-" + std::to_string(index) : "") + ".zip");
    if (writer.Open(zip)) break;
    if (errno != EEXIST) return fail("cannot create " + Utf8(zip));
  }
  bool ok = writer.AddText("info.txt", info.str());
  if (!settings.empty()) ok = ok && writer.AddText("config/settings.json", settings);
  if (!vrsettings.empty()) ok = ok && writer.AddText("steamvr/steamvr.vrsettings", vrsettings);
  if (!options.log.empty()) ok = ok && writer.AddText("openhouse-log.txt", options.log);
  for (const auto& [name, source] : present) ok = ok && writer.AddFile(name, source);
  ok = writer.Close() && ok;
  if (!ok) {
    fs::remove(zip, ec);
    return fail("writing " + Utf8(zip) + " failed (out of space, or a file over 4 GB)");
  }
  return Utf8(zip);
}
}  // namespace

// Nothing may throw out of here: both callers run it on their own thread.
std::string SaveBugReport(const BugReportOptions& options, std::string* error) {
  try {
    return SaveBugReportOnce(options, error);
  } catch (const std::exception& e) {
    if (error) *error = e.what();
  } catch (...) {
    if (error) *error = "unexpected error";
  }
  return {};
}

}  // namespace lh
