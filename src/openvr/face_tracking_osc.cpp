#include "openvr/face_tracking_osc.hpp"

#include <algorithm>
#include <cctype>
#include <charconv>
#include <chrono>
#include <cmath>
#include <cstring>
#include <exception>
#include <filesystem>
#include <fstream>
#include <map>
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
#ifndef WSA_FLAG_NO_HANDLE_INHERIT
#define WSA_FLAG_NO_HANDLE_INHERIT 0x80
#endif
void CloseNativeSock(NativeSocket s) {
  if (s != INVALID_SOCKET) ::closesocket(s);
}
void SetNonBlocking(NativeSocket s) {
  u_long nb = 1;
  ::ioctlsocket(s, FIONBIO, &nb);
}
void PreventSocketInherit(NativeSocket s) {
  if (s != INVALID_SOCKET) {
    ::SetHandleInformation(reinterpret_cast<HANDLE>(s), HANDLE_FLAG_INHERIT, 0);
  }
}
NativeSocket CreateNoInheritSocket(int type, int proto) {
  NativeSocket s = ::WSASocketW(
      AF_INET, type, proto, nullptr, 0, WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT);
  if (s == INVALID_SOCKET) {
    s = ::WSASocketW(AF_INET, type, proto, nullptr, 0, WSA_FLAG_OVERLAPPED);
  }
  PreventSocketInherit(s);
  return s;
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
void PreventSocketInherit(NativeSocket s) {
  if (s >= 0) {
    const int fdFlags = ::fcntl(s, F_GETFD, 0);
    if (fdFlags >= 0) ::fcntl(s, F_SETFD, fdFlags | FD_CLOEXEC);
  }
}
NativeSocket CreateNoInheritSocket(int type, int proto) {
#ifdef SOCK_CLOEXEC
  NativeSocket sCloexec = ::socket(AF_INET, type | SOCK_CLOEXEC, proto);
  if (sCloexec >= 0) return sCloexec;
#endif
  NativeSocket s = ::socket(AF_INET, type, proto);
  PreventSocketInherit(s);
  return s;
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
    uint16_t port,
    uint32_t ttlSec = 120) {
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
  AppendBE32Vec(pkt, ttlSec);
  std::vector<uint8_t> rdata;
  AppendDnsName(rdata, fullInstance);
  AppendBE16(pkt, static_cast<uint16_t>(rdata.size()));
  pkt.insert(pkt.end(), rdata.begin(), rdata.end());

  // 2) SRV record: fullInstance -> priority 0, weight 0, port, hostName
  AppendDnsName(pkt, fullInstance);
  AppendBE16(pkt, 33);     // SRV
  AppendBE16(pkt, 0x8001); // IN + cache-flush
  AppendBE32Vec(pkt, ttlSec);
  rdata.clear();
  AppendBE16(rdata, 0);
  AppendBE16(rdata, 0);
  AppendBE16(rdata, port);
  AppendDnsName(rdata, hostName);
  AppendBE16(pkt, static_cast<uint16_t>(rdata.size()));
  pkt.insert(pkt.end(), rdata.begin(), rdata.end());

  // 3) TXT record: txtvers=1
  AppendDnsName(pkt, fullInstance);
  AppendBE16(pkt, 16);     // TXT
  AppendBE16(pkt, 0x8001);
  AppendBE32Vec(pkt, ttlSec);
  static constexpr char kTxt[] = "txtvers=1";
  AppendBE16(pkt, static_cast<uint16_t>(sizeof(kTxt)));
  pkt.push_back(static_cast<uint8_t>(sizeof(kTxt) - 1));
  pkt.insert(pkt.end(), kTxt, kTxt + sizeof(kTxt) - 1);

  // 4) A record: hostName -> 127.0.0.1
  AppendDnsName(pkt, hostName);
  AppendBE16(pkt, 1);      // A
  AppendBE16(pkt, 0x8001);
  AppendBE32Vec(pkt, ttlSec);
  AppendBE16(pkt, 4);
  pkt.push_back(127);
  pkt.push_back(0);
  pkt.push_back(0);
  pkt.push_back(1);

  return pkt;
}

std::vector<uint8_t> BuildMdnsPtrQuery(std::string_view serviceType, bool unicastResponse = false) {
  std::vector<uint8_t> pkt;
  pkt.reserve(64);
  AppendBE16(pkt, 0);
  AppendBE16(pkt, 0);
  AppendBE16(pkt, 1);  // QD=1
  AppendBE16(pkt, 0);
  AppendBE16(pkt, 0);
  AppendBE16(pkt, 0);
  AppendDnsName(pkt, serviceType);
  AppendBE16(pkt, 12);                                  // PTR
  AppendBE16(pkt, unicastResponse ? 0x8001u : 0x0001u); // IN (+ QU unicast response when on ephemeral port)
  return pkt;
}

uint16_t ReadBE16(const uint8_t* p) {
  return static_cast<uint16_t>((static_cast<uint16_t>(p[0]) << 8) | static_cast<uint16_t>(p[1]));
}

bool EqualsNoCaseAscii(std::string_view a, std::string_view b) {
  if (a.size() != b.size()) return false;
  for (size_t i = 0; i < a.size(); ++i) {
    if (std::tolower(static_cast<unsigned char>(a[i])) !=
        std::tolower(static_cast<unsigned char>(b[i]))) {
      return false;
    }
  }
  return true;
}

bool StartsWithNoCaseAscii(std::string_view s, std::string_view prefix) {
  return s.size() >= prefix.size() && EqualsNoCaseAscii(s.substr(0, prefix.size()), prefix);
}

bool EndsWithNoCaseAscii(std::string_view s, std::string_view suffix) {
  return s.size() >= suffix.size() && EqualsNoCaseAscii(s.substr(s.size() - suffix.size()), suffix);
}

bool ReadDnsName(const uint8_t* pkt, size_t pktLen, size_t& pos, std::string& outName) {
  outName.clear();
  size_t cursor = pos;
  bool jumped = false;
  int jumps = 0;
  while (cursor < pktLen && ++jumps < 128) {
    const uint8_t len = pkt[cursor++];
    if ((len & 0xC0u) == 0xC0u) {
      if (cursor >= pktLen) return false;
      const size_t offset = ((static_cast<size_t>(len & 0x3Fu) << 8) | pkt[cursor++]);
      if (offset >= pktLen) return false;
      if (!jumped) {
        pos = cursor;
        jumped = true;
      }
      cursor = offset;
      continue;
    }
    if (len == 0) {
      if (!jumped) pos = cursor;
      return true;
    }
    if (len > 63 || cursor + len > pktLen) return false;
    if (!outName.empty()) outName.push_back('.');
    outName.append(reinterpret_cast<const char*>(pkt + cursor), len);
    cursor += len;
  }
  return false;
}

bool MdnsQueryMatchesOurService(const uint8_t* pkt, size_t pktLen, bool& outUnicast) {
  outUnicast = false;
  if (pktLen < 12 || (pkt[2] & 0xF8u) != 0) return false;
  const uint16_t qdCount = ReadBE16(pkt + 4);
  size_t pos = 12;
  bool matched = false;
  std::string qname;
  for (uint16_t i = 0; i < qdCount; ++i) {
    if (!ReadDnsName(pkt, pktLen, pos, qname) || pos + 4 > pktLen) return false;
    const uint16_t qtype = ReadBE16(pkt + pos);
    const uint16_t qclass = ReadBE16(pkt + pos + 2);
    pos += 4;
    if ((qclass & 0x7FFFu) != 1) continue;
    const bool hit =
        (EqualsNoCaseAscii(qname, "_oscjson._tcp.local") && (qtype == 12 || qtype == 255)) ||
        (EqualsNoCaseAscii(qname, "XJBHouse-FaceTracking._oscjson._tcp.local") &&
         (qtype == 33 || qtype == 16 || qtype == 255)) ||
        (EqualsNoCaseAscii(qname, "xjbhouse-ft.local") && (qtype == 1 || qtype == 255));
    if (hit) {
      matched = true;
      if ((qclass & 0x8000u) != 0) outUnicast = true;
    }
  }
  return matched;
}

bool ParseHostInfoOscPort(const std::string& body, uint16_t& outOscPort) {
  outOscPort = 0;
  const auto j = nlohmann::json::parse(body, nullptr, false);
  if (j.is_discarded() || !j.is_object()) return false;
  if (!j.contains("OSC_PORT") || !j["OSC_PORT"].is_number_integer()) return false;
  const int port = j["OSC_PORT"].get<int>();
  if (port <= 0 || port > 65535) return false;
  if (j.contains("OSC_IP") && j["OSC_IP"].is_string()) {
    const std::string ip = j["OSC_IP"].get<std::string>();
    if (!ip.empty() && ip != "127.0.0.1" && !EqualsNoCaseAscii(ip, "localhost") && ip != "::1") {
      return false;
    }
  }
  if (j.contains("OSC_TRANSPORT") && j["OSC_TRANSPORT"].is_string()) {
    const std::string tr = j["OSC_TRANSPORT"].get<std::string>();
    if (!tr.empty() && !EqualsNoCaseAscii(tr, "UDP")) return false;
  }
  outOscPort = static_cast<uint16_t>(port);
  return true;
}

bool ClassifyTrackingBoolStem(std::string_view stem, bool& outIsEye) {
  if (EqualsNoCaseAscii(stem, "EyeTrackingActive")) {
    outIsEye = true;
    return true;
  }
  if (EqualsNoCaseAscii(stem, "LipTrackingActive") ||
      EqualsNoCaseAscii(stem, "ExpressionTrackingActive")) {
    outIsEye = false;
    return true;
  }
  return false;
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
  trackingBools_.clear();
  customDelta_.clear();
}

void AvatarOscTable::InvalidateDelta() {
  for (auto& fp : floatParams_) fp.hasSent = false;
  for (auto& bp : binaryParams_) bp.hasSent = false;
  for (auto& tb : trackingBools_) tb.hasSent = false;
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
      bool isEyeTrack = false;
      if (ClassifyTrackingBoolStem(stem, isEyeTrack)) {
        trackingBools_.push_back(TrackingBoolParam{addr, isEyeTrack, false, false});
        continue;
      }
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

bool AvatarOscTable::LoadFromOscQueryJson(const nlohmann::json& j, const std::string& clientName) {
  Clear();
  if (!j.is_object()) return false;

  struct BinaryEntry {
    int prio = 0;
    CompiledBinaryParam grp{};
  };
  std::unordered_map<uint16_t, BinaryEntry> binaryMap;
  std::unordered_map<uint16_t, std::pair<int, std::string>> floatMap;
  std::unordered_map<std::string, bool> seenTrackingBools;
  int paramCount = 0;

  std::function<void(const nlohmann::json&, int)> walk = [&](const nlohmann::json& node, int depth) {
    if (!node.is_object() || depth > 16) return;
    std::string fullPath;
    if (auto it = node.find("FULL_PATH"); it != node.end() && it->is_string()) {
      fullPath = it->get<std::string>();
    }
    if (fullPath == "/avatar/change") {
      if (auto vit = node.find("VALUE"); vit != node.end() && vit->is_array() &&
          !vit->empty() && (*vit)[0].is_string()) {
        avatarId_ = (*vit)[0].get<std::string>();
      }
    }

    const bool hasContents = node.contains("CONTENTS") && node["CONTENTS"].is_object();
    if (!hasContents && fullPath.rfind("/avatar/parameters/", 0) == 0) {
      ++paramCount;
      std::string oscType;
      if (auto tit = node.find("TYPE"); tit != node.end() && tit->is_string()) {
        oscType = tit->get<std::string>();
      }
      bool isBool = (!oscType.empty() && (oscType[0] == 'T' || oscType[0] == 'F' || oscType[0] == 'b'));
      bool isFloat = (!oscType.empty() && (oscType[0] == 'f' || oscType[0] == 'd'));
      if (!isBool && !isFloat) {
        if (auto vit = node.find("VALUE"); vit != node.end() && vit->is_array() && !vit->empty()) {
          if ((*vit)[0].is_boolean()) isBool = true;
          else if ((*vit)[0].is_number()) isFloat = true;
        }
      }

      std::string_view stem;
      int prio = 1;
      if (MatchParameterPrefix(fullPath, stem, prio)) {
        if (isBool) {
          bool isEyeTrack = false;
          if (ClassifyTrackingBoolStem(stem, isEyeTrack)) {
            if (seenTrackingBools.emplace(fullPath, true).second) {
              trackingBools_.push_back(TrackingBoolParam{fullPath, isEyeTrack, false, false});
            }
          } else {
            std::string base;
            int weight = 0;
            bool isNeg = false;
            UeParam ue{};
            if (TryParseBinarySuffix(stem, base, weight, isNeg) && FindUeParamByName(base, &ue)) {
              auto& entry = binaryMap[static_cast<uint16_t>(ue)];
              if (entry.prio <= prio) {
                if (entry.prio < prio) {
                  entry.prio = prio;
                  entry.grp = CompiledBinaryParam{};
                }
                auto& grp = entry.grp;
                grp.param = ue;
                grp.isSigned = kUeMeta[static_cast<size_t>(ue)].isSigned;
                if (isNeg) {
                  grp.negativeAddress = fullPath;
                } else if (weight > 0) {
                  bool exists = false;
                  for (int i = 0; i < grp.bitCount; ++i) {
                    if (grp.bitWeights[i] == weight) {
                      grp.bitAddresses[i] = fullPath;
                      exists = true;
                      break;
                    }
                  }
                  if (!exists && grp.bitCount < 5) {
                    grp.bitWeights[grp.bitCount] = weight;
                    grp.bitAddresses[grp.bitCount] = fullPath;
                    ++grp.bitCount;
                  }
                }
              }
            }
          }
        } else if (isFloat) {
          UeParam ue{};
          if (FindUeParamByName(std::string(stem), &ue)) {
            const uint16_t key = static_cast<uint16_t>(ue);
            auto it = floatMap.find(key);
            if (it == floatMap.end() || prio > it->second.first) {
              floatMap[key] = {prio, fullPath};
            }
          }
        }
      }
    }

    if (hasContents) {
      for (auto it = node["CONTENTS"].begin(); it != node["CONTENTS"].end(); ++it) {
        walk(it.value(), depth + 1);
      }
    }
  };

  walk(j, 0);

  for (auto& [key, entry] : binaryMap) {
    if (entry.grp.bitCount > 0) {
      binaryParams_.push_back(std::move(entry.grp));
    }
  }
  for (auto& [key, entry] : floatMap) {
    CompiledFloatParam fp;
    fp.param = static_cast<UeParam>(key);
    fp.address = std::move(entry.second);
    floatParams_.push_back(std::move(fp));
  }

  totalAvatarParams_ = paramCount;
  avatarName_ = !clientName.empty() ? clientName : avatarId_;
  loaded_ = (paramCount > 0 || !avatarId_.empty());
  return loaded_;
}

void AvatarOscTable::LoadCanonicalV2Fallback(const std::string& clientName) {
  Clear();
  avatarName_ = clientName.empty() ? "VRCFT v2" : clientName;
  trackingBools_.push_back(TrackingBoolParam{"/avatar/parameters/EyeTrackingActive", true, false, false});
  trackingBools_.push_back(TrackingBoolParam{"/avatar/parameters/LipTrackingActive", false, false, false});
  floatParams_.reserve(kUeCount);
  for (size_t i = 0; i < kUeCount; ++i) {
    CompiledFloatParam fp;
    fp.param = kUeMeta[i].id;
    fp.address = std::string("/avatar/parameters/v2/") + kUeMeta[i].name;
    floatParams_.push_back(std::move(fp));
  }
  totalAvatarParams_ = static_cast<int>(floatParams_.size() + trackingBools_.size());
  loaded_ = true;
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
    const std::function<void(OscBundleWriter&)>& onFlush,
    bool eyeActive,
    bool faceActive) {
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

  // 0) Emit VRCFT-standard tracking status flags when present on the avatar/client.
  for (auto& tb : trackingBools_) {
    const bool b = tb.isEye ? eyeActive : faceActive;
    if (!tb.hasSent || b != tb.lastSent) {
      if (writeBoolChecked(tb.address, b)) {
        tb.lastSent = b;
        tb.hasSent = true;
      }
    }
  }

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
      {"vrcft", {
        {"FULL_PATH", "/vrcft"},
        {"ACCESS", 0},
        {"CONTENTS", {
          {"settings", {
            {"FULL_PATH", "/vrcft/settings"},
            {"ACCESS", 0},
            {"CONTENTS", {
              {"forceRelevant", {
                {"FULL_PATH", "/vrcft/settings/forceRelevant"},
                {"TYPE", "T"},
                {"ACCESS", 2},
                {"VALUE", nlohmann::json::array({false})},
              }},
            }},
          }},
        }},
      }},
    }},
  };
  return j.dump();
}

