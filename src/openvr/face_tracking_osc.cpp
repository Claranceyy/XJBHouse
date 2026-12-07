#include "openvr/face_tracking_osc.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <exception>
#include <filesystem>
#include <fstream>
#include <sstream>

#include "platform/platform.hpp"

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

namespace lh::face {

namespace {

#ifdef _WIN32
using NativeSocket = SOCKET;
constexpr NativeSocket kInvalidSock = INVALID_SOCKET;
void CloseNativeSock(NativeSocket s) {
  if (s != INVALID_SOCKET) ::closesocket(s);
}
void SetNonBlocking(NativeSocket s) {
  u_long nb = 1;
  ::ioctlsocket(s, FIONBIO, &nb);
}
#else
using NativeSocket = int;
constexpr NativeSocket kInvalidSock = -1;
void CloseNativeSock(NativeSocket s) {
  if (s >= 0) ::close(s);
}
void SetNonBlocking(NativeSocket s) {
  int flags = ::fcntl(s, F_GETFL, 0);
  if (flags >= 0) ::fcntl(s, F_SETFL, flags | O_NONBLOCK);
}
#endif

uint32_t FloatToBits(float f) {
  uint32_t bits = 0;
  std::memcpy(&bits, &f, sizeof(bits));
  return bits;
}

float BitsToFloat(uint32_t bits) {
  float f = 0.0f;
  std::memcpy(&f, &bits, sizeof(f));
  return f;
}

uint32_t ReadBE32(const uint8_t* p) {
  return (static_cast<uint32_t>(p[0]) << 24) |
         (static_cast<uint32_t>(p[1]) << 16) |
         (static_cast<uint32_t>(p[2]) << 8) |
         static_cast<uint32_t>(p[3]);
}

size_t Align4(size_t n) {
  return (n + 3u) & ~size_t(3u);
}

// Extract stripped UE name & priority from a VRChat parameter path.
// Supports canonical "FT/v2/<Name>", "v2/<Name>", "FT/<Name>", direct "<Name>",
// as well as Modular Avatar / VRCFury / OSCmooth nested prefixes (e.g. "/avatar/parameters/OSCm/Proxy/FT/v2/<Name>").
bool MatchParameterPrefix(std::string_view fullAddr, std::string_view& outStem, int& outPrio) {
  constexpr std::string_view kRoot = "/avatar/parameters/";
  if (fullAddr.size() <= kRoot.size() || fullAddr.substr(0, kRoot.size()) != kRoot) {
    return false;
  }
  std::string_view rest = fullAddr.substr(kRoot.size());
  if (rest.rfind("FT/v2/", 0) == 0) {
    outStem = rest.substr(6);
    outPrio = 5;
    return !outStem.empty();
  }
  if (rest.rfind("v2/", 0) == 0) {
    outStem = rest.substr(3);
    outPrio = 4;
    return !outStem.empty();
  }
  if (rest.rfind("FT/", 0) == 0) {
    outStem = rest.substr(3);
    outPrio = 3;
    return !outStem.empty();
  }
  // Nested sub-paths (Modular Avatar / OSCmooth / VRCFury)
  if (const size_t pos = rest.find("/FT/v2/"); pos != std::string_view::npos) {
    outStem = rest.substr(pos + 7);
    outPrio = 4;
    return !outStem.empty();
  }
  if (const size_t pos = rest.find("/v2/"); pos != std::string_view::npos) {
    outStem = rest.substr(pos + 4);
    outPrio = 3;
    return !outStem.empty();
  }
  if (const size_t pos = rest.find("/FT/"); pos != std::string_view::npos) {
    outStem = rest.substr(pos + 4);
    outPrio = 2;
    return !outStem.empty();
  }
  if (const size_t slash = rest.rfind('/'); slash != std::string_view::npos) {
    outStem = rest.substr(slash + 1);
    outPrio = 1;
    return !outStem.empty();
  }
  outStem = rest;
  outPrio = 2;
  return !outStem.empty();
}

bool TryParseBinarySuffix(
    std::string_view stem,
    std::string& baseName,
    int& weightOut,
    bool& isNegOut) {
  isNegOut = false;
  weightOut = 0;
  constexpr std::string_view kNeg = "Negative";
  if (stem.size() > kNeg.size() && stem.substr(stem.size() - kNeg.size()) == kNeg) {
    baseName = std::string(stem.substr(0, stem.size() - kNeg.size()));
    isNegOut = true;
    return true;
  }
  // Standard VRCFT v2 binary bit suffixes: 1, 2, 4, 8, 16
  constexpr std::pair<std::string_view, int> kBits[] = {
    {"16", 16}, {"8", 8}, {"4", 4}, {"2", 2}, {"1", 1},
  };
  for (const auto& [sfx, w] : kBits) {
    if (stem.size() > sfx.size() && stem.substr(stem.size() - sfx.size()) == sfx) {
      // Avoid matching a name that legitimately ends in a digit before the suffix
      const char prev = stem[stem.size() - sfx.size() - 1];
      if (prev >= '0' && prev <= '9') continue;
      baseName = std::string(stem.substr(0, stem.size() - sfx.size()));
      weightOut = w;
      return true;
    }
  }
  return false;
}

std::string DefaultVrchatOscRoot() {
#ifdef _WIN32
  // VRChat stores OSC avatar JSONs in %USERPROFILE%\AppData\LocalLow\VRChat\VRChat\OSC
  if (const auto userProfile = lh::platform::Env("USERPROFILE"); !userProfile.empty()) {
    return userProfile + "/AppData/LocalLow/VRChat/VRChat/OSC";
  }
  if (const auto localApp = lh::platform::Env("LOCALAPPDATA"); !localApp.empty()) {
    std::filesystem::path p = lh::platform::FsPath(localApp).parent_path() / "LocalLow" / "VRChat" / "VRChat" / "OSC";
    return lh::platform::PathUtf8(p);
  }
#else
  if (const auto home = lh::platform::Env("HOME"); !home.empty()) {
    // Proton default VRChat prefix path on Linux
    return home +
           "/.local/share/Steam/steamapps/compatdata/438100/pfx/drive_c/users/steamuser/AppData/LocalLow/VRChat/VRChat/OSC";
  }
#endif
  return {};
}

// Build minimal mDNS response packet advertising a service instance (PTR + SRV + TXT + A).
void AppendDnsName(std::vector<uint8_t>& out, std::string_view dotted) {
  size_t start = 0;
  while (start < dotted.size()) {
    size_t dot = dotted.find('.', start);
    if (dot == std::string_view::npos) dot = dotted.size();
    const size_t len = dot - start;
    if (len > 0 && len <= 63) {
      out.push_back(static_cast<uint8_t>(len));
      for (size_t i = 0; i < len; ++i) out.push_back(static_cast<uint8_t>(dotted[start + i]));
    }
    start = dot + 1;
  }
  out.push_back(0);
}

void AppendBE16(std::vector<uint8_t>& out, uint16_t v) {
  out.push_back(static_cast<uint8_t>((v >> 8) & 0xFF));
  out.push_back(static_cast<uint8_t>(v & 0xFF));
}

void AppendBE32Vec(std::vector<uint8_t>& out, uint32_t v) {
  out.push_back(static_cast<uint8_t>((v >> 24) & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 16) & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 8) & 0xFF));
  out.push_back(static_cast<uint8_t>(v & 0xFF));
}

