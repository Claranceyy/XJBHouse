#include "self_update.hpp"
#include "update_trust.hpp"

#include <lh/version.hpp>
#include <nlohmann/json.hpp>

#include <array>
#include <chrono>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <stdexcept>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#include <winhttp.h>
#else
#include <spawn.h>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>
extern char** environ;
#endif

namespace openhouse::installer {
namespace {
// The package among a release's files (its name has changed between releases).
#ifdef _WIN32
constexpr const char* kPlatform = "windows";
constexpr const char* kSuffix = ".zip";
constexpr const char* kInstaller = "xjbhouse.exe";
#else
constexpr const char* kPlatform = "linux";
constexpr const char* kSuffix = ".tar.gz";
constexpr const char* kInstaller = "openhouse-installer";
#endif
constexpr uintmax_t kBundleLimit = 256 * 1024;
constexpr uintmax_t kArchiveLimit = 1024ull * 1024 * 1024;

void CheckTag(const std::string& tag) {
  if (tag.size() < 2 || tag.size() > 80 || tag[0] != 'v' || tag[1] < '0' || tag[1] > '9' ||
      tag.find("..") != tag.npos || tag.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-_+") != tag.npos)
    throw std::runtime_error("Invalid release tag");
  // The overlay also offers Reinstall, which accepts the current release.
  if (lh::ParseVersion(tag) < lh::ParseVersion(lh::kVersion))
    throw std::runtime_error("The selected release is older than this installer");
}

std::string PackageName() { return std::string("xjbhouse-") + kPlatform + "-x64" + kSuffix; }

std::string ReleaseAsset(const nlohmann::json& release, const std::string& tag, const std::string& name) {
  const auto url = std::string(lh::kGithubReleaseDownloadPrefix) + tag + "/" + name;
  auto assets = release.find("assets");
  if (assets != release.end() && assets->is_array()) {
    for (const auto& asset : *assets) {
      if (asset.is_object() && asset.value("name", std::string()) == name &&
          asset.value("browser_download_url", std::string()) == url) return url;
    }
  }
  throw std::runtime_error("The release is missing its official " + name);
}

void VerifyArchive(const fs::path& archive, const fs::path& bundle, const std::string& tag) {
  const fs::path tools = ExeDirectory() / "apps";
  const std::string identity = "https://github.com/" + std::string(lh::kGithubRepo) + "/.github/workflows/build.yml@refs/tags/" + tag;
  if (!fs::is_regular_file(tools / update::kVerifier) || !fs::is_regular_file(tools / update::kTrustRoot))
    throw std::runtime_error("The installed update verifier is missing. Download a complete package from the official releases page.");
  if (RunProcess({Utf8(tools / update::kVerifier), "verify-blob", "--trusted-root", Utf8(tools / update::kTrustRoot),
                  "--certificate-identity", identity, "--certificate-oidc-issuer", "https://token.actions.githubusercontent.com",
                  "--bundle", Utf8(bundle), Utf8(archive)}, nullptr) != 0)
    throw std::runtime_error("The package signature, release identity or contents could not be verified.");
}

// Create a fresh directory for each verification. A second process cannot replace this
// download between the signature check and extraction. The installer runs from the result.
struct Staging {
  fs::path dir;
  bool keep = false;
  explicit Staging(const fs::path& root) {
    fs::create_directories(root);
    const auto stamp = std::chrono::steady_clock::now().time_since_epoch().count();
    for (int attempt = 0; attempt < 32; ++attempt) {
      dir = root / ("release-" + std::to_string(stamp) + "-" + std::to_string(attempt));
      if (fs::create_directory(dir)) return;
    }
    throw std::runtime_error("Couldn't reserve an update directory");
  }
  ~Staging() { if (!keep) { std::error_code ec; fs::remove_all(dir, ec); } }
};

void Download(const std::string& url, const fs::path& to, uintmax_t limit, const std::function<void(float, const std::string&)>& status) {
#ifdef _WIN32
  const std::string path = url.substr(std::string("https://github.com").size());
  HINTERNET session = WinHttpOpen(L"openhouse", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
  if (!session) throw std::runtime_error("Couldn't connect to GitHub");
  WinHttpSetTimeouts(session, 15000, 15000, 30000, 60000);
  HINTERNET connect = WinHttpConnect(session, L"github.com", INTERNET_DEFAULT_HTTPS_PORT, 0);
  const std::wstring wpath(path.begin(), path.end());
  // Redirects (to GitHub's file host) are followed by WinHTTP.
  HINTERNET request = connect ? WinHttpOpenRequest(connect, L"GET", wpath.c_str(), nullptr, WINHTTP_NO_REFERER,
                                                   WINHTTP_DEFAULT_ACCEPT_TYPES, WINHTTP_FLAG_SECURE) : nullptr;
  bool ok = false;
  if (request && WinHttpSendRequest(request, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0) &&
      WinHttpReceiveResponse(request, nullptr)) {
    DWORD code = 0, size = sizeof code;
    WinHttpQueryHeaders(request, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &code, &size, WINHTTP_NO_HEADER_INDEX);
    DWORD total = 0;
    size = sizeof total;
    WinHttpQueryHeaders(request, WINHTTP_QUERY_CONTENT_LENGTH | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &total, &size, WINHTTP_NO_HEADER_INDEX);
    std::ofstream out(to, std::ios::binary);
    if (code == 200 && out && total <= limit) {
      std::array<char, 65536> chunk;
      uintmax_t got = 0;
      DWORD read = 0;
      while (WinHttpReadData(request, chunk.data(), static_cast<DWORD>(chunk.size()), &read)) {
        if (!read) { ok = got > 0 && (!total || got == total); break; }
        got += read;
        if (got > limit || !out.write(chunk.data(), read)) break;
        if (total) status(float(got) / float(total), "Downloading");
      }
      out.close();
      ok = ok && out.good();
    }
  }
  if (request) WinHttpCloseHandle(request);
  if (connect) WinHttpCloseHandle(connect);
  WinHttpCloseHandle(session);
  if (!ok) throw std::runtime_error("The download failed. Check your connection and try again");
#else
  (void)status;
  if (!HaveProgram("curl")) throw std::runtime_error("curl is needed to download the update");
  if (RunProcess({"curl", "-fsSL", "--proto", "=https", "--proto-redir", "=https", "--max-time", "600", "--max-filesize", std::to_string(limit), "-o", to.string(), url}, nullptr) != 0)
    throw std::runtime_error("The download failed. Check your connection and try again");
#endif
  const auto size = fs::file_size(to);
  if (size == 0 || size > limit) throw std::runtime_error("The release download has an invalid size");
}
}  // namespace

fs::path DownloadLatestPackage(const std::function<void(float, const std::string&)>& status, std::string* tag) {
  Staging stage(DataDirectory() / "update");
  const fs::path archive = stage.dir / PackageName();
  const fs::path bundle = stage.dir / "signature.sigstore.json";
  const fs::path unpacked = stage.dir / "package";
  if (const char* local = std::getenv("OPENHOUSE_UPDATE_PACKAGE"); local && *local) {
    const char* expected = std::getenv("OPENHOUSE_UPDATE_TAG");
    *tag = expected ? expected : "";
    CheckTag(*tag);
    const fs::path from = Path(local), signature = fs::path(from) += ".sigstore.json";
    if (!fs::is_regular_file(signature) || fs::file_size(signature) > kBundleLimit ||
        !fs::is_regular_file(from) || fs::file_size(from) > kArchiveLimit)
      throw std::runtime_error("A signed local release archive and its .sigstore.json file are required");
    fs::copy_file(signature, bundle);
    fs::copy_file(from, archive);
  } else {
    status(0, "Finding the latest release");
    const auto release = nlohmann::json::parse(lh::GithubGet(lh::kGithubReleasesLatestApi), nullptr, false);
    if (!release.is_object()) throw std::runtime_error("Couldn't find the latest release on GitHub");
    *tag = release.value("tag_name", std::string());
    CheckTag(*tag);
    const auto archiveUrl = ReleaseAsset(release, *tag, PackageName());
    const auto bundleUrl = ReleaseAsset(release, *tag, PackageName() + ".sigstore.json");
    status(0, "Downloading " + *tag);
    Download(bundleUrl, bundle, kBundleLimit, status);
    Download(archiveUrl, archive, kArchiveLimit, status);
  }
  status(1, "Verifying the release signature");
  VerifyArchive(archive, bundle, *tag);
  fs::create_directory(unpacked);
  status(1, "Unpacking");
#ifdef _WIN32
  // Windows 10 and newer come with tar, which reads zips.
  const std::string tar = Utf8(Path(std::getenv("SystemRoot") ? std::getenv("SystemRoot") : "C:\\Windows") / "System32" / "tar.exe");
  const int rc = RunProcess({tar, "-xf", Utf8(archive), "-C", Utf8(unpacked)}, nullptr);
#else
  const int rc = RunProcess({"tar", "-xzf", archive.string(), "-C", unpacked.string()}, nullptr);
#endif
#ifdef _WIN32
  if (rc != 0) throw std::runtime_error("Couldn't unpack the update (Windows 10 1803 or newer is needed). Download it from the releases page");
#else
  if (rc != 0) throw std::runtime_error("Couldn't unpack the update");
#endif
  const fs::path installer = unpacked / (std::string("xjbhouse-") + kPlatform + "-x64") / kInstaller;
  if (!fs::is_regular_file(installer)) throw std::runtime_error("The verified package has no installer in its release directory");
  fs::remove(archive);
  fs::remove(bundle);
  if (!std::ofstream(stage.dir / ".xjbhouse-update").put('1')) throw std::runtime_error("Couldn't mark the verified update directory");
  stage.keep = true;
  return installer;
}

// A native installer can run from a portable package as well. Reclaim only a temporary
// package created by DownloadLatestPackage, after its UI and repair copy are finished.
void DiscardDownloadedPackage(const fs::path& package) {
  std::error_code ec;
  const auto resolved = fs::canonical(package, ec);
  if (ec || resolved.filename() != std::string("xjbhouse-") + kPlatform + "-x64" ||
      resolved.parent_path().filename() != "package") return;
  const fs::path stage = resolved.parent_path().parent_path();
  const auto root = fs::canonical(DataDirectory() / "update", ec);
  if (ec || stage.parent_path() != root || Utf8(stage.filename()).rfind("release-", 0) != 0 ||
      !fs::is_regular_file(stage / ".xjbhouse-update", ec)) return;
  fs::remove_all(stage, ec);
}

bool StartDetached(const fs::path& exe, const std::string& argument) {
#ifdef _WIN32
  std::wstring command = L"\"" + exe.wstring() + L"\" " + Path(argument).wstring();
  STARTUPINFOW si{sizeof si};
  PROCESS_INFORMATION pi{};
  BOOL ok = CreateProcessW(nullptr, command.data(), nullptr, nullptr, FALSE, CREATE_BREAKAWAY_FROM_JOB, nullptr,
                           exe.parent_path().c_str(), &si, &pi);
  if (!ok) ok = CreateProcessW(nullptr, command.data(), nullptr, nullptr, FALSE, 0, nullptr, exe.parent_path().c_str(), &si, &pi);
  if (!ok) { DiscardDownloadedPackage(exe.parent_path()); return false; }
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  return true;
#else
  const std::string path = exe.string();
  char* argv[] = {const_cast<char*>(path.c_str()), const_cast<char*>(argument.c_str()), nullptr};
  posix_spawnattr_t attr;
  posix_spawnattr_init(&attr);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSID);
  pid_t pid = 0;
  const int rc = posix_spawn(&pid, path.c_str(), nullptr, &attr, argv, environ);
  posix_spawnattr_destroy(&attr);
  if (rc != 0) DiscardDownloadedPackage(exe.parent_path());
  return rc == 0;
#endif
}

}  // namespace openhouse::installer