std::vector<DiscoveredOscClient> OscQueryServer::DiscoveredClients() const {
  std::lock_guard<std::mutex> lk(clientsMu_);
  return discoveredClients_;
}

void OscQueryServer::RequestRefreshClients() {
  refreshRequested_.store(true, std::memory_order_release);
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
  NativeSocket tcp = CreateNoInheritSocket(SOCK_STREAM, IPPROTO_TCP);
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
  NativeSocket udp = CreateNoInheritSocket(SOCK_DGRAM, IPPROTO_UDP);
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

  // 3) Loopback-scoped bidirectional mDNS socket (224.0.0.251:5353 on 127.0.0.1 only):
  //    coexists cleanly with Steam Link on LAN :5353 (never steals physical NIC unicast packets
  //    or broadcasts 127.0.0.1 records onto Wi-Fi/Ethernet), and falls back to 127.0.0.1:0 + QU
  //    unicast queries if another local app holds 127.0.0.1:5353 exclusively.
  mdnsBound_ = false;
  mdnsMulticast5353_ = false;
  NativeSocket mdns = CreateNoInheritSocket(SOCK_DGRAM, IPPROTO_UDP);
  if (mdns != kInvalidSock) {
    int reuse = 1;
    ::setsockopt(mdns, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&reuse), sizeof(reuse));
#if !defined(_WIN32) && defined(SO_REUSEPORT)
    ::setsockopt(mdns, SOL_SOCKET, SO_REUSEPORT, reinterpret_cast<const char*>(&reuse), sizeof(reuse));
#endif
#ifdef _WIN32
    // Winsock2 requires 4-byte DWORD for IP_MULTICAST_TTL / IP_MULTICAST_LOOP (1-byte fails with WSAEFAULT).
    DWORD ttl = 255;
    DWORD loop = 1;
#else
    unsigned char ttl = 255;
    unsigned char loop = 1;
#endif
    ::setsockopt(mdns, IPPROTO_IP, IP_MULTICAST_TTL, reinterpret_cast<const char*>(&ttl), sizeof(ttl));
    ::setsockopt(mdns, IPPROTO_IP, IP_MULTICAST_LOOP, reinterpret_cast<const char*>(&loop), sizeof(loop));

    in_addr loopIf{};
    loopIf.s_addr = htonl(INADDR_LOOPBACK);
    ::setsockopt(mdns, IPPROTO_IP, IP_MULTICAST_IF, reinterpret_cast<const char*>(&loopIf), sizeof(loopIf));
    SetNonBlocking(mdns);

    sockaddr_in mbind{};
    mbind.sin_family = AF_INET;
#ifdef _WIN32
    mbind.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
#else
    // Linux filters multicast 224.0.0.251 destination if sin_addr is 127.0.0.1; membership below stays loopback-only.
    mbind.sin_addr.s_addr = htonl(INADDR_ANY);
#endif
    mbind.sin_port = htons(5353);
    if (::bind(mdns, reinterpret_cast<sockaddr*>(&mbind), sizeof(mbind)) == 0) {
      mdnsBound_ = true;
      mdnsMulticast5353_ = true;
      ip_mreq mreq{};
      ::inet_pton(AF_INET, "224.0.0.251", &mreq.imr_multiaddr);
      mreq.imr_interface = loopIf;
      ::setsockopt(mdns, IPPROTO_IP, IP_ADD_MEMBERSHIP, reinterpret_cast<const char*>(&mreq), sizeof(mreq));
    } else {
      // Non-fatal fallback: bind ephemeral loopback port so QU unicast responses reach select().
      sockaddr_in eph{};
      eph.sin_family = AF_INET;
      eph.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
      eph.sin_port = 0;
      if (::bind(mdns, reinterpret_cast<sockaddr*>(&eph), sizeof(eph)) == 0) {
        mdnsBound_ = true;
        mdnsMulticast5353_ = false;
      }
    }

    if (mdnsBound_) {
      mdnsSock_ = static_cast<intptr_t>(mdns);
    } else {
      CloseNativeSock(mdns);
      mdnsSock_ = -1;
    }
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
  mdnsBound_ = false;
  mdnsMulticast5353_ = false;
  httpPort_.store(0, std::memory_order_relaxed);
  udpPort_.store(0, std::memory_order_relaxed);
  {
    std::lock_guard<std::mutex> lk(clientsMu_);
    discoveredClients_.clear();
  }
  clientsGen_.fetch_add(1, std::memory_order_release);
#ifdef _WIN32
  if (wsaStarted_) {
    ::WSACleanup();
    wsaStarted_ = false;
  }
#endif
}