std::vector<uint8_t> BuildMdnsServicePacket(
    std::string_view serviceType,
    std::string_view instanceName,
    std::string_view hostName,
    uint16_t port) {
  std::vector<uint8_t> pkt;
  pkt.reserve(256);
  // DNS header: ID=0, Flags=0x8400 (response, authoritative), QD=0, AN=4, NS=0, AR=0
  AppendBE16(pkt, 0);
  AppendBE16(pkt, 0x8400);
  AppendBE16(pkt, 0);
  AppendBE16(pkt, 4);
  AppendBE16(pkt, 0);
  AppendBE16(pkt, 0);

  const std::string fullInstance = std::string(instanceName) + "." + std::string(serviceType);

  // 1) PTR record: serviceType -> fullInstance
  AppendDnsName(pkt, serviceType);
  AppendBE16(pkt, 12);     // PTR
  AppendBE16(pkt, 0x0001); // IN
  AppendBE32Vec(pkt, 120);
  std::vector<uint8_t> rdata;
  AppendDnsName(rdata, fullInstance);
  AppendBE16(pkt, static_cast<uint16_t>(rdata.size()));
  pkt.insert(pkt.end(), rdata.begin(), rdata.end());

  // 2) SRV record: fullInstance -> priority 0, weight 0, port, hostName
  AppendDnsName(pkt, fullInstance);
  AppendBE16(pkt, 33);     // SRV
  AppendBE16(pkt, 0x8001); // IN + cache-flush
  AppendBE32Vec(pkt, 120);
  rdata.clear();
  AppendBE16(rdata, 0);
  AppendBE16(rdata, 0);
  AppendBE16(rdata, port);
  AppendDnsName(rdata, hostName);
  AppendBE16(pkt, static_cast<uint16_t>(rdata.size()));
  pkt.insert(pkt.end(), rdata.begin(), rdata.end());

  // 3) TXT record: empty (1 zero byte)
  AppendDnsName(pkt, fullInstance);
  AppendBE16(pkt, 16);     // TXT
  AppendBE16(pkt, 0x8001);
  AppendBE32Vec(pkt, 120);
  AppendBE16(pkt, 1);
  pkt.push_back(0);

  // 4) A record: hostName -> 127.0.0.1
  AppendDnsName(pkt, hostName);
  AppendBE16(pkt, 1);      // A
  AppendBE16(pkt, 0x8001);
  AppendBE32Vec(pkt, 120);
  AppendBE16(pkt, 4);
  pkt.push_back(127);
  pkt.push_back(0);
  pkt.push_back(0);
  pkt.push_back(1);

  return pkt;
}

}  // namespace

// ==================== OscBundleWriter ====================

OscBundleWriter::OscBundleWriter() {
  Reset();
}

void OscBundleWriter::Reset() {
  pos_ = 0;
  count_ = 0;
  // "#bundle\0" (8 bytes) + OSC immediate timetag (0, 1) (8 bytes)
  static constexpr uint8_t kHeader[16] = {
    '#', 'b', 'u', 'n', 'd', 'l', 'e', 0,
    0, 0, 0, 0, 0, 0, 0, 1,
  };
  std::memcpy(buf_.data(), kHeader, sizeof(kHeader));
  pos_ = sizeof(kHeader);
}

bool OscBundleWriter::AppendPaddedString(std::string_view s) {
  const size_t total = Align4(s.size() + 1);
  if (pos_ + total > kCapacity) return false;
  if (!s.empty()) std::memcpy(buf_.data() + pos_, s.data(), s.size());
  std::memset(buf_.data() + pos_ + s.size(), 0, total - s.size());
  pos_ += total;
  return true;
}