void OscQueryServer::SendMdnsPacket(const std::vector<uint8_t>& pkt) {
  if (mdnsSock_ == -1 || !mdnsBound_ || pkt.empty()) return;

  sockaddr_in dst{};
  dst.sin_family = AF_INET;
  dst.sin_port = htons(5353);
  ::inet_pton(AF_INET, "224.0.0.251", &dst.sin_addr);

  in_addr ifLoop{};
  ifLoop.s_addr = htonl(INADDR_LOOPBACK);
  ::setsockopt(
      static_cast<NativeSocket>(mdnsSock_),
      IPPROTO_IP,
      IP_MULTICAST_IF,
      reinterpret_cast<const char*>(&ifLoop),
      sizeof(ifLoop));
  ::sendto(
      static_cast<NativeSocket>(mdnsSock_),
      reinterpret_cast<const char*>(pkt.data()),
      static_cast<int>(pkt.size()),
      0,
      reinterpret_cast<const sockaddr*>(&dst),
      sizeof(dst));
}

void OscQueryServer::SendMdnsAnnouncement(uint32_t ttlSec) {
  if (mdnsSock_ == -1 || !mdnsBound_) return;
  const int hp = httpPort_.load(std::memory_order_relaxed);
  const int up = udpPort_.load(std::memory_order_relaxed);
  if (hp <= 0 || up <= 0) return;

  // Advertise ONLY `_oscjson._tcp.local` (VRChat reads OSC_PORT from `/?HOST_INFO`).
  // Never advertise `_osc._udp.local` pointing to `udpPort_` (which accepts only `/avatar/change`
  // and would blackhole Steam Link's auto-discovered eye/face OSC stream).
  SendMdnsPacket(BuildMdnsServicePacket(
      "_oscjson._tcp.local", "XJBHouse-FaceTracking", "xjbhouse-ft.local", static_cast<uint16_t>(hp), ttlSec));
}

void OscQueryServer::SendMdnsDiscoveryQuery() {
  if (mdnsSock_ == -1 || !mdnsBound_) return;
  SendMdnsPacket(BuildMdnsPtrQuery("_oscjson._tcp.local", !mdnsMulticast5353_));
}

bool OscQueryServer::LoopbackHttpGet(
    uint16_t port,
    const char* path,
    int& outStatus,
    std::string& outBody) {
  outStatus = 0;
  outBody.clear();
  if (port == 0 || !path || stop_.load(std::memory_order_acquire)) return false;

  NativeSocket s = CreateNoInheritSocket(SOCK_STREAM, IPPROTO_TCP);
  if (s == kInvalidSock) return false;
#ifndef _WIN32
  if (s < 0 || s >= FD_SETSIZE) {
    CloseNativeSock(s);
    return false;
  }
#endif
  SetNonBlocking(s);

  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = htons(port);

  const int rc = ::connect(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr));
  if (rc != 0) {
    const auto connDeadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(300);
    bool connected = false;
    while (!stop_.load(std::memory_order_acquire) && std::chrono::steady_clock::now() < connDeadline) {
      fd_set wfds;
      FD_ZERO(&wfds);
      FD_SET(s, &wfds);
      timeval tv{0, 50000};
#ifdef _WIN32
      const int ready = ::select(0, nullptr, &wfds, nullptr, &tv);
#else
      const int ready = ::select(s + 1, nullptr, &wfds, nullptr, &tv);
#endif
      if (ready < 0) break;
      if (ready == 0) continue;
      int soErr = 0;
      socklen_t errLen = sizeof(soErr);
      if (::getsockopt(s, SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&soErr), &errLen) == 0 && soErr == 0) {
        connected = true;
      }
      break;
    }
    if (!connected) {
      CloseNativeSock(s);
      return false;
    }
  }

  std::ostringstream req;
  req << "GET " << path << " HTTP/1.0\r\n"
      << "Host: 127.0.0.1:" << port << "\r\n"
      << "Connection: close\r\n\r\n";
  const std::string reqStr = req.str();
  size_t sent = 0;
  const auto sendDeadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(300);
  while (sent < reqStr.size() && !stop_.load(std::memory_order_acquire) &&
         std::chrono::steady_clock::now() < sendDeadline) {
    fd_set wfds;
    FD_ZERO(&wfds);
    FD_SET(s, &wfds);
    timeval tv{0, 50000};
#ifdef _WIN32
    const int ready = ::select(0, nullptr, &wfds, nullptr, &tv);
#else
    const int ready = ::select(s + 1, nullptr, &wfds, nullptr, &tv);
#endif
    if (ready < 0) break;
    if (ready == 0) continue;
    const int n = ::send(s, reqStr.data() + sent, static_cast<int>(reqStr.size() - sent), 0);
    if (n <= 0) break;
    sent += static_cast<size_t>(n);
  }
  if (sent < reqStr.size()) {
    CloseNativeSock(s);
    return false;
  }

  std::string raw;
  raw.reserve(16384);
  char buf[4096];
  constexpr size_t kMaxResponseBytes = 512 * 1024;
  const auto recvDeadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(450);
  while (!stop_.load(std::memory_order_acquire) && std::chrono::steady_clock::now() < recvDeadline) {
    fd_set rfds;
    FD_ZERO(&rfds);
    FD_SET(s, &rfds);
    timeval tv{0, 50000};
#ifdef _WIN32
    const int ready = ::select(0, &rfds, nullptr, nullptr, &tv);
#else
    const int ready = ::select(s + 1, &rfds, nullptr, nullptr, &tv);
#endif
    if (ready < 0) break;
    if (ready == 0) continue;
    const int n = ::recv(s, buf, sizeof(buf), 0);
    if (n <= 0) break;
    if (raw.size() + static_cast<size_t>(n) > kMaxResponseBytes) {
      CloseNativeSock(s);
      return false;
    }
    raw.append(buf, static_cast<size_t>(n));
  }
  CloseNativeSock(s);

  const size_t headerEnd = raw.find("\r\n\r\n");
  if (headerEnd == std::string::npos) return false;
  const size_t sp1 = raw.find(' ');
  if (sp1 == std::string::npos || sp1 + 4 > headerEnd) return false;
  int code = 0;
  auto parsed = std::from_chars(raw.data() + sp1 + 1, raw.data() + sp1 + 4, code);
  if (parsed.ec != std::errc()) return false;
  outStatus = code;
  outBody = raw.substr(headerEnd + 4);
  return true;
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
  struct TrackedPeer {
    std::string serviceName;
    uint16_t httpPort = 0;
    uint16_t oscPort = 0;
    bool needsAvatarQuery = true;
    int64_t nextQueryAttemptMs = 0;
    int64_t expiresMs = 0;
    nlohmann::json avatarJson;
    bool hasAvatarJson = false;
  };

  std::map<std::string, TrackedPeer> peers;
  auto publishPeers = [&]() {
    std::vector<DiscoveredOscClient> out;
    out.reserve(peers.size());
    for (const auto& [name, p] : peers) {
      if (p.oscPort == 0) continue;
      DiscoveredOscClient c;
      c.serviceName = p.serviceName;
      c.httpPort = p.httpPort;
      c.oscPort = p.oscPort;
      c.avatarJson = p.avatarJson;
      c.hasAvatarJson = p.hasAvatarJson;
      out.push_back(std::move(c));
    }
    {
      std::lock_guard<std::mutex> lk(clientsMu_);
      discoveredClients_ = std::move(out);
    }
    clientsGen_.fetch_add(1, std::memory_order_release);
  };

  auto nowMsFn = []() -> int64_t {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
  };

  auto nextMdnsBroadcast = std::chrono::steady_clock::now();
  size_t mdnsBroadcastCount = 0;
  std::array<uint8_t, 4096> udpBuf{};
  std::vector<uint8_t> mdnsBuf(8192);

  while (!stop_.load(std::memory_order_acquire)) {
    const auto now = std::chrono::steady_clock::now();
    const int64_t nowMs = nowMsFn();
    if (now >= nextMdnsBroadcast) {
      SendMdnsAnnouncement(120);
      SendMdnsDiscoveryQuery();
      static constexpr int kBackoffSec[] = {2, 8, 20, 60};
      const int waitSec = peers.empty()
                              ? kBackoffSec[std::min<size_t>(mdnsBroadcastCount, 2u)]
                              : kBackoffSec[std::min<size_t>(mdnsBroadcastCount, 3u)];
      ++mdnsBroadcastCount;
      nextMdnsBroadcast = now + std::chrono::seconds(waitSec);
    }

    fd_set rfds;
    FD_ZERO(&rfds);
#ifndef _WIN32
    int maxFd = -1;
#endif
    bool tcpAdded = false;
    bool udpAdded = false;
    bool mdnsAdded = false;
    const NativeSocket tcp = static_cast<NativeSocket>(tcpSock_);
    const NativeSocket udp = static_cast<NativeSocket>(udpSock_);
    const NativeSocket mdns = static_cast<NativeSocket>(mdnsSock_);
    auto addFd = [&](NativeSocket s, bool& flag) {
      if (s == kInvalidSock) return;
#ifndef _WIN32
      if (s < 0 || s >= FD_SETSIZE) return;
      if (s > maxFd) maxFd = s;
#endif
      FD_SET(s, &rfds);
      flag = true;
    };
    addFd(tcp, tcpAdded);
    addFd(udp, udpAdded);
    if (mdnsBound_) addFd(mdns, mdnsAdded);

    if (!tcpAdded && !udpAdded && !mdnsAdded) {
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
    if (ready > 0) {
      if (tcpAdded && FD_ISSET(tcp, &rfds)) {
        NativeSocket client = ::accept(tcp, nullptr, nullptr);
        if (client != kInvalidSock) {
          PreventSocketInherit(client);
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
                refreshRequested_.store(true, std::memory_order_release);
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

      if (mdnsAdded && FD_ISSET(mdns, &rfds)) {
        bool peersChanged = false;
        for (int burst = 0; burst < 16; ++burst) {
          sockaddr_in peerAddr{};
          socklen_t peerLen = sizeof(peerAddr);
          const int n = ::recvfrom(
              mdns,
              reinterpret_cast<char*>(mdnsBuf.data()),
              static_cast<int>(mdnsBuf.size()),
              0,
              reinterpret_cast<sockaddr*>(&peerAddr),
              &peerLen);
          if (n < 12) break;
          // Loopback service only: ignore datagrams from external LAN peers.
          if ((ntohl(peerAddr.sin_addr.s_addr) >> 24) != 127u) continue;
          const size_t pktLen = static_cast<size_t>(n);
          if ((mdnsBuf[2] & 0x80u) == 0) {
            bool wantUnicast = false;
            if (MdnsQueryMatchesOurService(mdnsBuf.data(), pktLen, wantUnicast)) {
              const int hp = httpPort_.load(std::memory_order_relaxed);
              if (hp > 0) {
                if (wantUnicast || ntohs(peerAddr.sin_port) != 5353) {
                  auto reply = BuildMdnsServicePacket(
                      "_oscjson._tcp.local", "XJBHouse-FaceTracking", "xjbhouse-ft.local",
                      static_cast<uint16_t>(hp), 120);
                  if (ntohs(peerAddr.sin_port) != 5353) {
                    reply[0] = mdnsBuf[0];
                    reply[1] = mdnsBuf[1];
                  }
                  ::sendto(
                      mdns,
                      reinterpret_cast<const char*>(reply.data()),
                      static_cast<int>(reply.size()),
                      0,
                      reinterpret_cast<const sockaddr*>(&peerAddr),
                      sizeof(peerAddr));
                } else {
                  SendMdnsAnnouncement(120);
                }
              }
            }
          } else {
            // mDNS response: scan for SRV records of `VRChat-Client-*._oscjson._tcp.local`
            const uint16_t qdCount = ReadBE16(mdnsBuf.data() + 4);
            const uint32_t rrCount = static_cast<uint32_t>(ReadBE16(mdnsBuf.data() + 6)) +
                                     static_cast<uint32_t>(ReadBE16(mdnsBuf.data() + 8)) +
                                     static_cast<uint32_t>(ReadBE16(mdnsBuf.data() + 10));
            size_t pos = 12;
            std::string name;
            bool ok = true;
            for (uint16_t qi = 0; qi < qdCount; ++qi) {
              if (!ReadDnsName(mdnsBuf.data(), pktLen, pos, name) || pos + 4 > pktLen) {
                ok = false;
                break;
              }
              pos += 4;
            }
            for (uint32_t ri = 0; ok && ri < rrCount; ++ri) {
              if (!ReadDnsName(mdnsBuf.data(), pktLen, pos, name) || pos + 10 > pktLen) break;
              const uint16_t rrType = ReadBE16(mdnsBuf.data() + pos);
              const uint32_t rrTtl = ReadBE32(mdnsBuf.data() + pos + 4);
              const uint16_t rdLen = ReadBE16(mdnsBuf.data() + pos + 8);
              pos += 10;
              if (pos + rdLen > pktLen) break;
              if (rrType == 33 && rdLen >= 6 &&
                  StartsWithNoCaseAscii(name, "VRChat-Client-") &&
                  EndsWithNoCaseAscii(name, "._oscjson._tcp.local")) {
                const uint16_t srvPort = ReadBE16(mdnsBuf.data() + pos + 4);
                if (rrTtl == 0 || srvPort == 0) {
                  if (peers.erase(name) > 0) peersChanged = true;
                } else {
                  auto& entry = peers[name];
                  if (entry.serviceName.empty()) {
                    const size_t dot = name.find("._oscjson");
                    entry.serviceName = (dot != std::string::npos) ? name.substr(0, dot) : name;
                  }
                  if (entry.httpPort != srvPort) {
                    entry.httpPort = srvPort;
                    entry.oscPort = 0;
                    entry.needsAvatarQuery = true;
                    entry.nextQueryAttemptMs = 0;
                  }
                  entry.expiresMs = nowMs + static_cast<int64_t>(std::min<uint32_t>(rrTtl, 120u)) * 1000;
                }
              }
              pos += rdLen;
            }
          }
        }
        if (peersChanged) publishPeers();
      }
    }

    if (stop_.load(std::memory_order_acquire)) break;

    if (refreshRequested_.exchange(false, std::memory_order_acq_rel)) {
      for (auto& [k, p] : peers) {
        p.needsAvatarQuery = true;
        p.nextQueryAttemptMs = 0;
      }
      if (peers.empty()) {
        nextMdnsBroadcast = std::chrono::steady_clock::now();
      }
    }

    bool changed = false;
    for (auto it = peers.begin(); it != peers.end();) {
      if (nowMs >= it->second.expiresMs) {
        it = peers.erase(it);
        changed = true;
      } else {
        ++it;
      }
    }

    for (auto& [k, p] : peers) {
      if (stop_.load(std::memory_order_acquire)) break;
      if ((p.oscPort != 0 && !p.needsAvatarQuery) || nowMs < p.nextQueryAttemptMs) continue;
      p.nextQueryAttemptMs = nowMs + 2000;

      int status = 0;
      std::string body;
      if (p.oscPort == 0) {
        if (!LoopbackHttpGet(p.httpPort, "/?HOST_INFO", status, body) || status != 200) continue;
        uint16_t oscPort = 0;
        if (!ParseHostInfoOscPort(body, oscPort)) continue;
        p.oscPort = oscPort;
        changed = true;
      }
      if (p.needsAvatarQuery) {
        bool gotAvatar = LoopbackHttpGet(p.httpPort, "/avatar", status, body) && status == 200;
        if (!gotAvatar) {
          gotAvatar = LoopbackHttpGet(p.httpPort, "/", status, body) && status == 200;
        }
        if (gotAvatar) {
          auto parsed = nlohmann::json::parse(body, nullptr, false);
          if (!parsed.is_discarded() && parsed.is_object()) {
            p.avatarJson = std::move(parsed);
            p.hasAvatarJson = true;
            p.needsAvatarQuery = false;
            changed = true;
          }
        }
      }
    }

    if (changed) publishPeers();
  }

  // Send mDNS goodbye (TTL=0) on clean shutdown.
  if (mdnsSock_ != -1 && httpPort_.load(std::memory_order_relaxed) > 0) {
    SendMdnsAnnouncement(0);
  }
}

}  // namespace lh::face