bool OscBundleWriter::AppendBE32(uint32_t v) {
  if (pos_ + 4 > kCapacity) return false;
  buf_[pos_ + 0] = static_cast<uint8_t>((v >> 24) & 0xFF);
  buf_[pos_ + 1] = static_cast<uint8_t>((v >> 16) & 0xFF);
  buf_[pos_ + 2] = static_cast<uint8_t>((v >> 8) & 0xFF);
  buf_[pos_ + 3] = static_cast<uint8_t>(v & 0xFF);
  pos_ += 4;
  return true;
}

bool OscBundleWriter::ReserveMessage(size_t payloadBytes, size_t* sizeFieldOffset) {
  if (pos_ + 4 + payloadBytes > kCapacity) return false;
  *sizeFieldOffset = pos_;
  pos_ += 4;
  return true;
}

void OscBundleWriter::CommitMessage(size_t sizeFieldOffset) {
  const uint32_t msgLen = static_cast<uint32_t>(pos_ - (sizeFieldOffset + 4));
  buf_[sizeFieldOffset + 0] = static_cast<uint8_t>((msgLen >> 24) & 0xFF);
  buf_[sizeFieldOffset + 1] = static_cast<uint8_t>((msgLen >> 16) & 0xFF);
  buf_[sizeFieldOffset + 2] = static_cast<uint8_t>((msgLen >> 8) & 0xFF);
  buf_[sizeFieldOffset + 3] = static_cast<uint8_t>(msgLen & 0xFF);
  ++count_;
}

bool OscBundleWriter::WriteFloat(std::string_view address, float value) {
  if (address.empty() || address[0] != '/') return false;
  const size_t need = Align4(address.size() + 1) + 4 + 4;
  size_t off = 0;
  if (!ReserveMessage(need, &off)) return false;
  if (!AppendPaddedString(address) ||
      !AppendPaddedString(",f") ||
      !AppendBE32(FloatToBits(value))) {
    pos_ = off;
    return false;
  }
  CommitMessage(off);
  return true;
}

bool OscBundleWriter::WriteBool(std::string_view address, bool value) {
  if (address.empty() || address[0] != '/') return false;
  const size_t need = Align4(address.size() + 1) + 4;
  size_t off = 0;
  if (!ReserveMessage(need, &off)) return false;
  if (!AppendPaddedString(address) || !AppendPaddedString(value ? ",T" : ",F")) {
    pos_ = off;
    return false;
  }
  CommitMessage(off);
  return true;
}

bool OscBundleWriter::WriteFloatArray(std::string_view address, const float* values, size_t count) {
  if (address.empty() || address[0] != '/' || count == 0 || count > 16) return false;
  std::string tags;
  tags.reserve(count + 1);
  tags.push_back(',');
  tags.append(count, 'f');
  const size_t need = Align4(address.size() + 1) + Align4(tags.size() + 1) + count * 4;
  size_t off = 0;
  if (!ReserveMessage(need, &off)) return false;
  if (!AppendPaddedString(address) || !AppendPaddedString(tags)) {
    pos_ = off;
    return false;
  }
  for (size_t i = 0; i < count; ++i) {
    if (!AppendBE32(FloatToBits(values[i]))) {
      pos_ = off;
      return false;
    }
  }
  CommitMessage(off);
  return true;
}

// ==================== ParseOscPacket ====================

bool ParseOscPacket(const uint8_t* data, size_t len, const OscMessageCallback& cb, int depth) {
  if (!data || len < 4 || depth > 4) return false;

  // Check for OSC #bundle
  if (len >= 16 && std::memcmp(data, "#bundle\0", 8) == 0) {
    size_t pos = 16;  // skip "#bundle\0" + 8-byte timetag
    bool any = false;
    while (pos + 4 <= len) {
      const uint32_t elemLen = ReadBE32(data + pos);
      pos += 4;
      if (elemLen == 0 || pos + elemLen > len) break;
      if (ParseOscPacket(data + pos, elemLen, cb, depth + 1)) any = true;
      pos += elemLen;
    }
    return any;
  }

  // Single OSC message: must start with '/'
  if (data[0] != '/') return false;
  size_t nul = 0;
  while (nul < len && data[nul] != 0) ++nul;
  if (nul >= len) return false;

  OscMessageView msg;
  msg.address = std::string_view(reinterpret_cast<const char*>(data), nul);
  size_t pos = Align4(nul + 1);
  if (pos >= len || data[pos] != ',') {
    cb(msg);
    return true;
  }

  size_t tagEnd = pos;
  while (tagEnd < len && data[tagEnd] != 0) ++tagEnd;
  if (tagEnd >= len) return false;
  std::string_view tags(reinterpret_cast<const char*>(data + pos + 1), tagEnd - pos - 1);
  pos = Align4(tagEnd + 1);

  for (char t : tags) {
    if (msg.argCount >= msg.args.size()) break;
    OscArg arg{};
    arg.tag = t;
    if (t == 'f') {
      if (pos + 4 > len) break;
      arg.f = BitsToFloat(ReadBE32(data + pos));
      pos += 4;
    } else if (t == 'i') {
      if (pos + 4 > len) break;
      arg.i = static_cast<int32_t>(ReadBE32(data + pos));
      arg.f = static_cast<float>(arg.i);
      pos += 4;
    } else if (t == 'T') {
      arg.i = 1;
      arg.f = 1.0f;
    } else if (t == 'F') {
      arg.i = 0;
      arg.f = 0.0f;
    } else if (t == 's') {
      size_t sEnd = pos;
      while (sEnd < len && data[sEnd] != 0) ++sEnd;
      if (sEnd >= len) break;
      arg.s = std::string_view(reinterpret_cast<const char*>(data + pos), sEnd - pos);
      pos = Align4(sEnd + 1);
    } else if (t == 'd') {
      if (pos + 8 > len) break;
      uint64_t hi = ReadBE32(data + pos);
      uint64_t lo = ReadBE32(data + pos + 4);
      uint64_t bits = (hi << 32) | lo;
      double d = 0.0;
      std::memcpy(&d, &bits, sizeof(d));
      arg.tag = 'f';
      arg.f = static_cast<float>(d);
      pos += 8;
    } else {
      break;
    }
    msg.args[msg.argCount++] = arg;
  }

  cb(msg);
  return true;
}

// ==================== AvatarOscTable ====================

void AvatarOscTable::Clear() {
  loaded_ = false;
  avatarId_.clear();
  avatarName_.clear();
  totalAvatarParams_ = 0;
  floatParams_.clear();
  binaryParams_.clear();
  customDelta_.clear();
}

void AvatarOscTable::InvalidateDelta() {
  for (auto& fp : floatParams_) fp.hasSent = false;
  for (auto& bp : binaryParams_) bp.hasSent = false;
  customDelta_.clear();
}

bool AvatarOscTable::LoadFromJson(const nlohmann::json& j) {
  Clear();
  if (!j.is_object()) return false;

  if ((j.contains("id") && !j["id"].is_string()) || (j.contains("name") && !j["name"].is_string())) return false;

  auto paramsIt = j.find("parameters");
  if (paramsIt == j.end() || !paramsIt->is_array()) {
    return false;
  }

  avatarId_ = j.value("id", "");
  avatarName_ = j.value("name", "");
  totalAvatarParams_ = static_cast<int>(paramsIt->size());

  // Track binary groups by UeParam index, prioritizing canonical FT/v2/ > v2/ > FT/ > direct/nested.
  struct BinaryEntry {
    int prio = 0;
    CompiledBinaryParam grp{};
  };
  std::unordered_map<uint16_t, BinaryEntry> binaryMap;
  std::unordered_map<uint16_t, std::pair<int, std::string>> floatMap;  // param -> (priority, addr)

  for (const auto& p : *paramsIt) {
    if (!p.is_object()) continue;
    auto inIt = p.find("input");
    if (inIt == p.end() || !inIt->is_object()) continue;
    if (!inIt->contains("address") || !(*inIt)["address"].is_string() ||
        !inIt->contains("type") || !(*inIt)["type"].is_string()) continue;
    const std::string addr = inIt->value("address", "");
    const std::string type = inIt->value("type", "");
    if (addr.empty()) continue;

    std::string_view stem;
    int prio = 1;
    if (!MatchParameterPrefix(addr, stem, prio)) continue;

    if (type == "Bool") {
      std::string base;
      int weight = 0;
      bool isNeg = false;
      UeParam ue{};
      if (TryParseBinarySuffix(stem, base, weight, isNeg) && FindUeParamByName(base, &ue)) {
        auto& entry = binaryMap[static_cast<uint16_t>(ue)];
        if (entry.prio > prio) continue;
        if (entry.prio < prio) {
          entry.prio = prio;
          entry.grp = CompiledBinaryParam{};
        }
        auto& grp = entry.grp;
        grp.param = ue;
        grp.isSigned = kUeMeta[static_cast<size_t>(ue)].isSigned;
        if (isNeg) {
          grp.negativeAddress = addr;
        } else if (weight > 0) {
          // Insert bit weight cleanly (deduplicated)
          bool exists = false;
          for (int i = 0; i < grp.bitCount; ++i) {
            if (grp.bitWeights[i] == weight) {
              grp.bitAddresses[i] = addr;
              exists = true;
              break;
            }
          }
          if (!exists && grp.bitCount < 5) {
            grp.bitWeights[grp.bitCount] = weight;
            grp.bitAddresses[grp.bitCount] = addr;
            ++grp.bitCount;
          }
        }
      }
    } else if (type == "Float") {
      UeParam ue{};
      if (FindUeParamByName(std::string(stem), &ue)) {
        const uint16_t key = static_cast<uint16_t>(ue);
        auto it = floatMap.find(key);
        if (it == floatMap.end() || prio > it->second.first) {
          floatMap[key] = {prio, addr};
        }
      }
    }
  }

  for (auto& [key, entry] : binaryMap) {
    if (entry.grp.bitCount > 0) {
      binaryParams_.push_back(std::move(entry.grp));
    }
  }
  for (auto& [key, entry] : floatMap) {
    // Keep both float and binary entries for the same UE param: VRChat VRCFT v2 avatars
    // drive local full-precision animation (IsLocal == true) from the non-synced Float parameter
    // while driving remote network sync (IsLocal == false) from synced Binary Bool parameters.
    CompiledFloatParam fp;
    fp.param = static_cast<UeParam>(key);
    fp.address = std::move(entry.second);
    floatParams_.push_back(std::move(fp));
  }

  loaded_ = true;
  return true;
}

bool AvatarOscTable::LoadFromVrchatDir(
    const std::string& avatarId,
    const std::string& overrideOscRoot) {
  try {
    namespace fs = std::filesystem;
    if (avatarId.size() > 128 || avatarId.find_first_not_of(
        "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") != std::string::npos) return false;
    const std::string rootUtf8 = overrideOscRoot.empty() ? DefaultVrchatOscRoot() : overrideOscRoot;
    if (rootUtf8.empty()) return false;

    std::error_code ec;
    const auto root = lh::platform::FsPath(rootUtf8);
    if (!fs::exists(root, ec) || ec || !fs::is_directory(root, ec) || ec) {
      return false;
    }

    auto parseAvatarFile = [&](const fs::path& filePath, nlohmann::json& outJson) -> bool {
      std::error_code fileEc;
      if (fs::file_size(filePath, fileEc) > 4 * 1024 * 1024 || fileEc) return false;
      std::ifstream in(filePath, std::ios::binary);
      if (!in.is_open()) return false;
      // Skip UTF-8 BOM if present (VRChat writes UTF-8 with BOM on Windows!)
      char bom[3] = {};
      in.read(bom, 3);
      if (!(in.gcount() == 3 &&
            static_cast<unsigned char>(bom[0]) == 0xEF &&
            static_cast<unsigned char>(bom[1]) == 0xBB &&
            static_cast<unsigned char>(bom[2]) == 0xBF)) {
        in.clear();
        in.seekg(0);
      }
      auto parsed = nlohmann::json::parse(in, nullptr, false);
      if (!parsed.is_object()) return false;
      if (!avatarId.empty() && (!parsed.contains("id") || parsed["id"] != avatarId)) return false;
      outJson = std::move(parsed);
      return true;
    };

    const auto iterOpts = fs::directory_options::skip_permission_denied;

    if (!avatarId.empty()) {
      fs::path exactPath;
      bool found = false;
      std::error_code iterEc;
      for (fs::directory_iterator it(root, iterOpts, iterEc), end; !iterEc && it != end; it.increment(iterEc)) {
        std::error_code entryEc;
        if (!it->is_directory(entryEc) || entryEc) continue;
        const auto avatarsDir = it->path() / "Avatars";
        if (!fs::is_directory(avatarsDir, entryEc) || entryEc) continue;
        const auto exact = avatarsDir / lh::platform::FsPath(avatarId + ".json");
        if (fs::is_regular_file(exact, entryEc) && !entryEc) {
          exactPath = exact;
          found = true;
          break;
        }
      }
      if (!found) return false;
      nlohmann::json parsed;
      if (!parseAvatarFile(exactPath, parsed)) return false;
      return LoadFromJson(parsed);
    }

    // Fallback scan (when no /avatar/change received yet):
    // collect recent avatar JSONs sorted newest-first, preferring the newest one with matched FT params.
    struct Candidate {
      fs::path path;
      fs::file_time_type mtime{};
    };
    std::vector<Candidate> candidates;
    std::error_code userIterEc;
    for (fs::directory_iterator userIt(root, iterOpts, userIterEc), end; !userIterEc && userIt != end; userIt.increment(userIterEc)) {
      std::error_code entryEc;
      if (!userIt->is_directory(entryEc) || entryEc) continue;
      const auto avatarsDir = userIt->path() / "Avatars";
      if (!fs::is_directory(avatarsDir, entryEc) || entryEc) continue;
      std::error_code fileIterEc;
      for (fs::directory_iterator fileIt(avatarsDir, iterOpts, fileIterEc), fileEnd;
           !fileIterEc && fileIt != fileEnd;
           fileIt.increment(fileIterEc)) {
        std::error_code fEc;
        if (!fileIt->is_regular_file(fEc) || fEc) continue;
        if (fileIt->path().extension() != ".json") continue;
        const auto mtime = fileIt->last_write_time(fEc);
        candidates.push_back({fileIt->path(), fEc ? fs::file_time_type{} : mtime});
      }
    }
    if (candidates.empty()) return false;
    std::sort(candidates.begin(), candidates.end(), [](const Candidate& a, const Candidate& b) {
      return a.mtime > b.mtime;
    });

    nlohmann::json newestValid;
    bool hasNewestValid = false;
    const size_t limit = std::min<size_t>(candidates.size(), 24);
    for (size_t i = 0; i < limit; ++i) {
      nlohmann::json parsed;
      if (!parseAvatarFile(candidates[i].path, parsed)) continue;
      if (!hasNewestValid) {
        newestValid = parsed;
        hasNewestValid = true;
      }
      if (LoadFromJson(parsed) && MatchedParams() > 0) {
        return true;
      }
    }
    if (hasNewestValid) {
      return LoadFromJson(newestValid);
    }
    return false;
  } catch (const std::exception&) {
    return false;
  } catch (...) {
    return false;
  }
}

void AvatarOscTable::EmitFrame(
    const std::array<float, kUeCount>& values,
    float deadband,
    bool allowBinary,
    const std::vector<FaceCustomRule>& customRules,
    OscBundleWriter& writer,
    const std::function<void(OscBundleWriter&)>& onFlush) {
  auto writeFloatChecked = [&](std::string_view address, float value) -> bool {
    if (writer.WriteFloat(address, value)) return true;
    if (onFlush && !writer.Empty()) {
      onFlush(writer);
      return writer.WriteFloat(address, value);
    }
    return false;
  };
  auto writeBoolChecked = [&](std::string_view address, bool value) -> bool {
    if (writer.WriteBool(address, value)) return true;
    if (onFlush && !writer.Empty()) {
      onFlush(writer);
      return writer.WriteBool(address, value);
    }
    return false;
  };

  // 1) Always emit Float parameters even when binaryEncoding is enabled:
  //    standard VRChat VRCFT UE v2 templates (Jerry's / ADJB) drive the local avatar/mirror
  //    from non-synced Float parameters while remote players decode the synced Binary Bool bits.
  for (auto& fp : floatParams_) {
    const size_t idx = static_cast<size_t>(fp.param);
    const float v = values[idx];
    if (!std::isfinite(v)) continue;
    if (!fp.hasSent || std::fabs(v - fp.lastSent) >= deadband) {
      if (writeFloatChecked(fp.address, v)) {
        fp.lastSent = v;
        fp.hasSent = true;
      }
    }
  }

  // 2) Emit synced UE v2 Binary Bool parameters (1/2/4/8/16/Negative) for remote network sync.
  if (allowBinary) {
    for (auto& bp : binaryParams_) {
      const size_t idx = static_cast<size_t>(bp.param);
      const float raw = values[idx];
      int maxSum = 0;
      for (int i = 0; i < bp.bitCount; ++i) maxSum += bp.bitWeights[i];
      if (maxSum <= 0) continue;

      const bool neg = bp.isSigned && raw < -0.001f;
      const float mag = ClampF(bp.isSigned ? std::fabs(raw) : raw, 0.0f, 1.0f);
      const int quant = static_cast<int>(std::lround(mag * static_cast<float>(maxSum)));

      bool allOk = true;
      if (!bp.hasSent || quant != bp.lastQuantized) {
        bool bitsOk = true;
        for (int i = 0; i < bp.bitCount; ++i) {
          const int w = bp.bitWeights[i];
          const bool bitOn = (quant & w) != 0;
          const bool prevOn = (bp.lastQuantized & w) != 0;
          if (!bp.hasSent || bitOn != prevOn) {
            if (!writeBoolChecked(bp.bitAddresses[i], bitOn)) {
              bitsOk = false;
              allOk = false;
            }
          }
        }
        if (bitsOk) bp.lastQuantized = quant;
      }

      if (!bp.negativeAddress.empty() && (!bp.hasSent || neg != bp.lastNegative)) {
        if (writeBoolChecked(bp.negativeAddress, neg)) {
          bp.lastNegative = neg;
        } else {
          allOk = false;
        }
      }
      if (allOk) bp.hasSent = true;
    }
  }

  // 3) Declarative custom mapping rules (always evaluated safely with zero crash risk)
  for (const auto& rule : customRules) {
    if (!rule.enabled || rule.targetAddress.empty()) continue;
    UeParam ue{};
    if (!FindUeParamByName(rule.sourceParam, &ue)) continue;
    float v = values[static_cast<size_t>(ue)];
    if (rule.invert) {
      v = kUeMeta[static_cast<size_t>(ue)].isSigned ? -v : (1.0f - v);
    }
    v = ClampF(v * rule.scale + rule.offset, rule.clampMin, rule.clampMax);

    auto& st = customDelta_[rule.targetAddress];
    if (rule.asBool) {
      const bool b = v >= rule.boolThreshold;
      if (!st.hasSent || b != st.lastBool) {
        if (writeBoolChecked(rule.targetAddress, b)) {
          st.lastBool = b;
          st.hasSent = true;
        }
      }
    } else {
      if (!st.hasSent || std::fabs(v - st.lastFloat) >= deadband) {
        if (writeFloatChecked(rule.targetAddress, v)) {
          st.lastFloat = v;
          st.hasSent = true;
        }
      }
    }
  }
}

// ==================== OscQueryServer ====================

OscQueryServer::OscQueryServer() = default;

OscQueryServer::~OscQueryServer() {
  Stop();
}

std::string OscQueryServer::BuildHostInfoJson(int udpPort) {
  nlohmann::json j = {
    {"NAME", "XJBHouse-FaceTracking"},
    {"OSC_IP", "127.0.0.1"},
    {"OSC_PORT", udpPort},
    {"OSC_TRANSPORT", "UDP"},
    {"EXTENSIONS", {
      {"ACCESS", true},
      {"CLIPMODE", false},
      {"RANGE", true},
      {"TYPE", true},
      {"VALUE", true},
    }},
  };
  return j.dump();
}

std::string OscQueryServer::BuildRootNodeJson() {
  nlohmann::json j = {
    {"FULL_PATH", "/"},
    {"ACCESS", 0},
    {"CONTENTS", {
      {"avatar", {
        {"FULL_PATH", "/avatar"},
        {"ACCESS", 0},
        {"CONTENTS", {
          {"change", {
            {"FULL_PATH", "/avatar/change"},
            {"TYPE", "s"},
            {"ACCESS", 2},
            {"VALUE", nlohmann::json::array({""})},
          }},
        }},
      }},
    }},
  };
  return j.dump();
}

bool OscQueryServer::Start(AvatarChangeCallback onAvatarChange) {
  Stop();
  onAvatarChange_ = std::move(onAvatarChange);
  stop_.store(false, std::memory_order_release);

#ifdef _WIN32
  WSADATA wsa{};
  if (::WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
    return false;
  }
  wsaStarted_ = true;
#endif

  // 1) Ephemeral TCP HTTP socket on 127.0.0.1:0
  NativeSocket tcp = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (tcp == kInvalidSock) {
    Stop();
    return false;
  }
  SetNonBlocking(tcp);
  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = 0;
  if (::bind(tcp, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0 ||
      ::listen(tcp, 8) != 0) {
    CloseNativeSock(tcp);
    Stop();
    return false;
  }
  socklen_t len = sizeof(addr);
  ::getsockname(tcp, reinterpret_cast<sockaddr*>(&addr), &len);
  httpPort_.store(ntohs(addr.sin_port), std::memory_order_relaxed);
  tcpSock_ = static_cast<intptr_t>(tcp);

  // 2) Ephemeral UDP OSC receive socket on 127.0.0.1:0
  NativeSocket udp = ::socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
  if (udp == kInvalidSock) {
    Stop();
    return false;
  }
  SetNonBlocking(udp);
  sockaddr_in uaddr{};
  uaddr.sin_family = AF_INET;
  uaddr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  uaddr.sin_port = 0;
  if (::bind(udp, reinterpret_cast<sockaddr*>(&uaddr), sizeof(uaddr)) != 0) {
    CloseNativeSock(udp);
    Stop();
    return false;
  }
  len = sizeof(uaddr);
  ::getsockname(udp, reinterpret_cast<sockaddr*>(&uaddr), &len);
  udpPort_.store(ntohs(uaddr.sin_port), std::memory_order_relaxed);
  udpSock_ = static_cast<intptr_t>(udp);

  // 3) Best-effort mDNS announcer socket (UDP multicast 224.0.0.251:5353)
  NativeSocket mdns = ::socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
  if (mdns != kInvalidSock) {
    int reuse = 1;
    ::setsockopt(mdns, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&reuse), sizeof(reuse));
    unsigned char ttl = 255;
    ::setsockopt(mdns, IPPROTO_IP, IP_MULTICAST_TTL, reinterpret_cast<const char*>(&ttl), sizeof(ttl));
    unsigned char loop = 1;
    ::setsockopt(mdns, IPPROTO_IP, IP_MULTICAST_LOOP, reinterpret_cast<const char*>(&loop), sizeof(loop));
    mdnsSock_ = static_cast<intptr_t>(mdns);
  }

  thread_ = std::thread([this] {
    try {
      Run();
    } catch (...) {
      // Never propagate uncaught exception into vrserver.exe
    }
  });
  return true;
}

void OscQueryServer::Stop() {
  stop_.store(true, std::memory_order_release);
  if (thread_.joinable()) {
    thread_.join();
  }
  if (tcpSock_ != -1) {
    CloseNativeSock(static_cast<NativeSocket>(tcpSock_));
    tcpSock_ = -1;
  }
  if (udpSock_ != -1) {
    CloseNativeSock(static_cast<NativeSocket>(udpSock_));
    udpSock_ = -1;
  }
  if (mdnsSock_ != -1) {
    CloseNativeSock(static_cast<NativeSocket>(mdnsSock_));
    mdnsSock_ = -1;
  }
  httpPort_.store(0, std::memory_order_relaxed);
  udpPort_.store(0, std::memory_order_relaxed);
#ifdef _WIN32
  if (wsaStarted_) {
    ::WSACleanup();
    wsaStarted_ = false;
  }
#endif
}

void OscQueryServer::SendMdnsAnnouncement() {
  if (mdnsSock_ == -1) return;
  const int hp = httpPort_.load(std::memory_order_relaxed);
  const int up = udpPort_.load(std::memory_order_relaxed);
  if (hp <= 0 || up <= 0) return;

  sockaddr_in dst{};
  dst.sin_family = AF_INET;
  dst.sin_port = htons(5353);
  ::inet_pton(AF_INET, "224.0.0.251", &dst.sin_addr);

  const auto p1 = BuildMdnsServicePacket(
      "_oscjson._tcp.local", "XJBHouse-FaceTracking", "xjbhouse-ft.local", static_cast<uint16_t>(hp));
  const auto p2 = BuildMdnsServicePacket(
      "_osc._udp.local", "XJBHouse-FaceTracking", "xjbhouse-ft.local", static_cast<uint16_t>(up));

  auto sendPair = [&]() {
    ::sendto(
        static_cast<NativeSocket>(mdnsSock_),
        reinterpret_cast<const char*>(p1.data()),
        static_cast<int>(p1.size()),
        0,
        reinterpret_cast<const sockaddr*>(&dst),
        sizeof(dst));
    ::sendto(
        static_cast<NativeSocket>(mdnsSock_),
        reinterpret_cast<const char*>(p2.data()),
        static_cast<int>(p2.size()),
        0,
        reinterpret_cast<const sockaddr*>(&dst),
        sizeof(dst));
  };

  // Send on default route AND explicitly on 127.0.0.1 loopback so VPN/TUN adapters
  // (Mihomo, Tailscale, WSL) do not swallow local VRChat OSCQuery mDNS discovery.
  in_addr ifAny{};
  ifAny.s_addr = htonl(INADDR_ANY);
  ::setsockopt(
      static_cast<NativeSocket>(mdnsSock_),
      IPPROTO_IP,
      IP_MULTICAST_IF,
      reinterpret_cast<const char*>(&ifAny),
      sizeof(ifAny));
  sendPair();

  in_addr ifLoop{};
  ifLoop.s_addr = htonl(INADDR_LOOPBACK);
  if (::setsockopt(
          static_cast<NativeSocket>(mdnsSock_),
          IPPROTO_IP,
          IP_MULTICAST_IF,
          reinterpret_cast<const char*>(&ifLoop),
          sizeof(ifLoop)) == 0) {
    sendPair();
  }
}

void OscQueryServer::HandleHttpClient(intptr_t clientSock) {
  NativeSocket c = static_cast<NativeSocket>(clientSock);
#ifndef _WIN32
  if (c < 0 || c >= FD_SETSIZE) {
    CloseNativeSock(c);
    return;
  }
#endif
  // Windows Winsock2 inherits FIONBIO=1 from the listening socket on accept().
  // Wait briefly with select() and read until the full HTTP request header arrives
  // instead of closing immediately on WSAEWOULDBLOCK.
  char req[2048] = {};
  size_t total = 0;
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(300);
  while (total + 1 < sizeof(req) && !stop_.load(std::memory_order_acquire)) {
    const auto now = std::chrono::steady_clock::now();
    if (now >= deadline) break;
    const auto remainMs = std::min<long long>(
        50, std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count());
    fd_set rfds;
    FD_ZERO(&rfds);
    FD_SET(c, &rfds);
    timeval tv{};
    tv.tv_sec = static_cast<long>(remainMs / 1000);
    tv.tv_usec = static_cast<long>((remainMs % 1000) * 1000);
#ifdef _WIN32
    const int ready = ::select(0, &rfds, nullptr, nullptr, &tv);
#else
    const int ready = ::select(c + 1, &rfds, nullptr, nullptr, &tv);
#endif
    if (ready < 0) break;
    if (ready == 0) continue;
    const int n = ::recv(c, req + total, static_cast<int>(sizeof(req) - 1 - total), 0);
    if (n <= 0) break;
    total += static_cast<size_t>(n);
    req[total] = '\0';
    if (std::strstr(req, "\r\n\r\n") != nullptr || std::strstr(req, "\n\n") != nullptr) break;
  }

  if (total > 0 && !stop_.load(std::memory_order_acquire)) {
    std::string_view sv(req, total);
    const bool isHostInfo = sv.find("HOST_INFO") != std::string_view::npos;
    const std::string body = isHostInfo
                                 ? BuildHostInfoJson(udpPort_.load(std::memory_order_relaxed))
                                 : BuildRootNodeJson();
    std::ostringstream oss;
    oss << "HTTP/1.1 200 OK\r\n"
        << "Content-Type: application/json\r\n"
        << "Content-Length: " << body.size() << "\r\n"
        << "Connection: close\r\n\r\n"
        << body;
    const std::string resp = oss.str();
    size_t sent = 0;
    const auto sendDeadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(300);
    while (sent < resp.size() && !stop_.load(std::memory_order_acquire) &&
           std::chrono::steady_clock::now() < sendDeadline) {
      fd_set wfds;
      FD_ZERO(&wfds);
      FD_SET(c, &wfds);
      timeval tv{};
      tv.tv_sec = 0;
      tv.tv_usec = 50000;
#ifdef _WIN32
      const int ready = ::select(0, nullptr, &wfds, nullptr, &tv);
#else
      const int ready = ::select(c + 1, nullptr, &wfds, nullptr, &tv);
#endif
      if (ready <= 0) break;
      const int n = ::send(c, resp.data() + sent, static_cast<int>(resp.size() - sent), 0);
      if (n <= 0) break;
      sent += static_cast<size_t>(n);
    }
  }
  CloseNativeSock(c);
}

void OscQueryServer::Run() {
  auto lastAnnounce = std::chrono::steady_clock::now() - std::chrono::seconds(10);
  std::array<uint8_t, 4096> udpBuf{};

  while (!stop_.load(std::memory_order_acquire)) {
    const auto now = std::chrono::steady_clock::now();
    if (now - lastAnnounce >= std::chrono::seconds(5)) {
      SendMdnsAnnouncement();
      lastAnnounce = now;
    }

    fd_set rfds;
    FD_ZERO(&rfds);
#ifndef _WIN32
    int maxFd = -1;
#endif
    bool tcpAdded = false;
    bool udpAdded = false;
    const NativeSocket tcp = static_cast<NativeSocket>(tcpSock_);
    const NativeSocket udp = static_cast<NativeSocket>(udpSock_);
    if (tcp != kInvalidSock) {
#ifndef _WIN32
      if (tcp >= 0 && tcp < FD_SETSIZE) {
        FD_SET(tcp, &rfds);
        if (tcp > maxFd) maxFd = tcp;
        tcpAdded = true;
      }
#else
      FD_SET(tcp, &rfds);
      tcpAdded = true;
#endif
    }
    if (udp != kInvalidSock) {
#ifndef _WIN32
      if (udp >= 0 && udp < FD_SETSIZE) {
        FD_SET(udp, &rfds);
        if (udp > maxFd) maxFd = udp;
        udpAdded = true;
      }
#else
      FD_SET(udp, &rfds);
      udpAdded = true;
#endif
    }

    if (!tcpAdded && !udpAdded) {
      std::this_thread::sleep_for(std::chrono::milliseconds(50));
      continue;
    }

    timeval tv{};
    tv.tv_sec = 0;
    tv.tv_usec = 50000;  // 50ms wakeup so Stop() exits cleanly in <50ms
#ifdef _WIN32
    const int ready = ::select(0, &rfds, nullptr, nullptr, &tv);
#else
    const int ready = ::select(maxFd + 1, &rfds, nullptr, nullptr, &tv);
#endif
    if (ready <= 0) continue;

    if (tcpAdded && FD_ISSET(tcp, &rfds)) {
      NativeSocket client = ::accept(tcp, nullptr, nullptr);
      if (client != kInvalidSock) {
        HandleHttpClient(static_cast<intptr_t>(client));
      }
    }

    if (udpAdded && FD_ISSET(udp, &rfds)) {
      for (int burst = 0; burst < 16; ++burst) {
        const int n = ::recv(udp, reinterpret_cast<char*>(udpBuf.data()), static_cast<int>(udpBuf.size()), 0);
        if (n <= 0) break;
        try {
          ParseOscPacket(udpBuf.data(), static_cast<size_t>(n), [this](const OscMessageView& m) {
            if (m.address == "/avatar/change" && m.argCount >= 1 && m.args[0].tag == 's') {
              if (onAvatarChange_) {
                onAvatarChange_(std::string(m.args[0].s));
              }
            }
          });
        } catch (...) {
          // Malformed packet must never terminate OSCQuery thread
        }
      }
    }
  }
}

}  // namespace lh::face
