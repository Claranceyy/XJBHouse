#include "dongle.hpp"
#include "common/doorman_ota_slot.hpp"
#include "common/radio_image.hpp"
#include "doorman_versions.h"

#include <cmath>

#include <hidapi/hidapi.h>
#include <nlohmann/json.hpp>

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstring>

#include "common/dongle_bank.hpp"
#include "common/hidapi_lock.hpp"
#include "platform/firmware_access.hpp"
#include "common/doorman_channel_settings.hpp"
#include "device_config.hpp"
#include "doorman_dongle.hpp"

namespace openhouse::dongle {
namespace {
static_assert(lh::usb::kDoormanInterfaces == kInterfaces);
// Commands (doorman/dongle-fw/src/dongle.h, link.c)
constexpr uint8_t kInfo = 0x01, kBootloader = 0x10, kReset = 0x12, kClearCrash = 0x14, kLink = 0x20, kDown = 0x21,
                  kScan = 0x22, kStats = 0x23, kPair = 0x24, kSlotsCmd = 0x25, kForget = 0x26, kChannels = 0x27,
                  kCodec = 0x28, kLive = 0x29, kIdent = 0x2A, kTiming = 0x2D, kHopTuning = 0x30, kSetName = 0x34,
                  kGetName = 0x35, kHome = 0x36, kRepeaters = 0x3C, kSatStatus = 0x3D, kRelayStats = 0x3E, kRole = 0x3F;
constexpr size_t kNameMax = 59;  // what the dongle keeps (link.c DML_NAME_MAX)
constexpr uint8_t kKeep = 0xFF;   // 0x2D, 0x3F: read, change nothing

hid_device* H(void* p) { return static_cast<hid_device*>(p); }
uint32_t Rd32(const uint8_t* p) { uint32_t v; std::memcpy(&v, p, 4); return v; }

uint32_t ExpectedTargetBankAddress(const lh::doorman_boards::Board* board, int runningBank) {
  if (!board || !board->soc || board->indexRadio) return 0;
  if (runningBank != 1 && runningBank != 2) return 0;
  const bool is52833 = std::strcmp(board->soc, "nrf52833") == 0;
  const bool is52840 = std::strcmp(board->soc, "nrf52840") == 0;
  if (!is52833 && !is52840) return 0;
  uint32_t bankA = 0, bankB = 0;
  if (is52833) {
    bankA = board->softdevice ? 0x00032000u : 0x00010000u;
    bankB = board->softdevice ? 0x00048000u : 0x00030000u;
  } else {
    bankA = board->softdevice ? 0x00030000u : 0x00010000u;
    bankB = board->softdevice ? 0x0008E000u : 0x00070000u;
  }
  return runningBank == 1 ? bankB : bankA;
}

bool ValidateBankImageVectorTable(const std::vector<uint8_t>& image, uint32_t targetBank,
                                  const lh::doorman_boards::Board* board, std::string* error) {
  auto setError = [&](const std::string& msg) {
    if (error) *error = msg;
  };
  if (image.size() < 8) {
    setError("firmware image is too small for vector table");
    return false;
  }
  if (targetBank == 0 || (targetBank & 0xFFFu) != 0) {
    setError("invalid target bank address returned by dongle");
    return false;
  }
  const uint32_t initialSp = Rd32(image.data());
  const uint32_t resetWord = Rd32(image.data() + 4);
  if ((resetWord & 1u) == 0) {
    setError("firmware image Reset_Handler missing Thumb bit");
    return false;
  }
  const uint32_t resetAddr = resetWord & ~1u;
  const uint64_t imageBase = uint64_t(targetBank) + 0x1000u;
  const uint64_t imageEnd = imageBase + image.size();
  if (resetAddr < imageBase || resetAddr >= imageEnd) {
    char buf[192];
    std::snprintf(buf, sizeof buf,
                  "Reset_Handler (0x%08X) outside target bank 0x%08X image range [0x%08X, 0x%08X)",
                  resetAddr, targetBank, uint32_t(imageBase), uint32_t(imageEnd));
    setError(buf);
    return false;
  }
  const bool is52833 = board && board->soc && std::strcmp(board->soc, "nrf52833") == 0;
  const bool is52840 = board && board->soc && std::strcmp(board->soc, "nrf52840") == 0;
  if (!is52833 && !is52840) {
    setError("unknown target board SoC for bank update");
    return false;
  }
  const uint32_t ramMin = 0x20000400u;
  const uint32_t ramMax = is52833 ? 0x20020000u : 0x20040000u;
  if (initialSp < ramMin || initialSp > ramMax || (initialSp & 3u) != 0) {
    char buf[160];
    std::snprintf(buf, sizeof buf,
                  "initial SP (0x%08X) outside %s SRAM [0x%08X, 0x%08X]",
                  initialSp, board->soc, ramMin, ramMax);
    setError(buf);
    return false;
  }
  return true;
}

std::string Hex(const uint8_t* p, int n) {
  static const char* d = "0123456789abcdef";
  std::string s;
  for (int i = n - 1; i >= 0; --i) { s += d[p[i] >> 4]; s += d[p[i] & 15]; }   // as the dongle prints it
  return s;
}

void Push(std::deque<float>& h, float v) {
  h.push_back(v);
  while (h.size() > size_t(kHistory)) h.pop_front();
}

std::string JsonString(const nlohmann::json& j, const char* key) {
  const auto it = j.find(key);
  return it != j.end() && it->is_string() ? it->get<std::string>() : std::string();
}

// A model name for the UI, from the device's config.
std::string ModelName(const nlohmann::json& j) {
  const std::string model = JsonString(j, "model_number");
  if (!model.empty()) return model;
  const std::string render = JsonString(j, "render_model");
  if (render.find("tracker_vive_1_0") != std::string::npos) return "Vive Tracker 1.0";
  if (render.find("tracker") != std::string::npos) return "Tracker";
  const std::string cls = JsonString(j, "device_class");
  return cls.empty() ? "Lighthouse device" : cls;
}

uint16_t PolicyMaskForSerial(const lh::DoormanChannelPolicy& policy, const std::string& serial) {
  const auto it = policy.dongles.find(serial);
  if (it != policy.dongles.end()) {
    if (it->second.mode == lh::DoormanChannelPolicy::Mode::Whitelist &&
        lh::doorman_channels::Popcount16(it->second.mask) >= lh::doorman_channels::kMinHomeChannels) {
      return it->second.mask;
    }
    if (it->second.mode == lh::DoormanChannelPolicy::Mode::Blacklist) {
      const uint16_t m = uint16_t(0xFFFFu & ~it->second.mask);
      if (lh::doorman_channels::Popcount16(m) >= lh::doorman_channels::kMinHomeChannels) {
        return m;
      }
    }
  }
  const uint16_t g = uint16_t(0xFFFFu & ~policy.globalBlacklist);
  return lh::doorman_channels::Popcount16(g) >= lh::doorman_channels::kMinHomeChannels ? g : uint16_t(0xFFFF);
}

std::array<uint8_t, 4> EncodeHopTuningArgs(const lh::DoormanChannelPolicy::HopTuning& tuning) {
  const uint8_t flags = uint8_t(0x80u | (tuning.lowerQuartile ? 1u : 0u) | (tuning.lockManual ? 2u : 0u));
  return {
      uint8_t(std::clamp<int>(tuning.badPct, 2, 25)),
      tuning.minOn == 0 ? uint8_t(0xFF) : uint8_t(std::clamp<int>(tuning.minOn, 3, kHops)),
      uint8_t(std::clamp<int>(tuning.everywherePct, 10, 50)),
      flags,
  };
}

void ParseHopTuningReply(DongleState& st, const uint8_t* d) {
  st.hopTuning.badPct = d[0];
  st.hopTuning.minOn = d[1];
  st.hopTuning.everywherePct = d[2];
  st.hopTuning.lowerQuartile = (d[3] & 1u) != 0;
  st.hopTuning.lockManual = (d[3] & 2u) != 0;
  st.haveHopTuning = true;
  if (!st.xjbFlashSupported) {
    st.hopTuningSaved = true;
    st.savedHopTuning = st.hopTuning;
  } else {
    st.hopTuningSaved = (st.hopTuning == st.savedHopTuning);
  }
}

void ApplyXjbRfFlashReply(DongleState& st, const uint8_t* d) {
  st.xjbExtension = d[0];
  st.wiredArmed = d[0] >= 3 && d[12] != 0;
  st.wiredRounds = d[0] >= 3 ? Rd32(d + 13) : 0;
  st.xjbFlashSupported = (d[0] >= 1);
  if (!st.xjbFlashSupported) return;
  const uint16_t saved = uint16_t(d[2] | (d[3] << 8));
  st.savedHomeMask = lh::doorman_channels::Popcount16(saved) >= lh::doorman_channels::kMinHomeChannels
      ? saved
      : uint16_t(0xFFFF);
  st.haveSavedHome = true;
  if (d[4] >= 2 && d[4] <= 25 && d[6] >= 10 && d[6] <= 50) {
    st.savedHopTuning.badPct = d[4];
    st.savedHopTuning.minOn = d[5];
    st.savedHopTuning.everywherePct = d[6];
    st.savedHopTuning.lowerQuartile = (d[7] & 1u) != 0;
    st.savedHopTuning.lockManual = (d[7] & 2u) != 0;
    if (!st.haveHopTuning) {
      st.hopTuning = st.savedHopTuning;
      st.haveHopTuning = true;
    }
  }
  st.hopTuningSaved = (d[1] & XJB_RF_F_TUNING_MATCH) != 0;
  st.homeMask = uint16_t(d[8] | (d[9] << 8));
  st.channelMask = uint16_t(d[10] | (d[11] << 8));
  st.haveHome = true;
}
}  // namespace

double Now() { return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

// ---------------------------------------------------------------------------------------------
Dongle::Dongle(std::array<std::string, kInterfaces> paths, std::string serial, bool streamCapture, ControlLockOwner controls)
    : controlOwner_(controls), paths_(std::move(paths)),
      serial_(std::move(serial)),
      streamCapture_(streamCapture),
      autoIdentify_(streamCapture) {
  state_.serial = serial_;
  state_.path = paths_[0];
  packSeq_.fill(-1);
  thread_ = std::thread([this] { Run(); });
}

Dongle::~Dongle() {
  stop_ = true;
  if (thread_.joinable()) thread_.join();
  DrainActions("接收器后台会话已停止");
}

DongleState Dongle::Snapshot() const {
  std::lock_guard lock(mutex_);
  DongleState copy = state_;
  if (copy.pairing && copy.pairUntil > 0 && Now() >= copy.pairUntil) {
    copy.pairing = false;
    copy.pairUntil = 0;
  }
  return copy;
}

void Dongle::Queue(std::function<void()> action, Done done, bool takesFlashLock) {
  if (controlOwner_ == ControlLockOwner::Worker && !takesFlashLock) {
    action = [this, action = std::move(action), done] {
      lh::platform::FirmwareFlashLock control;
      if (!control.TryAcquire()) {
        if (done) done(false, "接收器正在维护中");
        else Note("接收器正在维护中", true);
        return;
      }
      action();
    };
  }
  {
    std::lock_guard lock(actionMutex_);
    if (!queueClosed_ && !stop_.load() && alive_.load()) {
      actions_.push_back(QueuedAction{std::move(action), std::move(done)});
      return;
    }
  }
  if (done) done(false, "接收器未处于活动状态");
}

void Dongle::DrainActions(const char* reason) {
  std::deque<QueuedAction> pending;
  {
    std::lock_guard lock(actionMutex_);
    queueClosed_ = true;
    pending.swap(actions_);
  }
  for (auto& item : pending) {
    if (item.done) item.done(false, reason);
  }
}

void Dongle::SetNickname(int slot, const std::string& name) {
  std::lock_guard lock(mutex_);
  if (slot >= 0 && slot < kSlots) state_.slots[slot].nickname = name;
}

void Dongle::SetName(int slot, std::string name, Done done) {
  if (slot < 0 || slot >= kSlots) {
    if (done) done(false, "invalid slot index");
    return;
  }
  // Cut to what the dongle keeps, on a character boundary (UTF-8).
  if (name.size() > kNameMax) {
    size_t n = kNameMax;
    while (n > 0 && (uint8_t(name[n]) & 0xC0) == 0x80) --n;
    name.resize(n);
  }
  Queue([=, this] {
    uint8_t a[2 + kNameMax] = {uint8_t(slot), uint8_t(name.size())};
    std::memcpy(a + 2, name.data(), name.size());
    Reply r;
    const bool ok = Command(kSetName, a, 2 + name.size(), &r) && r.status == 0;
    if (ok) { std::lock_guard lock(mutex_); state_.slots[size_t(slot)].nickname = name; }
    if (done) done(ok, ok ? "Name saved on the dongle" : "the dongle didn't take the name");
  }, done);
}

void Dongle::SetKnown(const std::string& pairId, const Identity& id) {
  std::lock_guard lock(mutex_);
  for (auto& [k, v] : known_)
    if (k == pairId) { v = id; return; }
  known_.emplace_back(pairId, id);
}

bool Dongle::OpenControl() {
  if (paths_[0].empty()) return false;
  devs_[0] = lh::HidOpenPathLocked(paths_[0].c_str());
  if (!devs_[0]) return false;
  hid_set_nonblocking(H(devs_[0]), 1);
  dev0_ = devs_[0];
  return true;
}

void Dongle::OpenNextStream() {
  while (nextStreamToOpen_ < kInterfaces && paths_[size_t(nextStreamToOpen_)].empty()) ++nextStreamToOpen_;
  if (nextStreamToOpen_ >= kInterfaces || stop_) return;
  const int i = nextStreamToOpen_++;
  devs_[i] = lh::HidOpenPathLocked(paths_[size_t(i)].c_str());
  if (devs_[i]) hid_set_nonblocking(H(devs_[i]), 1);
}

void Dongle::CloseStreams() {
  for (int i = 1; i < kInterfaces; ++i) {
    if (devs_[i]) {
      hid_close(H(devs_[i]));
      devs_[i] = nullptr;
    }
  }
  nextStreamToOpen_ = 1;
}

void Dongle::Close() {
  for (auto& d : devs_) { if (d) hid_close(H(d)); d = nullptr; }
  dev0_ = nullptr;
  nextStreamToOpen_ = 1;
}

// One command and its reply; stream reports read meanwhile are handled as they come.
bool Dongle::Command(uint8_t cmd, const uint8_t* args, size_t n, Reply* reply, int timeoutMs) {
  if (!dev0_ || stop_) return false;
  seq_ = uint8_t(0x80 | (seq_ + 1));   // 128..255: the driver uses 1..127 (it sees our replies too)
  const uint8_t seq = seq_;
  uint8_t out[65] = {0, cmd, seq};
  if (n > 62 || (n && !args)) return false;
  if (n) std::memcpy(out + 3, args, n);
  if (hid_write(H(dev0_), out, sizeof out) < 0) { alive_ = false; return false; }
  const double until = Now() + timeoutMs / 1000.0;
  uint8_t r[64];
  while (Now() < until && !stop_) {
    const int got = hid_read_timeout(H(dev0_), r, sizeof r, 5);
    if (got < 0) { alive_ = false; return false; }
    for (int i = 1; i < kInterfaces; ++i)
      if (devs_[i]) for (int k = 0; k < 16; ++k) {
        uint8_t q[64];
        const int m = hid_read(H(devs_[i]), q, sizeof q);
        if (m <= 0) break;
        OnReport(q, m);
      }
    if (got == 0) continue;
    if (got == sizeof(r) && r[0] == cmd && r[1] == seq) {
      if (reply) { reply->status = r[2]; std::memcpy(reply->data.data(), r + 3, 61); }
      return r[2] == 0;
    }
    OnReport(r, got);
  }
  return false;
}

void Dongle::ReadPending(int timeoutMs) {
  uint8_t r[64];
  for (int pass = 0; pass < 200; ++pass) {
    bool any = false;
    for (void* d : devs_) {
      if (!d) continue;
      const int n = pass == 0 && d == dev0_ ? hid_read_timeout(H(d), r, sizeof r, timeoutMs) : hid_read(H(d), r, sizeof r);
      if (n < 0) { alive_ = false; return; }
      if (n > 0) { OnReport(r, n); any = true; }
    }
    if (!any) return;
  }
}

void Dongle::OnReport(const uint8_t* r, int n) {
  if (n >= 5 && r[0] == 0x82 && r[1] < kSlots) {
    // Packed (cmd 0x37, which the driver and tools turn on for the whole dongle): [len][frame] items back to
    // back across reports. A seq gap loses what was being put together; reading starts again at an item.
    const int slot = r[1], len = std::min<int>(r[2], n - 5), seq = r[3], first = r[4];
    auto& buf = frag_[slot];
    int from = 0;
    if (packSeq_[slot] != seq) {
      buf.clear();
      if (first == 0xFF || first > len) { packSeq_[slot] = -1; return; }
      from = first;
    }
    packSeq_[slot] = (seq + 1) & 0xFF;
    buf.insert(buf.end(), r + 5 + from, r + 5 + len);
    size_t i = 0;
    while (i < buf.size() && i + 1 + buf[i] <= buf.size()) {
      if (!buf[i]) { buf.clear(); packSeq_[slot] = -1; return; }
      OnFrame(slot, buf.data() + i + 1, buf[i]);
      i += 1 + buf[i];
    }
    buf.erase(buf.begin(), buf.begin() + long(i));
    return;
  }
  if (n < 3 || (r[0] != 0x80 && r[0] != 0x81) || r[1] >= kSlots) return;
  const int slot = r[1], len = std::min<int>(r[2], n - 3);
  const uint8_t* body = r + 3;
  auto& frag = frag_[slot];
  if (r[0] == 0x81) {
    frag.insert(frag.end(), body, body + len);
    if (!frag.empty() && frag.size() >= size_t(frag[0]) + 1) {
      if (frag[0]) OnFrame(slot, frag.data() + 1, frag[0]);
      frag.clear();
    }
    return;
  }
  frag.clear();
  for (int i = 0; i < len && i + 1 + body[i] <= len; i += 1 + body[i]) {
    if (!body[i]) break;
    OnFrame(slot, body + i + 1, body[i]);
  }
}

void Dongle::OnFrame(int slot, const uint8_t* f, int n) {
  if (!f || n <= 0) return;
  const auto takeBattery = [&](uint8_t raw) {
    const int pct = int(raw & 0x7Fu);
    const bool chg = (raw & 0x80u) != 0;
    if ((pct == 0 && !chg) || pct > 100) return;
    std::lock_guard lock(mutex_);
    state_.slots[size_t(slot)].battery = pct;
    state_.slots[size_t(slot)].charging = chg;
  };
  auto& c = counters_[slot];
  switch (f[0]) {
    case 'p': c.imu++; break;
    case 'q': case 's': c.light++; break;
    case 'Q': case 'n': case 't': c.input++; break;
    case 'V':
      c.input++;
      // Watchman v3 status report (wired type 0x0400, byte 2.. carried from f[1..]; battery at wired [14] = f[13]).
      if (n >= 14 && f[1] == 0x04) takeBattery(f[13]);
      break;
    case 'B':
      if (n >= 2) takeBattery(f[1]);
      break;
    case 'H':
      if (n >= 6 && f[1] == 1) {
        char serial[16];
        std::snprintf(serial, sizeof serial, "LHR-%08X", unsigned(Rd32(f + 2)));
        std::lock_guard lock(mutex_);
        auto& s = state_.slots[size_t(slot)];
        if (s.id.serial != serial) { s.id.serial = serial; s.id.source = "firmware"; }
      }
      break;
    case 'P':
      if (slot == waitSlot_ && !waitDone_) { waitReply_.assign(f + 1, f + n); waitDone_ = true; }
      break;
    case 0xF0: {   // the radio's own updater
      if (n < 3) break;
      const std::vector<uint8_t> fr(f, f + n);
      if (f[1] == 'X' && n >= 6) {
        std::lock_guard lock(mutex_);
        state_.slots[slot].radio = Rd32(f + 2);
      }
      if (slot == airSlot_ && !airDone_ && char(f[1]) == airSub_ && (!airWant_ || airWant_(fr))) { airReply_ = fr; airDone_ = true; }
      break;
    }
    default: break;
  }
}

// A feature report read through the radio: [P][id] down, the device answers [P][data].
bool Dongle::FeatureRead(int slot, uint8_t* data, size_t size) {
  const uint8_t args[4] = {uint8_t(slot), 2, 'P', data[0]};
  waitSlot_ = slot;
  waitDone_ = false;
  if (!Command(kDown, args, sizeof args, nullptr)) { waitSlot_ = -1; return false; }
  const double until = Now() + 0.5;
  while (!waitDone_ && Now() < until && alive_ && !stop_) ReadPending(5);
  waitSlot_ = -1;
  if (!waitDone_) return false;
  const size_t n = std::min(size - 1, waitReply_.size());
  std::memcpy(data + 1, waitReply_.data(), n);
  return true;
}

void Dongle::Ident(int slot) {
  // our firmware: its 'H' identity, kept by the dongle
  Reply r;
  const uint8_t a = uint8_t(slot);
  if (Command(kIdent, &a, 1, &r) && r.data[0] == 'H' && r.data[1] == 1) {
    char serial[16];
    std::snprintf(serial, sizeof serial, "LHR-%08X", unsigned(Rd32(r.data.data() + 2)));
    std::lock_guard lock(mutex_);
    auto& s = state_.slots[slot];
    if (s.id.serial != serial) { s.id.serial = serial; s.id.source = "firmware"; }
  }
}

void Dongle::Poll(double now) {
  const bool passive = !streamCapture_.load(std::memory_order_relaxed) && !diagActive_;
  if (passive) {
    wasPassive_ = true;
    // SteamVR's driver_lighthouse.dll owns iface 0 (which shares a single 64B reply[64] buffer
    // and Slot 0 / Slot 5 stream frames). Read firmware/board/XJB-ext metadata ONCE per
    // connection for update badges, then stay completely silent on iface 0 while SteamVR runs.
    bool haveBasic = false;
    {
      std::lock_guard lock(mutex_);
      if (state_.pairing && state_.pairUntil > 0 && now >= state_.pairUntil) {
        state_.pairing = false;
        state_.pairUntil = 0;
      }
      haveBasic = state_.firmware > 0 && state_.xjbFlashProbed;
    }
    if (haveBasic || now < nextSlow_) return;
    nextSlow_ = now + 5.0;
    Reply r;
    int fwNow = 0;
    if (Command(kInfo, nullptr, 0, &r) && std::memcmp(r.data.data(), "OHDG", 4) == 0) {
      const uint8_t* d = r.data.data();
      std::lock_guard lock(mutex_);
      state_.firmware = d[4] | d[5] << 8;
      state_.ReadBoardInfo(r.data);
      state_.slotCount = d[60] >= 1 && d[60] <= kSlots ? d[60] : 8;
      fwNow = state_.firmware;
    }
    if (fwNow >= DML_DONGLE_MIN && !xjbFlashProbed_) {
      const uint8_t sub = XJB_RF_SUB_GET;
      Reply xr;
      Command(XJB_CMD_RF_FLASH, &sub, 1, &xr);
      if (xr.status >= 0) {
        std::lock_guard lock(mutex_);
        if (xr.status == 0 && xr.data[0] >= 1) {
          ApplyXjbRfFlashReply(state_, xr.data.data());
        } else {
          state_.xjbExtension = 0;
          state_.xjbFlashSupported = false;
          state_.haveSavedHome = false;
        }
        state_.xjbFlashProbed = true;
        xjbFlashProbed_ = true;
      }
    } else if (fwNow > 0 && !xjbFlashProbed_) {
      std::lock_guard lock(mutex_);
      state_.xjbExtension = 0;
      state_.xjbFlashSupported = false;
      state_.xjbFlashProbed = true;
      state_.haveSavedHome = false;
      xjbFlashProbed_ = true;
    }
    return;
  }
  if (wasPassive_) {
    wasPassive_ = false;
    nextLive_ = nextSlow_ = nextStats_ = nextRepeater_ = 0;
  }
  Reply r;
  if (now >= nextLive_) {
    nextLive_ = now + 0.25;
    for (int first = 0; first < kSlots; first += 6) {   // 6 slots per reply
      const uint8_t arg = uint8_t(first);
      if (!Command(kLive, &arg, 1, &r)) continue;
      std::lock_guard lock(mutex_);
      for (int i = first; i < kSlots && i < first + 6; ++i) {
        const uint8_t* e = r.data.data() + (i - first) * 10;
        auto& s = state_.slots[i];
        s.used = e[0] & 1;
        const bool wasActive = s.active;
        s.active = (e[0] & 2) != 0;
        // Turned on again: it's asked who it is again. Its tries may have run out while it was on before
        // (the driver running, a weak link), and the slot stayed unnamed until the dongle was replugged.
        if (s.active && !wasActive && s.id.serial.empty()) { identTried_[i] = 0; configTried_[i] = 0; configNext_[i] = 0; }
        if (!s.active) { s.radio = 0; s.battery = -1; s.charging = false; radioTries_[size_t(i)] = 0; }   // asked again when it's back
        s.rssiMin = -int(e[4]);  // min/max are magnitudes: the strongest is the smallest
        s.rssiMax = -int(e[3]);
        // Signal strength differs by several dB from channel to channel (the link hops every
        // cycle), so a single reading jumps around: show an average over all channels instead.
        // The dongle's min/max cover every poll since the last read (all channels), the device's
        // value is one reading (from the previous poll).
        if (!s.active) {
          s.rssiDongle = s.rssiDevice = 0;
          rssiAvgD_[i] = rssiAvgT_[i] = 0;
        } else {
          const double d = e[3] && e[4] ? (double(e[3]) + double(e[4])) / 2 : double(e[1]);
          rssiAvgD_[i] = rssiAvgD_[i] ? rssiAvgD_[i] * 0.7 + d * 0.3 : d;
          rssiAvgT_[i] = rssiAvgT_[i] ? rssiAvgT_[i] * 0.8 + double(e[2]) * 0.2 : double(e[2]);
          s.rssiDongle = -int(std::lround(rssiAvgD_[i]));
          s.rssiDevice = -int(std::lround(rssiAvgT_[i]));
        }
        s.msSinceResponse = Rd32(e + 6);
        state_.currentChannel = e[5];
      }
    }
  }
  if (now >= nextSlow_) {
    nextSlow_ = now + 1.0;
    {
      const uint8_t keep = 0xFF;   // read only: leaves the adaptive timing as it is
      if (Command(kTiming, &keep, 1, &r) && r.data.size() >= 42) TakeTiming(r.data.data(), now);
    }
    if (Command(kInfo, nullptr, 0, &r) && std::memcmp(r.data.data(), "OHDG", 4) == 0) {
      const uint8_t* d = r.data.data();
      std::lock_guard lock(mutex_);
      state_.firmware = d[4] | d[5] << 8;
      state_.ReadBoardInfo(r.data);
      state_.slotCount = d[60] >= 1 && d[60] <= kSlots ? d[60] : 8;
      state_.watchdog = d[7];
      state_.resetReason = Rd32(d + 12);
      state_.uptimeMs = Rd32(d + 16);
      // Uptime went back: it restarted under our handle (a reset normally re-enumerates it, and the
      // manager makes a new Dongle): its timing mode is back to the default, so restore the pinned one.
      if (lastUptimeMs_ > 0 && state_.uptimeMs < lastUptimeMs_) {
        appliedSettingsBoot_ = false;
        legacyApplyTries_ = 0;
        xjbFlashProbed_ = false;
        state_.xjbFlashProbed = false;
      }
      lastUptimeMs_ = state_.uptimeMs;
      if (lastUptime_ > 2000 && state_.uptimeMs < lastUptime_ - 2000) {   // no u32 wrap near 49 days
        applyPending_ = true;
        applyTries_ = 0;
        nextTiming_ = 0;
        rep_.have = false;   // its counters restarted too
        state_.haveTiming = false;
        probed_ = false;
        appliedSettingsBoot_ = false;
        legacyApplyTries_ = 0;
        xjbFlashProbed_ = false;
        state_.xjbFlashProbed = false;
      }
      lastUptime_ = state_.uptimeMs;
      state_.crashCount = Rd32(d + 28);
      state_.crashType = Rd32(d + 32);
      state_.crashPc = Rd32(d + 36);
    }
    for (int first = 0; first < kSlots; first += 6) {   // 6 slots per reply
      const uint8_t arg = uint8_t(first);
      if (!Command(kSlotsCmd, &arg, 1, &r)) continue;
      std::lock_guard lock(mutex_);
      for (int i = first; i < kSlots && i < first + 6; ++i) {
        auto& s = state_.slots[i];
        const uint8_t* e = r.data.data() + (i - first) * 10;
        const std::string id = e[0] ? Hex(e + 2, 8) : std::string();
        if (id != s.pairId) { s.pairId = id; s.id = {}; s.battery = -1; s.charging = false; s.nickname.clear(); s.nameRead = false; identTried_[i] = 0; configTried_[i] = 0; configNext_[i] = 0; }
        if (!id.empty() && s.id.serial.empty())
          for (const auto& [k, v] : known_)
            if (k == id) s.id = v;
      }
      const uint8_t p = r.data[60];
      state_.pairing = p & 1;
      state_.pairTarget = state_.pairing && (p >> 1) ? (p >> 1) - 1 : -1;
      if (!state_.pairing) state_.pairUntil = 0;
    }
    int fwNow = 0;
    { std::lock_guard lock(mutex_); fwNow = state_.firmware; }
    if (fwNow >= 0x002C && Command(0x38, nullptr, 0, &r)) {   // the radios it remembers: [n][u32 per slot]
      std::lock_guard lock(mutex_);
      for (int k = 0; k < std::min<int>(r.data[0], kSlots) && 1 + 4 * k + 4 <= 61; ++k) state_.slots[size_t(k)].storedRadio = Rd32(r.data.data() + 1 + 4 * k);
    }
    for (int i = 0; i < kSlots; ++i) {   // each device's radio version, once it's on (answered in OnFrame)
      bool ask = false;
      {
        std::lock_guard lock(mutex_);
        ask = state_.slots[size_t(i)].active && !state_.slots[size_t(i)].radio;
      }
      if (!ask || radioTries_[size_t(i)] >= 5 || now - radioAskT_[size_t(i)] < 3) continue;
      radioAskT_[size_t(i)] = now;
      ++radioTries_[size_t(i)];
      const uint8_t args[4] = {uint8_t(i), 2, 0xF0, 'X'};
      Command(kDown, args, sizeof args, nullptr);
    }
    // Probe XJBHouse tail extension (cmd 0xE0) once per connection/reset, or refresh if supported.
    bool xjbFlashNow = false;
    { std::lock_guard lock(mutex_); xjbFlashNow = state_.xjbFlashSupported; }
    if (fwNow >= DML_DONGLE_MIN && (!xjbFlashProbed_ || xjbFlashNow)) {
      const uint8_t sub = XJB_RF_SUB_GET;
      Reply xr;
      Command(XJB_CMD_RF_FLASH, &sub, 1, &xr);
      if (xr.status >= 0) {
        std::lock_guard lock(mutex_);
        if (xr.status == 0 && xr.data[0] >= 1) {
          ApplyXjbRfFlashReply(state_, xr.data.data());
        } else {
          state_.xjbExtension = 0;
          state_.xjbFlashSupported = false;
          state_.haveSavedHome = false;
        }
        state_.xjbFlashProbed = true;
        xjbFlashNow = state_.xjbFlashSupported;
        xjbFlashProbed_ = true;
      }
    } else if (fwNow > 0 && fwNow < DML_DONGLE_MIN && !xjbFlashProbed_) {
      std::lock_guard lock(mutex_);
      state_.xjbExtension = 0;
      state_.xjbFlashSupported = false;
      state_.xjbFlashProbed = true;
      state_.haveSavedHome = false;
      xjbFlashProbed_ = true;
    }
    // Dongles without XJB 0xE0 flash persistence (legacy or stock upstream fw): re-apply local policy once on boot.
    if (fwNow > 0 && xjbFlashProbed_ && !xjbFlashNow && !appliedSettingsBoot_) {
      const auto policy = lh::doorman_channels::LoadPolicyFromSettings();
      const uint16_t wantMask = PolicyMaskForSerial(policy, serial_);
      const auto& wantTuning = policy.tuning;
      bool allOk = true;
      if (wantMask != 0xFFFF && fwNow >= 0x002F &&
          (fwNow >= 0x0030 || lh::doorman_channels::Popcount16(wantMask) >= 8)) {
        const uint8_t a[2] = {uint8_t(wantMask), uint8_t(wantMask >> 8)};
        if (!Command(kHome, a, 2, &r) || r.status != 0) allOk = false;
      }
      if (wantTuning != lh::DoormanChannelPolicy::HopTuning{} && fwNow >= 0x0034) {
        const auto a = EncodeHopTuningArgs(wantTuning);
        if (!Command(kHopTuning, a.data(), a.size(), &r) || r.status != 0) allOk = false;
      }
      if (allOk || ++legacyApplyTries_ >= 3) {
        appliedSettingsBoot_ = true;
      }
    }
    if (fwNow >= 0x002F) {
      const uint8_t rd[2] = {0, 0};
      if (Command(kHome, rd, 2, &r) && r.status == 0) {
        std::lock_guard lock(mutex_);
        state_.homeMask = uint16_t(r.data[0] | (r.data[1] << 8));
        state_.haveHome = true;
        if (!state_.xjbFlashSupported) {
          state_.haveSavedHome = false;
          state_.savedHomeMask = state_.homeMask;
        }
      }
    }
    if (Command(kChannels, nullptr, 0, &r)) {
      std::lock_guard lock(mutex_);
      state_.channelMask = uint16_t(r.data[0] | r.data[1] << 8);
      for (int k = 0; k < kHops; ++k) { state_.hopChannel[k] = r.data[2 + k]; state_.hopLoss[k] = r.data[18 + k]; }
      state_.joinsHeard = Rd32(r.data.data() + 34);
      state_.netBase = Rd32(r.data.data() + 38);
      const uint16_t homeNow = state_.haveHome ? state_.homeMask : 0xFFFFu;
      int autoDropNow = 0;
      for (int k = 0; k < kHops; ++k)
        if (((homeNow >> k) & 1) && !((state_.channelMask >> k) & 1)) ++autoDropNow;
      state_.hopAutoDropNow = autoDropNow;
      bool anyActive = false;
      for (const auto& s : state_.slots) anyActive |= s.active;
      if (anyActive) {
        chHistory_.push_back({state_.channelMask, state_.hopLoss});
        while (chHistory_.size() > 60) chHistory_.pop_front();
        state_.hopLossSamples = int(chHistory_.size());
        for (int k = 0; k < kHops; ++k) {
          uint32_t sum = 0;
          uint16_t cnt = 0;
          uint8_t peak = 0;
          for (const auto& sample : chHistory_) {
            if (!((sample.mask >> k) & 1)) continue;
            sum += sample.loss[size_t(k)];
            if (sample.loss[size_t(k)] > peak) peak = sample.loss[size_t(k)];
            ++cnt;
          }
          state_.hopLossCount[size_t(k)] = cnt;
          state_.hopLossAvg[size_t(k)] = cnt ? float(sum) / float(cnt) : 0.f;
          state_.hopLossPeak[size_t(k)] = peak;

          const bool inHomeNow = ((homeNow >> k) & 1) != 0;
          const bool wasInHome = havePrevChannelMask_ && (((prevHomeMask_ >> k) & 1) != 0);
          const bool onNow = ((state_.channelMask >> k) & 1) != 0;
          const bool wasOn = havePrevChannelMask_ && (((prevChannelMask_ >> k) & 1) != 0);
          if (inHomeNow && !onNow) {
            if (state_.hopAutoDropSec[size_t(k)] < 0xFFFFu) ++state_.hopAutoDropSec[size_t(k)];
            if (wasInHome && wasOn) {
              if (state_.hopAutoDropCount[size_t(k)] < 0xFFFFu) ++state_.hopAutoDropCount[size_t(k)];
              ++state_.hopAutoDropTotalEvents;
            }
          }
        }
        if (diagActive_) {
          ++diagLossTicks_;
          state_.diag.lossTicks = diagLossTicks_;
          for (int k = 0; k < kHops; ++k) {
            const bool inHomeNow = ((homeNow >> k) & 1) != 0;
            const bool wasInHome = havePrevChannelMask_ && (((prevHomeMask_ >> k) & 1) != 0);
            const bool onNow = ((state_.channelMask >> k) & 1) != 0;
            const bool wasOn = havePrevChannelMask_ && (((prevChannelMask_ >> k) & 1) != 0);
            if (onNow) {
              diagLossSum_[size_t(k)] += state_.hopLoss[size_t(k)];
              if (diagLossCount_[size_t(k)] < 0xFFFFu) ++diagLossCount_[size_t(k)];
              if (state_.hopLoss[size_t(k)] > diagLossPeak_[size_t(k)]) diagLossPeak_[size_t(k)] = state_.hopLoss[size_t(k)];
            }
            if (inHomeNow && !onNow) {
              if (diagAutoDropSec_[size_t(k)] < 0xFFFFu) ++diagAutoDropSec_[size_t(k)];
              if (wasInHome && wasOn && diagAutoDropCount_[size_t(k)] < 0xFFFFu) ++diagAutoDropCount_[size_t(k)];
            }
            state_.diag.lossCount[size_t(k)] = diagLossCount_[size_t(k)];
            state_.diag.lossAvg[size_t(k)] =
                diagLossCount_[size_t(k)] ? float(diagLossSum_[size_t(k)]) / float(diagLossCount_[size_t(k)]) : 0.f;
            state_.diag.lossPeak[size_t(k)] = diagLossPeak_[size_t(k)];
            state_.diag.autoDropCount[size_t(k)] = diagAutoDropCount_[size_t(k)];
            state_.diag.autoDropSec[size_t(k)] = diagAutoDropSec_[size_t(k)];
          }
        }
        prevChannelMask_ = state_.channelMask;
        prevHomeMask_ = homeNow;
        havePrevChannelMask_ = true;
      } else {
        havePrevChannelMask_ = false;
      }
    }
    if (fwNow >= 0x0034) {
      const uint8_t rd[4] = {0, 0, 0, 0};
      if (Command(kHopTuning, rd, 4, &r) && r.status == 0) {
        std::lock_guard lock(mutex_);
        ParseHopTuningReply(state_, r.data.data());
      }
    }
    if (!probed_) ProbeFeatures();
    const uint8_t keep = 0xFF;
    if (Command(kLink, &keep, 1, &r)) { std::lock_guard lock(mutex_); state_.linkOn = r.data[0]; }
    // names, kept on the dongle (0x0025+): every paired slot's, once a second
    bool names = false;
    { std::lock_guard lock(mutex_); names = state_.firmware >= 0x0025; state_.names = names; }
    for (int i = 0; names && i < kSlots; ++i) {
      { std::lock_guard lock(mutex_); if (state_.slots[i].pairId.empty()) continue; }
      const uint8_t a = uint8_t(i);
      if (!Command(kGetName, &a, 1, &r) || r.status != 0) continue;
      const size_t n = std::min<size_t>(r.data[0], kNameMax);
      std::lock_guard lock(mutex_);
      state_.slots[i].nickname.assign(reinterpret_cast<const char*>(r.data.data() + 1), n);
      state_.slots[i].nameRead = true;
    }
    // identities: 'H' from our firmware, tried a few times per slot as it joins
    for (int i = 0; i < kSlots; ++i) {
      bool want;
      {
        std::lock_guard lock(mutex_);
        const auto& s = state_.slots[i];
        want = s.active && s.id.serial.empty() && identTried_[i] < 3;
      }
      if (want) { identTried_[i]++; Ident(i); }
      // No 'H' (HTC's and Valve's main firmware don't send it): read the device's config for its
      // serial and model, unless the driver is running (it names devices and reads them itself).
      bool read;
      {
        std::lock_guard lock(mutex_);
        const auto& s = state_.slots[i];
        read = autoIdentify_ && s.active && s.id.serial.empty() && identTried_[i] >= 1 && configTried_[i] < 3 &&
               now >= configNext_[i];
      }
      if (read) {
        configTried_[i]++;
        configNext_[i] = now + 10;
        Identify(i, nullptr);
      }
    }
    // totals for the header
    std::lock_guard lock(mutex_);
    state_.joined = state_.paired = 0;
    state_.kBytesPerSec = 0;
    for (const auto& s : state_.slots) {
      state_.paired += s.used;
      state_.joined += s.active;
      if (s.active) state_.kBytesPerSec += s.kBytesPerSec;
    }
  }
  PollTiming(now);
  PollRepeater(now);
  if (now >= nextStats_) {  // every paired slot's counters once a second, all together
    nextStats_ = now + 1.0;
    for (int slot = 0; slot < kSlots; ++slot) {
      bool want = false;
      {
        std::lock_guard lock(mutex_);
        const auto& s = state_.slots[slot];
        want = diagActive_ && diagMode_ == DiagMode::RfOnly ? s.active : s.used;
      }
      if (want) PollStats(slot, now);
    }
  }
}

void Dongle::PollStats(int slot, double now) {
  Reply r, c;
  const uint8_t a = uint8_t(slot);
  if (!Command(kStats, &a, 1, &r)) return;
  const bool codec = Command(kCodec, &a, 1, &c);
  uint32_t v[15];
  std::memcpy(v, r.data.data(), sizeof v);
  auto& k = counters_[slot];
  std::lock_guard lock(mutex_);
  auto& s = state_.slots[slot];
  if (k.have && now > k.t) {
    const double dt = now - k.t;
    const auto rate = [&](int i) { return double(v[i] - k.v[i]) / dt; };
    s.pollsPerSec = rate(0);
    const uint32_t polls = v[0] - k.v[0], ok = v[1] - k.v[1];
    s.lossPercent = polls ? 100.0 * (1.0 - double(std::min(ok, polls)) / polls) : -1;
    s.crcPerSec = rate(2);
    s.timeoutsPerSec = rate(3);
    s.dupPerSec = rate(4);
    s.framesPerSec = rate(5);
    s.kBytesPerSec = rate(6) / 1000;
    s.dropsPerSec = rate(7);
    s.resendsPerSec = rate(9);
    if (codec) {
      s.airKBytesPerSec = double(Rd32(c.data.data()) - k.air) / dt / 1000;
      s.deviceDropsPerSec = double(uint16_t(Rd32(c.data.data() + 12) - k.devDrops)) / dt;
      s.deviceReplyDropsPerSec = double(uint16_t(Rd32(c.data.data() + 16) - k.devReplyDrops)) / dt;
    }
    s.imuHz = double(k.imu - k.imu0) / dt;
    s.lightPerSec = double(k.light - k.light0) / dt;
    s.inputPerSec = double(k.input - k.input0) / dt;
    if (!s.active) s.pollsPerSec = s.framesPerSec = s.kBytesPerSec = s.airKBytesPerSec = s.imuHz = s.lightPerSec = 0;
    Push(s.lossHistory, s.active ? float(std::max(0.0, s.lossPercent)) : 0.f);
    Push(s.rssiHistory, s.active ? float(s.rssiDongle) : -100.f);
    Push(s.kbpsHistory, float(s.kBytesPerSec));
  }
  s.deviceMissed = int(v[12]);
  s.deviceCrc = int(v[13]);
  s.frames = v[5];
  s.drops = v[7];
  k.have = true;
  k.t = now;
  std::memcpy(k.v, v, sizeof v);
  if (codec) {
    k.air = Rd32(c.data.data());
    k.devDrops = uint16_t(Rd32(c.data.data() + 12));
    k.devReplyDrops = uint16_t(Rd32(c.data.data() + 16));
  }
  k.imu0 = k.imu; k.light0 = k.light; k.input0 = k.input;
}

// ---- timing mode (0x2D) and repeaters (0x3C-0x3F) ----
// 0x2D is read with the other slow reads every second, and every 0.5 s for up to 10 s after this app set a
// mode. A pinned mode is written once at connect / after a reset (never to a dongle in the repeater role).
// Commands go through Command() (seq 128..255); a failed read is tried again at its next time.

void Dongle::Note(const std::string& text, bool error) {
  std::lock_guard lock(mutex_);
  state_.timingNote = text;
  state_.timingNoteError = error;
  state_.timingNotes++;
}

bool Dongle::ReadTiming(uint8_t mode, double now) {
  Reply r;
  if (!Command(kTiming, &mode, 1, &r)) return false;
  TakeTiming(r.data.data(), now);
  return true;
}

// A 0x2D reply: the link timing, answer sizing, and (firmware with timing modes) the mode.
void Dongle::TakeTiming(const uint8_t* d, double now) {
  std::lock_guard lock(mutex_);
  state_.haveTiming = true;
  state_.timingTime = now;
  state_.cycleUs = Rd32(d);
  state_.slotUs = Rd32(d + 4);
  state_.exAvgUs = Rd32(d + 12);
  state_.exMaxUs = Rd32(d + 16);
  state_.answerBytes = d[21];
  const bool sizing = state_.firmware >= 0x0028;
  state_.normalAnswerBytes = sizing ? d[32] : 0;
  state_.saturationPercent = sizing ? d[30] : -1;
  state_.largeAnswers = sizing && d[31];
  for (int i = 0; i < kSlots; ++i) state_.slots[i].saturationPercent = sizing ? d[34 + i] : -1;
  if (!state_.extras) return;
  state_.modeRequested = d[20];
  state_.modeNow = d[44];
  // confirmed; or someone else (another tool) has asked for another mode since
  if (state_.modeTarget >= 0 && (state_.modeNow == state_.modeTarget || state_.modeRequested != state_.modeTarget)) state_.modeTarget = -1;
}

// Firmware without timing modes and repeaters answers 0x3F with status 1 (unknown command).
void Dongle::ProbeFeatures() {
  Reply r;
  Command(kRole, &kKeep, 1, &r);
  if (r.status < 0) return;   // no answer: ask again next time
  probed_ = true;
  std::lock_guard lock(mutex_);
  state_.extras = r.status == 0;
}

void Dongle::PollTiming(double now) {
  bool extras, haveRole, repeater;
  {
    std::lock_guard lock(mutex_);
    extras = state_.extras;
    haveRole = state_.haveRole;
    repeater = state_.haveRole && (state_.role == 1 || state_.roleRunning == 1);
  }
  if (!extras) return;
  if (now < confirmUntil_ && now >= nextTiming_) {   // after a mode change: every 0.5 s until it's in effect
    nextTiming_ = now + 0.5;
    if (ReadTiming(kKeep, now)) {
      std::lock_guard lock(mutex_);
      if (state_.modeTarget < 0) confirmUntil_ = 0;
    }
  }
  // Connected, or back from a reset: the dongle runs mode 3; write the pinned mode once. A mode set later by
  // another tool is left alone. A repeater follows its main's cycle: the pin waits until it's a normal dongle
  // again (and for the first role read).
  if (repeater) {
    applyTries_ = 0;
    wasRepeater_ = true;
  } else if (wasRepeater_ && haveRole) {
    wasRepeater_ = false;
    applyPending_ = true;
  }
  if (!applyPending_ || keepMode_ == -2 || !haveRole || repeater) return;
  const int keep = keepMode_;
  if (!TimingModeOffered(keep)) { applyPending_ = false; return; }
  const std::string who = ShortSerial(serial_);
  if (ReadTiming(uint8_t(keep), now)) {   // (the reply's mode in effect is still the one before)
    applyPending_ = false;
    bool changed;
    {
      std::lock_guard lock(mutex_);
      changed = state_.modeNow != keep;
      state_.modeTarget = changed ? keep : -1;
    }
    confirmUntil_ = now + 10;
    nextTiming_ = now + 0.5;
    if (changed) Note(who + ": pinned mode " + std::to_string(keep) + " restored", false);
  } else if (++applyTries_ >= 3) {
    applyPending_ = false;
    Note(who + ": pinned mode not restored. No answer from dongle.", true);
  }
}

// Every second: 0x3F (role), then on a main 0x3E pages 0 and 1, on a repeater 0x3D pages 0 and 1. Totals only.
void Dongle::PollRepeater(double now) {
  bool fw;
  { std::lock_guard lock(mutex_); fw = state_.extras; }
  if (!fw || now < nextRepeater_) return;
  nextRepeater_ = now + 1.0;
  Reply r;
  if (!Command(kRole, &kKeep, 1, &r)) return;
  const int role = r.data[0], running = r.data[11];
  {
    std::lock_guard lock(mutex_);
    state_.haveRole = true;
    state_.autoRepeater = role == 0 && running == 1;
    state_.role = state_.autoRepeater ? 1 : role;   // the UI treats it as the repeater it is now
    state_.roleRunning = running;
    if (!state_.autoRepeater) {   // (one on its own: its main and id come with 0x3D)
      state_.satId = r.data[1] < kMaxRepeaters ? r.data[1] : 0;   // the UI shifts by it
      state_.mainBase = Rd32(r.data.data() + 2);
    }
    state_.netBase = Rd32(r.data.data() + 6);
    state_.satMask = r.data[10];
    state_.repeaterEnabled = r.data[12] != 0;
  }
  RepCounters c;
  c.t = now;
  c.running = running;
  // no rates over a role change: the other role's counters aren't these
  const double dt = rep_.have && rep_.running == running ? now - rep_.t : 0;
  const auto rate = [&](uint32_t a, uint32_t b) { return dt > 0 ? double(a - b) / dt : 0.0; };
  if (running == 0) {   // a main: what its repeaters bring
    const uint8_t p0[2] = {0, 0}, p1[2] = {1, 0}, p2[2] = {1, 4};
    Reply a, b0, b1;
    if (!Command(kRelayStats, p0, 2, &a) || !Command(kRelayStats, p1, 2, &b0) || !Command(kRelayStats, p2, 2, &b1)) return;
    for (int k = 0; k < kMaxRepeaters; ++k)
      for (int j = 0; j < 3; ++j) c.sat[k][j] = Rd32(a.data.data() + 1 + 16 * k + 4 * j);   // asked, SREPs, taken
    const auto entry = [&](int i) { return (i < 6 ? b0 : b1).data.data() + 1 + 9 * (i < 6 ? i : i - 4); };   // 0-5, 4-9
    for (int i = 0; i < kSlots; ++i) {
      const uint8_t* e = entry(i);
      for (int j = 0; j < 2; ++j) c.slot[i][j] = Rd32(e + 4 * j);   // relayed, taken
    }
    Reply z;
    const bool fw32 = a.data[38] != 0 || a.data[52] != 0 || a.data[53] != 0;   // (older firmware leaves these 0)
    const uint8_t p3[2] = {2, 0};
    const bool haveAuto = (a.data[38] & 3) && Command(kRelayStats, p3, 2, &z);
    std::lock_guard lock(mutex_);
    state_.reserveUs = a.data[34] | a.data[35] << 8;
    state_.relaying = a.data[36] == 1;
    state_.uselessFor = fw32 ? a.data[37] : 0;
    state_.autoMask = a.data[38] & 3;
    state_.autoSeen = uint8_t((state_.autoSeen | state_.autoMask) & ~(state_.satMask & ~state_.autoMask));
    for (int k = 0; k < kMaxRepeaters; ++k) {
      auto& x = state_.autoReps[k];
      if (!(state_.autoMask >> k & 1)) { x = {}; continue; }
      x.heardRssi = fw32 && a.data[52 + k] ? -int(a.data[52 + k]) : 0;
      if (!haveAuto) continue;
      const uint8_t* e = z.data.data() + 1 + 20 * k;   // base, id x8, board, fw x2, -dBm of the main, LED state, ...
      char b[9];
      std::snprintf(b, sizeof b, "%08X", unsigned(Rd32(e + 4)));
      x.serial = Rd32(e + 4) ? b : "";
      char full[17];
      std::snprintf(full, sizeof full, "%08X%08X", unsigned(Rd32(e + 4)), unsigned(Rd32(e + 8)));
      x.hardwareId = x.serial.empty() ? "" : full;
      x.board = e[12]; x.firmware = e[13] | e[14] << 8; x.state = e[16]; x.hearsMainRssi = e[15] ? -int(e[15]) : 0;
    }
    for (int k = 0; k < kMaxRepeaters; ++k) {
      auto& s = state_.relaySats[k];
      s.msSinceSrep = Rd32(a.data.data() + 1 + 16 * k + 12);
      s.asksPerSec = rate(c.sat[k][0], rep_.sat[k][0]);
      s.srepsPerSec = rate(c.sat[k][1], rep_.sat[k][1]);
      s.acceptedPerSec = rate(c.sat[k][2], rep_.sat[k][2]);
    }
    for (int i = 0; i < kSlots; ++i) {
      const uint8_t rssi = entry(i)[8];
      state_.relaySatRssi[i] = rssi ? -int(rssi) : 0;
      state_.relayRelayedPerSec[i] = rate(c.slot[i][0], rep_.slot[i][0]);
      state_.relayAcceptedPerSec[i] = rate(c.slot[i][1], rep_.slot[i][1]);
    }
  } else {              // a repeater on USB: its own view
    const uint8_t p0 = 0, p1 = 1;
    Reply a, b;
    if (!Command(kSatStatus, &p0, 1, &a) || !Command(kSatStatus, &p1, 1, &b)) return;
    const uint8_t* d = a.data.data();
    c.me[0] = Rd32(d + 4); c.me[1] = Rd32(d + 8); c.me[2] = Rd32(d + 12);
    for (int i = 0; i < kSlots; ++i) c.heard[i] = Rd32(b.data.data() + 1 + 4 * i);
    std::lock_guard lock(mutex_);
    state_.satSynced = d[1];
    state_.satState = state_.firmware >= 0x0032 ? d[30] : -1;
    if (Rd32(d + 17)) { state_.mainBase = Rd32(d + 17); state_.satId = d[2] < kMaxRepeaters ? d[2] : 0; }   // the main it chose itself
    state_.satChannel = d[3];
    state_.satMainRssi = d[16] ? -int(d[16]) : 0;
    for (int i = 0; i < kSlots; ++i) state_.satHeardRssi[i] = b.data[41 + i] ? -int(b.data[41 + i]) : 0;
    state_.satCyclesPerSec = rate(c.me[0], rep_.me[0]);
    state_.satNeedsPerSec = rate(c.me[1], rep_.me[1]);
    state_.satSrepsPerSec = rate(c.me[2], rep_.me[2]);
    for (int i = 0; i < kSlots; ++i) state_.satHeardPerSec[i] = rate(c.heard[i], rep_.heard[i]);
  }
  c.have = true;
  rep_ = c;
}

void Dongle::SetRole(int role, int satId, uint32_t mainBase, Done done) {
  Queue([=, this] {
    uint8_t a[6] = {uint8_t(role), uint8_t(satId)};
    std::memcpy(a + 2, &mainBase, 4);
    Reply r;
    if (!Command(kRole, a, sizeof a, &r)) { if (done) done(false, "the dongle refused the role"); return; }
    {
      std::lock_guard lock(mutex_);
      const int stored = r.data[0];
      const int running = r.data[11];
      state_.haveRole = true;
      state_.autoRepeater = stored == 0 && running == 1;
      state_.role = state_.autoRepeater ? 1 : stored;
      state_.roleRunning = running;
      state_.satId = r.data[1] < kMaxRepeaters ? r.data[1] : 0;
      state_.mainBase = Rd32(r.data.data() + 2);
      state_.netBase = Rd32(r.data.data() + 6);
      state_.satMask = r.data[10];
      if (state_.firmware >= 0x0035) {
        state_.repeaterEnabled = r.data[12] != 0;
      }
    }
    rep_.have = false;
    nextRepeater_ = (role == 0 && r.data[11] == 1) ? (Now() + 0.40) : 0;
    if (done) done(true, role ? "Now a repeater (id " + std::to_string(satId) + ")" : "Back to a normal dongle");
  }, done);
}

std::vector<uint8_t> Dongle::RepeaterCommand(int satId, const std::vector<uint8_t>& inner, double timeout) {
  uint8_t args[61] = {uint8_t(satId), uint8_t(inner.size())};
  if (inner.size() > 58) return {};
  std::memcpy(args + 2, inner.data(), inner.size());
  Reply r;
  if (!Command(0x43, args, 2 + inner.size(), &r)) return {};
  const uint8_t seq = r.data[1];
  const double until = Now() + timeout;
  const uint8_t read = 0xFF;
  while (Now() < until && alive_ && !stop_) {
    ReadPending(3);
    if (Command(0x43, &read, 1, &r) && r.data[0] == 2 && r.data[1] == seq) {
      const int n = r.data[2];
      std::vector<uint8_t> out(r.data.begin() + 3, r.data.begin() + 3 + std::min(n, 58));
      if (n > 58) {   // the rest: a second read from byte 58 (one read carries 58)
        const uint8_t more[2] = {0xFF, 58};
        if (!Command(0x43, more, 2, &r) || r.data[1] != seq) return {};
        out.insert(out.end(), r.data.begin() + 3, r.data.begin() + 3 + std::min(n - 58, 58));
      }
      return out;
    }
  }
  return {};
}

void Dongle::RepeaterBankUpdate(int satId, std::function<std::vector<uint8_t>(int, bool, int)> image,
                                std::function<void(float)> progress, Done done, lh::platform::OfflineFlash::Permit permit,
                                std::string expectedId, int expectedBoard, uint16_t targetVersion) {
  Queue([=, this]() mutable {
    // A queued action owns a real reservation, even if its caller stops polling.
    std::string reason;
    if (!permit) permit = lh::platform::OfflineFlash::Reserve(&reason);
    auto finish = [&](bool ok, const std::string& msg) {
      permit.reset();
      if (done) done(ok, msg);
    };
    if (!permit) return finish(false, reason);
    if (lh::platform::OfflineRuntimeRunning()) return finish(false, "追踪服务或刷写工具已启动，已中止写入");
    auto fail = [&](const std::string& why) { finish(false, why); };
    // its info: board [3+57], softdevice build [3+6], running bank [3+59]
    auto info = RepeaterCommand(satId, {0x01, 0x80}, 3);
    if (info.size() < 3 + 60 || info[2] != 0 || std::memcmp(info.data() + 3, "OHDG", 4) != 0) return fail("the repeater didn't answer (update its firmware by cable once)");
    const int repBoardId = int(info[3 + 57]);
    const bool repSoftDevice = info[3 + 6] != 0;
    const int repRunningBank = int(info[3 + 59]);
    const auto* repBoard = lh::doorman_boards::FindExact(repBoardId, repSoftDevice);
    const uint32_t hi = Rd32(info.data() + 3 + 24), lo = Rd32(info.data() + 3 + 20);
    auto sameRoute = [&] {
      if (expectedId.empty()) return true;
      Reply page;
      const uint8_t query[] = {2, 0};
      if (!Command(kRelayStats, query, sizeof query, &page) || page.status != 0) return false;
      const auto* entry = page.data.data() + 1 + satId * 20;
      return Rd32(entry + 4) == hi && Rd32(entry + 8) == lo;
    };
    if (!expectedId.empty()) {
      char fullId[17];
      std::snprintf(fullId, sizeof fullId, "%08X%08X", unsigned(hi), unsigned(lo));
      if (expectedId != fullId || (!hi && !lo) || expectedBoard != repBoardId ||
          (repRunningBank != 1 && repRunningBank != 2) || !repBoard || repBoard->indexRadio || !sameRoute())
        return fail("中继器绑定、板型或分区已变化");
      if ((info[7] | info[8] << 8) >= targetVersion) return finish(true, "current");
    }
    if (!repBoard) return fail("unsupported repeater board or SoftDevice variant");
    std::vector<uint8_t> img = image(repBoardId, repSoftDevice, repRunningBank);
    if (img.size() < 1024) return fail("its firmware is missing next to the app");
    img.resize((img.size() + 3) & ~size_t(3), 0xFF);
    const uint32_t expectedTargetBank = ExpectedTargetBankAddress(repBoard, repRunningBank);
    std::string vecErr;
    if (expectedTargetBank != 0 && !ValidateBankImageVectorTable(img, expectedTargetBank, repBoard, &vecErr)) {
      return fail("镜像向量表与目标中继器分区不匹配，已中止写入（未擦除闪存）: " + vecErr);
    }
    const uint32_t size = uint32_t(img.size()), crc = lh::dongle_bank::Crc32(img);
    std::vector<uint8_t> begin = {lh::dongle_bank::kBegin, 0x81};
    for (int b = 0; b < 4; ++b) begin.push_back(uint8_t(size >> (8 * b)));
    for (int b = 0; b < 4; ++b) begin.push_back(uint8_t(crc >> (8 * b)));
    // it erases first, its radio stopped for seconds: it comes back and answers then
    if (!sameRoute()) return fail("中继器归属已变化，已中止写入");
    if (!lh::platform::CanStartOfflineWrite(&reason)) return fail(reason);
    auto r = RepeaterCommand(satId, begin, 30);
    if (r.size() < 3 || r[2] != 0) return fail("the repeater didn't start the update");
    if (r.size() < 7) return fail("repeater bank begin reply missing target bank address");
    const uint32_t targetBank = Rd32(r.data() + 3);
    if (!ValidateBankImageVectorTable(img, targetBank, repBoard, &vecErr)) {
      return fail("镜像向量表与目标中继器分区不匹配，已中止写入（原固件分区未受影响）: " + vecErr);
    }
    constexpr uint32_t kChunk = 48;   // [0x41][seq][offset u32][n][n bytes] fits a relayed command
    for (uint32_t off = 0; off < size; off += kChunk) {
      const uint8_t n = uint8_t(std::min(kChunk, size - off));
      std::vector<uint8_t> w = {lh::dongle_bank::kWrite, uint8_t(0x80 | (off / kChunk & 0x7F))};
      for (int b = 0; b < 4; ++b) w.push_back(uint8_t(off >> (8 * b)));
      w.push_back(n);
      w.insert(w.end(), img.begin() + off, img.begin() + off + n);
      bool ok = false;
      for (int attempt = 0; attempt < 5 && !ok; ++attempt) {   // the same bytes again: harmless
        if (!sameRoute()) return fail("中继器归属已变化，已中止写入");
        r = RepeaterCommand(satId, w, 2);
        ok = r.size() >= 3 && r[2] == 0;
      }
      if (!ok) return fail("sending failed at byte " + std::to_string(off) + " (weak signal?); it keeps its firmware");
      if (progress) progress(float(off + n) / float(size));
    }
    if (!sameRoute()) return fail("中继器归属已变化，已中止提交");
    r = RepeaterCommand(satId, {lh::dongle_bank::kCommit, 0x82}, 5);
    if (r.size() < 3 || r[2] != 0) return fail("the new firmware didn't check out; it keeps its firmware");
    if (!expectedId.empty()) {
      const double deadline = Now() + 12;
      do {
        std::this_thread::sleep_for(std::chrono::milliseconds(200));
        auto check = RepeaterCommand(satId, {0x01, 0x80}, 1);
        if (check.size() >= 63 && check[2] == 0 && std::memcmp(check.data() + 3, "OHDG", 4) == 0 &&
            Rd32(check.data() + 27) == hi && Rd32(check.data() + 23) == lo && check[60] == repBoardId &&
            (check[7] | check[8] << 8) == targetVersion && check[62] != repRunningBank && sameRoute())
          return finish(true, "verified");
      } while (alive_ && !stop_ && Now() < deadline);
      return fail("中继器已提交固件，未确认原设备重启后的版本");
    }
    finish(true, "Done: the repeater restarts with the new firmware");
  }, done, /*takesFlashLock=*/true);
}

void Dongle::SetRepeaterMode(bool on, Done done) {
  Queue([=, this] {
    const uint8_t a = on ? 1 : 0;
    Reply r;
    if (!Command(0x31, &a, 1, &r)) { if (done) done(false, "the dongle refused it (update its firmware)"); return; }
    {
      std::lock_guard lock(mutex_);
      state_.repeaterEnabled = r.data[0] != 0;
      if (!state_.repeaterEnabled) {
        state_.autoRepeater = false;
        state_.role = 0;
        state_.roleRunning = 0;
        state_.satSynced = false;
      }
      // Wait past the firmware's 300 ms SBYE exit window when disabling repeater mode so
      // PollRepeater doesn't read a transient role_run=1 and bounce state_.role back to repeater.
      nextRepeater_ = !state_.repeaterEnabled ? (Now() + 0.45) : 0;
    }
    if (done) done(true, on ? "Repeater mode on" : "Repeater mode off");
  }, done);
}

void Dongle::SetRepeaters(uint8_t mask, bool save, Done done) {
  Queue([=, this] {
    Reply r;
    const uint8_t a[2] = {mask, uint8_t(save ? 1 : 0)};
    if (!Command(kRepeaters, a, 2, &r)) { if (done) done(false, "the dongle refused"); return; }
    { std::lock_guard lock(mutex_); state_.satMask = r.data[0]; }
    nextRepeater_ = 0;
    if (done) done(true, mask ? "Repeater use on" : "Repeater use off");
  }, done);
}

void Dongle::Run() {
  try {
    if (!OpenControl()) {
      {
        std::lock_guard lock(mutex_);
        state_.error = "can't open it (in use, or no permission: see the udev rule in the README)";
      }
      alive_ = false;
      DrainActions("接收器后台会话已停止");
      return;
    }
    { std::lock_guard lock(mutex_); state_.open = true; }
    while (!stop_ && alive_) {
      QueuedAction action;
      {
        std::lock_guard lock(actionMutex_);
        if (!actions_.empty()) {
          action = std::move(actions_.front());
          actions_.pop_front();
        }
      }
      if (action.run) {
        try {
          action.run();
        } catch (const std::exception& e) {
          if (action.done) {
            try { action.done(false, e.what()); } catch (...) {}
          }
        } catch (...) {
          if (action.done) {
            try { action.done(false, "接收器指令异常中止"); } catch (...) {}
          }
        }
      }
      if (stop_ || !alive_) break;
      const double now = Now();
      Poll(now);
      PollDiag(now);
      const bool captureStreams = streamCapture_.load(std::memory_order_relaxed);
      if (captureStreams) {
        if (nextStreamToOpen_ < kInterfaces && !stop_) OpenNextStream();
      } else if (nextStreamToOpen_ > 1) {
        CloseStreams();
      }
      ReadPending(captureStreams || diagActive_ ? 5 : 20);
    }
    if (diagActive_) FinishDiag(Now());
  } catch (const std::exception& e) {
    alive_ = false;
    try {
      std::lock_guard lock(mutex_);
      state_.error = e.what();
    } catch (...) {}
  } catch (...) {
    alive_ = false;
  }
  Close();
  {
    std::lock_guard lock(mutex_);
    state_.open = false;
  }
  DrainActions("接收器后台会话已停止");
}

// ---- actions ----

void Dongle::Pair(int seconds, int slot, Done done) {
  Queue([=, this] {
    const uint8_t a[2] = {uint8_t(std::clamp(seconds, 0, 255)), uint8_t(slot >= 0 && slot < kSlots ? slot + 1 : 0)};
    Reply r;
    const bool ok = Command(kPair, a, 2, &r);
    if (ok) {
      std::lock_guard lock(mutex_);
      state_.pairing = seconds > 0;
      state_.pairTarget = seconds > 0 && slot >= 0 && state_.firmware >= 4 ? slot : -1;
      state_.pairUntil = seconds > 0 ? Now() + seconds : 0;
    }
    if (done) {
      if (!ok) done(false, "the dongle didn't answer");
      else if (slot >= 0 && state_.firmware < 4) done(true, "Pairing (this dongle firmware pairs into the first free slot: update it to choose)");
      else done(true, slot >= 0 ? "Pairing into slot " + std::to_string(slot) : "Pairing into the first free slot");
    }
  }, done);
}

void Dongle::CheckWiredBindings(std::vector<std::string>& ids, Done done) {
  Queue([this, &ids, done] {
    Reply reply;
    const uint8_t get = XJB_RF_SUB_GET;
    if (!Command(XJB_CMD_RF_FLASH, &get, 1, &reply) || reply.data[0] < 3)
      return done(false, "有线中继需要两根支持扩展 v3 的接收器");
    if (!reply.data[17]) return done(false, "接收器无线电忙或已手动绑定无线中继，请先解除后重试");
    const int slots = reply.data[18];
    if (slots < 1 || slots > kSlots) return done(false, "接收器返回了无效的槽位数");
    for (uint8_t first = 0; first < slots; first += 6) {
      if (!Command(kSlotsCmd, &first, 1, &reply)) return done(false, "读取接收器绑定列表失败，请刷新重试");
      if (reply.data[60] & 1) return done(false, "请先结束配对，再启用有线中继");
      for (int i = 0; i < 6 && first + i < slots; ++i) {
        const uint8_t* entry = reply.data.data() + 10 * i;
        if (entry[0]) ids.push_back(Hex(entry + 2, 8));
      }
    }
    done(true, {});
  }, done);
}

void Dongle::StopPairing(Done done) {
  Queue([=, this] {
    const uint8_t a[2] = {0, 0};
    const bool ok = Command(kPair, a, 2, nullptr);
    if (ok) { std::lock_guard lock(mutex_); state_.pairing = false; state_.pairUntil = 0; }
    if (done) done(ok, ok ? "Pairing stopped" : "the dongle didn't answer");
  }, done);
}

void Dongle::Forget(int slot, Done done, const std::string& expectedPairId) {
  Queue([=, this] {
    if (!expectedPairId.empty()) {
      // The worker may have been paused throughout the flash. Read the actual
      // pairing page here, immediately before forgetting, not the UI snapshot.
      if (slot < 0 || slot >= kSlots) return done(false, "invalid slot index");
      const uint8_t first = uint8_t(slot / 6 * 6);
      Reply reply;
      if (!Command(kSlotsCmd, &first, 1, &reply) || (reply.data[60] & 1))
        return done(false, "无法确认接收器槽位，已保留配对。");
      const uint8_t* entry = reply.data.data() + 10 * (slot - first);
      if (!entry[0] || Hex(entry + 2, 8) != expectedPairId)
        return done(false, "接收器槽位已变化，已保留配对。");
    }
    const uint8_t a = slot < 0 ? 0xFF : uint8_t(slot);
    const bool ok = Command(kForget, &a, 1, nullptr);
    if (done) done(ok, ok ? (slot < 0 ? "Every slot unpaired" : "Slot " + std::to_string(slot) + " unpaired") : "the dongle didn't answer");
  }, done);
}

void Dongle::PowerOff(int slot, Done done, std::string expectedPairId) {
  if (slot < 0 || slot >= kSlots) {
    if (done) done(false, "invalid slot index");
    return;
  }
  Queue([=, this] {
    if (!expectedPairId.empty()) {
      const uint8_t first = uint8_t(slot / 6 * 6);
      Reply reply;
      if (!Command(kSlotsCmd, &first, 1, &reply) || (reply.data[60] & 1)) {
        if (done) done(false, "无法确认接收器槽位，已取消关机");
        return;
      }
      const uint8_t* entry = reply.data.data() + 10 * (slot - first);
      if (!entry[0] || Hex(entry + 2, 8) != expectedPairId) {
        if (done) done(false, "接收器绑定已变化，已取消关机");
        return;
      }
    }
    const uint8_t a[2 + 7] = {uint8_t(slot), 7, 'P', 0x9f, 4, 'o', 'f', 'f', '!'};
    const bool ok = Command(kDown, a, sizeof a, nullptr);
    if (done) done(ok, ok ? "Power off sent to slot " + std::to_string(slot) : "the dongle didn't answer");
  }, done);
}

void Dongle::Identify(int slot, Done done) {
  if (slot < 0 || slot >= kSlots) {
    if (done) done(false, "invalid slot index");
    return;
  }
  Queue([=, this] {
    std::string json, error;
    const auto read = [&](uint8_t* data, size_t size) -> int {
      return FeatureRead(slot, data, size) ? int(size) : -1;
    };
    const bool ok = lh::usb::ReadDeviceConfig(read, &json, &error, true);
    if (!ok) { if (done) done(false, "no config from the device (" + error + ")"); return; }
    const auto j = nlohmann::json::parse(json, nullptr, false);
    Identity id;
    id.serial = j.is_object() ? JsonString(j, "device_serial_number") : std::string();
    id.model = j.is_object() ? ModelName(j) : std::string();
    id.source = "config";
    {
      std::lock_guard lock(mutex_);
      auto& s = state_.slots[size_t(slot)];
      if (!id.serial.empty()) {
        s.id = id;
        if (!s.pairId.empty()) {
          bool updated = false;
          for (auto& [k, v] : known_) {
            if (k == s.pairId) { v = id; updated = true; break; }
          }
          if (!updated) known_.emplace_back(s.pairId, id);
        }
      }
    }
    if (done) done(!id.serial.empty(), id.serial.empty() ? "the config has no serial" : "Slot " + std::to_string(slot) + ": " + id.serial + " (" + id.model + ")");
  }, done);
}

bool Dongle::RunOneScanSweep(std::vector<uint8_t>* sweep) {
  sweep->clear();
  for (uint8_t first : {uint8_t(0), uint8_t(60)}) {  // 60 channels a request: 2400..2480 MHz in two
    Reply r;
    // A 60-channel hardware sweep takes ~25-50 ms; short timeout + single retry recovers cleanly
    // if SteamVR's driver_lighthouse concurrently polls the same dongle's shared reply buffer.
    const int timeoutMs = diagActive_ ? 320 : 1200;
    if (!Command(kScan, &first, 1, &r, timeoutMs)) {
      if (diagStopReq_ || stop_) return false;
      if (!Command(kScan, &first, 1, &r, timeoutMs)) return false;
    }
    sweep->insert(sweep->end(), r.data.begin(), r.data.begin() + 60);
  }
  sweep->resize(kScanBins);
  return true;
}

void Dongle::FinishDiag(double now) {
  diagActive_ = false;
  std::lock_guard lock(mutex_);
  state_.diag.active = false;
  state_.diag.elapsedSec = std::max(0.0, now - diagStart_);
  state_.diag.hasReport = (diagLossTicks_ > 0 || diagRfPasses_ > 0);
}

void Dongle::PollDiag(double now) {
  if (!diagActive_) return;
  if (diagStopReq_) {
    FinishDiag(now);
    return;
  }
  if (now >= nextDiagClock_) {
    nextDiagClock_ = now + 0.2;
    std::lock_guard lock(mutex_);
    state_.diag.elapsedSec = std::max(0.0, now - diagStart_);
  }
  if (diagMode_ == DiagMode::Passive) return;
  if (now < nextDiagRf_) return;
  lh::platform::FirmwareFlashLock scan;
  if (!scan.TryAcquire(0)) { nextDiagRf_ = now + 0.25; return; }
  std::vector<uint8_t> sweep;
  if (!RunOneScanSweep(&sweep)) {
    nextDiagRf_ = Now() + 0.15;
    return;
  }
  for (size_t i = 0; i < kScanBins; ++i) {
    if (sweep[i] == 0xFF) continue;
    if (diagRfPeak_[i] == 0xFF || sweep[i] < diagRfPeak_[i]) diagRfPeak_[i] = sweep[i];
    diagRfSum_[i] += sweep[i];
    ++diagRfCnt_[i];
    if (sweep[i] < 75) ++diagRfBusy_[i];
  }
  ++diagRfPasses_;
  std::vector<uint8_t> avg(kScanBins, 0xFF), busyPct(kScanBins, 0);
  for (size_t i = 0; i < kScanBins; ++i) {
    if (diagRfCnt_[i] == 0) continue;
    avg[i] = uint8_t((diagRfSum_[i] + diagRfCnt_[i] / 2) / diagRfCnt_[i]);
    busyPct[i] = uint8_t((100u * diagRfBusy_[i] + diagRfCnt_[i] / 2) / diagRfCnt_[i]);
  }
  bool anyActive = false;
  const double after = Now();
  {
    std::lock_guard lock(mutex_);
    state_.diag.rfPeak = diagRfPeak_;
    state_.diag.rfAvg = avg;
    state_.diag.rfBusyPct = busyPct;
    state_.diag.rfPasses = diagRfPasses_;
    state_.diag.elapsedSec = std::max(0.0, after - diagStart_);
    // Also mirror live into the 2.4 GHz spectrum graph on the Channels page.
    state_.scan = diagRfPeak_;
    state_.scanLive = sweep;
    ++state_.scanSeq;
    state_.scanFrames.emplace_back(state_.scanSeq, std::move(sweep));
    while (state_.scanFrames.size() > 24) state_.scanFrames.pop_front();
    state_.scanAvg = std::move(avg);
    state_.scanBusyPct = std::move(busyPct);
    state_.scanFirst = 0;
    state_.scanTime = after;
    state_.scanPeakHold = diagRfPasses_ > 1;
    state_.scanPasses = diagRfPasses_;
    for (const auto& s : state_.slots) anyActive |= s.active;
  }
  if (diagMode_ == DiagMode::Hybrid) nextDiagRf_ = after + (anyActive ? 4.0 : 0.35);
  else nextDiagRf_ = after + (anyActive ? 0.85 : 0.12);
}

void Dongle::StartChannelDiag(DiagMode mode) {
  diagStopReq_ = false;
  Queue([=, this] {
    diagMode_ = mode;
    diagStart_ = Now();
    nextDiagRf_ = diagStart_;
    nextDiagClock_ = diagStart_;
    diagLossTicks_ = 0;
    diagRfPasses_ = 0;
    diagLossSum_ = {};
    diagLossCount_ = {};
    diagLossPeak_ = {};
    diagAutoDropCount_ = {};
    diagAutoDropSec_ = {};
    diagRfPeak_.assign(kScanBins, 0xFF);
    diagRfSum_ = {};
    diagRfCnt_ = {};
    diagRfBusy_ = {};
    diagActive_ = true;
    std::lock_guard lock(mutex_);
    state_.diag = {};
    state_.diag.active = true;
    state_.diag.mode = mode;
    state_.diag.startedAt = diagStart_;
  });
}

void Dongle::StopChannelDiag() {
  diagStopReq_ = true;
  Queue([this] {
    if (diagActive_) FinishDiag(Now());
  });
}

void Dongle::ClearChannelDiag() {
  diagStopReq_ = true;
  Queue([this] {
    diagActive_ = false;
    diagRfPeak_.clear();
    diagRfSum_ = {};
    diagRfCnt_ = {};
    diagRfBusy_ = {};
    diagRfPasses_ = 0;
    std::lock_guard lock(mutex_);
    state_.diag = {};
    state_.scan.clear();
    state_.scanLive.clear();
    state_.scanAvg.clear();
    state_.scanBusyPct.clear();
    state_.scanFrames.clear();
    state_.scanPasses = 0;
    state_.scanSeq = 0;
    state_.scanPeakHold = false;
  });
}

void Dongle::Scan(Done done, int passes) {
  passes = std::clamp(passes, 1, 20);
  Queue([=, this] {
    if (diagActive_) FinishDiag(Now());
    std::vector<uint8_t> peak(kScanBins, 0xFF);
    std::array<uint32_t, kScanBins> sum{};
    std::array<uint16_t, kScanBins> cnt{}, busy{};
    {
      std::lock_guard lock(mutex_);
      state_.scanProgress = 0;
      state_.scanTotal = passes;
    }
    bool ok = true;
    int completed = 0;
    for (int p = 0; p < passes && !stop_; ++p) {
      std::vector<uint8_t> sweep;
      if (!RunOneScanSweep(&sweep)) { ok = false; break; }
      for (size_t i = 0; i < kScanBins; ++i) {
        if (sweep[i] == 0xFF) continue;
        if (peak[i] == 0xFF || sweep[i] < peak[i]) peak[i] = sweep[i];
        sum[i] += sweep[i];
        ++cnt[i];
        if (sweep[i] < 75) ++busy[i];  // stronger than -75 dBm
      }
      ++completed;
      std::vector<uint8_t> avg(kScanBins, 0xFF), busyPct(kScanBins, 0);
      for (size_t i = 0; i < kScanBins; ++i) {
        if (cnt[i] == 0) continue;
        avg[i] = uint8_t((sum[i] + cnt[i] / 2) / cnt[i]);
        busyPct[i] = uint8_t((100u * busy[i] + cnt[i] / 2) / cnt[i]);
      }
      bool anyActive = false;
      {
        std::lock_guard lock(mutex_);
        state_.scan = peak;
        state_.scanLive = sweep;
        ++state_.scanSeq;
        state_.scanFrames.emplace_back(state_.scanSeq, std::move(sweep));
        while (state_.scanFrames.size() > 24) state_.scanFrames.pop_front();
        state_.scanAvg = std::move(avg);
        state_.scanBusyPct = std::move(busyPct);
        state_.scanFirst = 0;
        state_.scanTime = Now();
        state_.scanPeakHold = completed > 1;
        state_.scanPasses = completed;
        state_.scanProgress = completed;
        for (const auto& s : state_.slots) anyActive |= s.active;
      }
      // Trackers drop back to joining after 1 s without a poll: leave a ~0.7 s tracking window
      // between sweeps while devices are connected so deep RF scans never force rejoins.
      if (p + 1 < passes && !stop_) {
        const double resumeUntil = Now() + (anyActive ? 0.70 : 0.025);
        while (!stop_ && Now() < resumeUntil) ReadPending(20);
      }
    }
    {
      std::lock_guard lock(mutex_);
      state_.scanProgress = 0;
      state_.scanTotal = 0;
    }
    if (done) {
      std::string msg = "Band scanned";
      if (completed > 1) {
        char buf[64];
        std::snprintf(buf, sizeof buf, "Deep RF scan done (%d passes)", completed);
        msg = buf;
      }
      done(ok && completed > 0, (ok && completed > 0) ? msg : "the dongle didn't answer the scan");
    }
  }, done);
}

void Dongle::SetHome(uint16_t mask, Done done, bool save) {
  Queue([=, this] {
    bool xjbFlash = false;
    { std::lock_guard lock(mutex_); xjbFlash = state_.xjbFlashSupported; }
    Reply r;
    const uint8_t a[2] = {uint8_t(mask), uint8_t(mask >> 8)};
    const bool ok = Command(kHome, a, 2, &r);
    if (!ok || r.status != 0) {
      if (done) {
        done(false, !ok ? "the dongle didn't answer"
                        : r.status == 2 ? "home needs at least 5 channels (8 before fw 0x0030)"
                                        : "this dongle firmware doesn't support home channels");
      }
      return;
    }
    {
      std::lock_guard lock(mutex_);
      state_.homeMask = uint16_t(r.data[0] | (r.data[1] << 8));
      state_.channelMask = uint16_t(r.data[2] | (r.data[3] << 8));
      state_.haveHome = true;
      if (!state_.xjbFlashSupported) {
        state_.haveSavedHome = false;
        state_.savedHomeMask = state_.homeMask;
      }
    }
    if (save && xjbFlash) {
      const uint8_t sub = XJB_RF_SUB_COMMIT;
      Reply cr;
      const bool cok = Command(XJB_CMD_RF_FLASH, &sub, 1, &cr, 1000);
      if (cok && cr.status == 0 && cr.data[0] >= 1) {
        std::lock_guard lock(mutex_);
        ApplyXjbRfFlashReply(state_, cr.data.data());
        if (done) done(true, "Channel mask saved to dongle flash");
      } else if (done) {
        done(false, !cok ? "the dongle didn't answer" : "failed to save home channels to flash");
      }
      return;
    }
    if (done) done(true, "Channel mask applied");
  }, done);
}

void Dongle::SetHopTuning(const lh::DoormanChannelPolicy::HopTuning& tuning, Done done, bool save) {
  Queue([=, this] {
    bool xjbFlash = false;
    { std::lock_guard lock(mutex_); xjbFlash = state_.xjbFlashSupported; }
    const auto base = EncodeHopTuningArgs(tuning);
    Reply r;
    const bool ok = Command(kHopTuning, base.data(), base.size(), &r);
    if (!ok || r.status != 0) {
      if (done) {
        done(false, !ok ? "the dongle didn't answer"
                        : r.status == 2 ? "invalid hop threshold value"
                                        : "custom hop thresholds need firmware 0x0034+");
      }
      return;
    }
    {
      std::lock_guard lock(mutex_);
      ParseHopTuningReply(state_, r.data.data());
    }
    if (save && xjbFlash) {
      const uint8_t sub = XJB_RF_SUB_COMMIT;
      Reply cr;
      const bool cok = Command(XJB_CMD_RF_FLASH, &sub, 1, &cr, 1000);
      if (cok && cr.status == 0 && cr.data[0] >= 1) {
        std::lock_guard lock(mutex_);
        ApplyXjbRfFlashReply(state_, cr.data.data());
        if (done) done(true, "Hop thresholds saved to dongle flash");
      } else if (done) {
        done(false, !cok ? "the dongle didn't answer" : "failed to save hop thresholds to flash");
      }
      return;
    }
    if (done) done(true, "Hop thresholds applied");
  }, done);
}

void Dongle::CommitRfToFlash(uint16_t mask, const lh::DoormanChannelPolicy::HopTuning& tuning, Done done) {
  Queue([=, this] {
    int fw = 0;
    bool xjbFlash = false;
    { std::lock_guard lock(mutex_); fw = state_.firmware; xjbFlash = state_.xjbFlashSupported; }
    if (fw >= 0x0034) {
      const auto tArgs = EncodeHopTuningArgs(tuning);
      Reply tr;
      const bool tOk = Command(kHopTuning, tArgs.data(), tArgs.size(), &tr);
      if (!tOk || tr.status != 0) {
        if (done) {
          done(false, !tOk ? "the dongle didn't answer"
                           : tr.status == 2 ? "invalid hop threshold value"
                                            : "custom hop thresholds need firmware 0x0034+");
        }
        return;
      }
      std::lock_guard lock(mutex_);
      ParseHopTuningReply(state_, tr.data.data());
    }
    if (fw >= 0x002F) {
      const uint8_t hArgs[2] = {uint8_t(mask), uint8_t(mask >> 8)};
      Reply hr;
      const bool hOk = Command(kHome, hArgs, 2, &hr);
      if (!hOk || hr.status != 0) {
        if (done) {
          done(false, !hOk ? "the dongle didn't answer"
                           : hr.status == 2 ? "home needs at least 5 channels (8 before fw 0x0030)"
                                            : "this dongle firmware doesn't support home channels");
        }
        return;
      }
      {
        std::lock_guard lock(mutex_);
        state_.homeMask = uint16_t(hr.data[0] | (hr.data[1] << 8));
        state_.channelMask = uint16_t(hr.data[2] | (hr.data[3] << 8));
        state_.haveHome = true;
        if (!state_.xjbFlashSupported) {
          state_.haveSavedHome = false;
          state_.savedHomeMask = state_.homeMask;
        }
      }
      if (xjbFlash) {
        const uint8_t sub = XJB_RF_SUB_COMMIT;
        Reply cr;
        const bool cOk = Command(XJB_CMD_RF_FLASH, &sub, 1, &cr, 1000);
        if (!cOk || cr.status != 0 || cr.data[0] < 1) {
          if (done) done(false, !cOk ? "the dongle didn't answer" : "failed to commit RF settings to flash");
          return;
        }
        {
          std::lock_guard lock(mutex_);
          ApplyXjbRfFlashReply(state_, cr.data.data());
        }
        if (done) done(true, "RF channels and hop tuning committed to dongle flash");
        return;
      }
      if (done) done(true, "Channel configuration saved locally");
      return;
    }
    if (done) done(false, "this dongle firmware doesn't support home channels");
  }, done);
}

void Dongle::RevertRfToRam(uint16_t mask, const lh::DoormanChannelPolicy::HopTuning& tuning, Done done) {
  Queue([=, this] {
    int fw = 0;
    bool xjbFlash = false;
    { std::lock_guard lock(mutex_); fw = state_.firmware; xjbFlash = state_.xjbFlashSupported; }
    if (fw >= 0x0034) {
      const auto tArgs = EncodeHopTuningArgs(tuning);
      Reply tr;
      const bool tOk = Command(kHopTuning, tArgs.data(), tArgs.size(), &tr);
      if (!tOk || tr.status != 0) {
        if (done) done(false, !tOk ? "the dongle didn't answer" : "failed to restore hop thresholds");
        return;
      }
      std::lock_guard lock(mutex_);
      ParseHopTuningReply(state_, tr.data.data());
    }
    if (fw >= 0x002F) {
      const uint8_t hArgs[2] = {uint8_t(mask), uint8_t(mask >> 8)};
      Reply hr;
      const bool hOk = Command(kHome, hArgs, 2, &hr);
      if (!hOk || hr.status != 0) {
        if (done) done(false, !hOk ? "the dongle didn't answer" : "failed to restore channel mask");
        return;
      }
      {
        std::lock_guard lock(mutex_);
        state_.homeMask = uint16_t(hr.data[0] | (hr.data[1] << 8));
        state_.channelMask = uint16_t(hr.data[2] | (hr.data[3] << 8));
        state_.haveHome = true;
        if (!state_.xjbFlashSupported) {
          state_.haveSavedHome = false;
          state_.savedHomeMask = state_.homeMask;
        }
      }
    }
    if (xjbFlash) {
      const uint8_t sub = XJB_RF_SUB_GET;
      Reply fr;
      if (Command(XJB_CMD_RF_FLASH, &sub, 1, &fr) && fr.status == 0 && fr.data[0] >= 1) {
        std::lock_guard lock(mutex_);
        ApplyXjbRfFlashReply(state_, fr.data.data());
      }
    }
    if (done) done(true, "RF configuration restored");
  }, done);
}

void Dongle::ResetChannelStats() {
  Queue([this] {
    chHistory_.clear();
    havePrevChannelMask_ = false;
    std::lock_guard lock(mutex_);
    state_.hopLossAvg = {};
    state_.hopLossPeak = {};
    state_.hopLossCount = {};
    state_.hopLossSamples = 0;
    state_.hopAutoDropCount = {};
    state_.hopAutoDropSec = {};
    state_.hopAutoDropTotalEvents = 0;
  });
}

void Dongle::Reset(Done done) {
  Queue([=, this] {
    const bool ok = Command(kReset, nullptr, 0, nullptr);
    if (done) done(ok, ok ? "Dongle restarting" : "the dongle didn't answer");
  }, done);
}

void Dongle::EnterBootloader(Done done) {
  Queue([=, this] {
    if (lh::platform::OfflineRuntimeRunning()) {
      if (done) done(false, "追踪服务已启动，已取消切换至 Bootloader");
      return;
    }
    const bool ok = Command(kBootloader, nullptr, 0, nullptr);
    if (done) done(ok, ok ? "Dongle in update mode" : "the dongle didn't answer");
  }, done);
}

void Dongle::BankUpdate(std::vector<uint8_t> image, std::function<void(float)> progress, Done done,
                        lh::platform::OfflineFlash::Permit permit) {
  Queue([=, this, image = std::move(image)]() mutable {
    // A queued action owns a real reservation, even if its caller stops polling.
    std::string reason;
    if (!permit) permit = lh::platform::OfflineFlash::Reserve(&reason);
    auto finish = [&](bool ok, const std::string& msg) {
      permit.reset();
      if (done) done(ok, msg);
    };
    if (!permit) return finish(false, reason);
    if (lh::platform::OfflineRuntimeRunning()) return finish(false, "追踪服务或刷写工具已启动，已中止写入");
    const lh::doorman_boards::Board* board = nullptr;
    int runningBank = 0;
    {
      std::lock_guard lock(mutex_);
      board = state_.FirmwareBoard();
      runningBank = state_.bank;
    }
    if (!board || (runningBank != 1 && runningBank != 2)) {
      Reply infoReply;
      if (Command(kInfo, nullptr, 0, &infoReply) && infoReply.status == 0 &&
          std::memcmp(infoReply.data.data(), "OHDG", 4) == 0) {
        if (!board) board = lh::doorman_boards::FindExact(int(infoReply.data[57]), infoReply.data[6] != 0);
        if (runningBank != 1 && runningBank != 2) runningBank = int(infoReply.data[59]);
      }
    }
    if (!board) return finish(false, "无法精确识别接收器板型或 SoftDevice 布局，已中止双分区写入");
    if (image.size() < 1024 || image.size() > 0x60000 - 0x1000) {
      return finish(false, "firmware image size invalid");
    }
    image.resize((image.size() + 3) & ~size_t(3), 0xFF);
    const uint32_t expectedTargetBank = ExpectedTargetBankAddress(board, runningBank);
    std::string vecErr;
    if (expectedTargetBank != 0 && !ValidateBankImageVectorTable(image, expectedTargetBank, board, &vecErr)) {
      return finish(false, "镜像向量表与目标分区不匹配，已中止写入（未擦除闪存）: " + vecErr);
    }
    const uint32_t crc = lh::dongle_bank::Crc32(image);
    uint8_t args[61];
    const uint32_t size = uint32_t(image.size());
    std::memcpy(args, &size, 4); std::memcpy(args + 4, &crc, 4);
    Reply r;
    if (!lh::platform::CanStartOfflineWrite(&reason)) return finish(false, reason);
    if (!Command(lh::dongle_bank::kBegin, args, 8, &r, 15000) || r.status) return finish(false, "the dongle didn't start the update");  // erases first
    const uint32_t targetBank = Rd32(r.data.data());
    if (!ValidateBankImageVectorTable(image, targetBank, board, &vecErr)) {
      return finish(false, "镜像向量表与目标分区不匹配，已中止写入（原固件分区未受影响）: " + vecErr);
    }
    for (uint32_t off = 0; off < size; off += lh::dongle_bank::kChunk) {
      const uint8_t n = uint8_t(std::min<uint32_t>(lh::dongle_bank::kChunk, size - off));
      std::memcpy(args, &off, 4); args[4] = n; std::memcpy(args + 5, image.data() + off, n);
      if (!Command(lh::dongle_bank::kWrite, args, 5u + n, &r, 1000) || r.status) return finish(false, "writing failed");
      if (progress) progress(float(off + n) / float(size));
    }
    if (!Command(lh::dongle_bank::kCommit, nullptr, 0, &r, 2000) || r.status) return finish(false, "the new firmware didn't check out");
    finish(true, "Done: the dongle restarts with the new firmware");
  }, done, /*takesFlashLock=*/true);
}

std::vector<uint8_t> Dongle::AirRequest(int slot, char sub, const std::string& payload,
                                        std::function<bool(const std::vector<uint8_t>&)> want, int tries) {
  // Ensure every HID stream interface (devs_[1..4]) is opened before sending slot air packets;
  // otherwise slots mapped to interface 2/3/4 (slots 2,3,4,7,8,9,...) miss all uplink replies right after resume.
  while (nextStreamToOpen_ < kInterfaces && alive_ && !stop_) OpenNextStream();
  std::string f = std::string("\xF0", 1) + sub + payload;
  uint8_t args[62] = {uint8_t(slot), uint8_t(std::min<size_t>(f.size(), 60))};
  std::memcpy(args + 2, f.data(), args[1]);
  for (int attempt = 0; attempt < tries && alive_ && !stop_; ++attempt) {
    airSlot_ = slot; airSub_ = sub; airWant_ = want; airDone_ = false;
    if (!Command(kDown, args, 2u + args[1], nullptr)) { ReadPending(20); continue; }
    const double until = Now() + 1.5;
    while (!airDone_ && Now() < until && alive_ && !stop_) ReadPending(5);
    if (airDone_) break;
  }
  airSlot_ = -1;
  airWant_ = nullptr;
  return airDone_ ? airReply_ : std::vector<uint8_t>();
}

void Dongle::UpdateRadio(int slot, std::string pair, std::string image, uint32_t version, std::function<void(float)> progress, Done done,
                         lh::platform::OfflineFlash::Permit permit, bool upgradeOnly) {
  if (slot < 0 || slot >= kSlots || pair.empty() || pair == "0000000000000000") { if (done) done(false, "no identified paired device"); return; }
  Queue([=, this, image = std::move(image)]() mutable {
    // A queued action owns a real reservation, even if its caller stops polling.
    std::string reason;
    if (!permit) permit = lh::platform::OfflineFlash::Reserve(&reason);
    auto finish = [&](bool ok, const std::string& msg) {
      permit.reset();
      if (done) done(ok, msg);
    };
    if (!permit) return finish(false, reason);
    if (lh::platform::OfflineRuntimeRunning()) return finish(false, "追踪服务或刷写工具已启动，已中止写入");
    using lh::radio::SlotPresence;
    const auto presence = [&] {
      const uint8_t first = uint8_t(slot / 6 * 6);
      Reply page;
      if (!alive_ || stop_) return SlotPresence::Changed;
      if (!Command(kSlotsCmd, &first, 1, &page)) return SlotPresence::Unknown;
      return lh::radio::OtaSlotPresence(page.data.data(), slot, [&](const uint8_t* id) { return Hex(id, 8) == pair; });
    };
    const auto samePair = [&] { return presence() == SlotPresence::Online; };
    const auto sameSlotPair = [&] {
      const auto state = presence();
      return state == SlotPresence::Online || state == SlotPresence::Offline;
    };
    if (!samePair()) return finish(false, "目标未就绪或接收器仍在配对，请关闭配对窗口并刷新设备");
    lh::radio::Image parsed;
    if (!lh::radio::Parse(image, &parsed, nullptr) || parsed.data.size() != image.size() || parsed.version != version) {
      return finish(false, "invalid radio firmware image");
    }
    const auto current = AirRequest(slot, 'X', "", nullptr, 1);
    if (current.size() < 6 || lh::radio::FamilyOf(Rd32(current.data() + 2)) != parsed.family) {
      return finish(false, "the live radio family did not match");
    }
    if (upgradeOnly && Rd32(current.data() + 2) >= version) return finish(true, "current");
    const std::string sig = lh::radio::Signature(image);
    image.resize((image.size() + 3) & ~size_t(3), '\xFF');
    if (!lh::platform::CanStartOfflineWrite(&reason)) return finish(false, reason);
    auto r = AirRequest(slot, 'Y', "");
    if (r.size() < 3 || r[2]) return finish(false, "the device didn't answer (is it on?)");
    constexpr size_t kBlock = 48;
    for (size_t off = 0; off < image.size(); off += kBlock) {
      const std::string block = image.substr(off, kBlock);
      std::string payload(4, '\0');
      for (int b = 0; b < 4; ++b) payload[size_t(b)] = char(off >> (8 * b));
      const uint32_t end = uint32_t(off + block.size());
      r = AirRequest(slot, 'Z', payload + block, [&](const std::vector<uint8_t>& fr) {
        return fr.size() >= 7 && (fr[2] != 0 || Rd32(fr.data() + 3) == end);
      });
      if (r.size() < 3 || r[2]) return finish(false, "sending failed at byte " + std::to_string(off) + " (weak signal?); its radio is unchanged");
      if (progress) progress(float(end) / float(image.size()));
    }
    if (!samePair()) return finish(false, "the paired device changed before commit");
    r = AirRequest(slot, '[', sig);
    if (r.size() < 3 || r[2]) return finish(false, "the radio's check of the firmware failed; its radio is unchanged");
    // The dongle remembers it (firmware 0x002D+) only once the radio runs it: a staged image that never got
    // installed read as updated, and the device, still on its old radio, couldn't be used.
    if (!samePair()) return finish(false, "firmware staged; the selected device disconnected");
    const auto remember = [&] {
      uint8_t set[5] = {uint8_t(slot)};
      std::memcpy(set + 1, &version, 4);
      Command(0x39, set, sizeof set, nullptr);
    };
    // Valve's radios (wm3) restart into it: done once it says it runs the new version. HTC's (1.0 devices)
    // install at the next power-on: turned off, the user turns it on.
    if (lh::radio::FamilyOf(version) == lh::radio::Family::Newer) {
      // The whole device restarts (host reboot 0x95), which installs the staged radio. A restart of the radio
      // alone ('R') left the main MCU deaf to the new radio until a power cycle.
      const uint8_t reboot[] = {uint8_t(slot), 3, 'P', 0x95, 0};
      Command(kDown, reboot, sizeof reboot, nullptr);
      // On a reinstall the pre-reboot version already matches the image.
      bool needOffline = Rd32(current.data() + 2) == version;
      double again = Now() + 5;
      const double until = Now() + 25;
      while (Now() < until && alive_ && !stop_) {
        if (needOffline) {
          const auto state = presence();
          if (state == SlotPresence::Changed) return finish(false, "the selected slot's pairing changed");
          if (state == SlotPresence::Offline) needOffline = false;
        }
        if (Now() > again) {
          if (!sameSlotPair()) return finish(false, "the selected slot's pairing changed");
          // Only re-send reboot if the device is still online (active); while rebooting into its
          // bootloader active is naturally 0 and must not be mistaken for a permanent disconnect.
          if (samePair()) Command(kDown, reboot, sizeof reboot, nullptr);
          again = Now() + 5;
        }
        r = AirRequest(slot, 'X', "", nullptr, 1);
        if (!needOffline && r.size() >= 6 && Rd32(r.data() + 2) == version && samePair()) {
          remember();
          radioTries_[size_t(slot)] = 0;
          return finish(true, "restarting");
        }
      }
      return finish(false, "it didn't restart into the new radio; turn it off and on");
    }
    const uint8_t off[] = {uint8_t(slot), 7, 'P', 0x9f, 4, 'o', 'f', 'f', '!'};
    if (!lh::radio::ConfirmStagedPowerOff(presence, [&] { Command(kDown, off, sizeof off, nullptr); },
                                          [] { std::this_thread::sleep_for(std::chrono::milliseconds(150)); }, Now))
      return finish(false, "固件已暂存，未确认原 TK 关机。请手动关机再开机，核对版本后再操作");
    finish(true, "turnOn");
  }, done, /*takesFlashLock=*/true);
}

void Dongle::SetTimingMode(int mode, Done done) {
  Queue([=, this] {
    bool fw;
    { std::lock_guard lock(mutex_); fw = state_.extras; }
    if (!fw) { if (done) done(false, "this dongle firmware has no timing modes"); return; }
    const double now = Now();
    if (!ReadTiming(uint8_t(mode), now)) { if (done) done(false, "no answer from dongle"); return; }
    {
      std::lock_guard lock(mutex_);
      state_.modeTarget = state_.modeNow == mode ? -1 : mode;   // byte 44 is still the old mode: confirm later
    }
    confirmUntil_ = now + 10;
    nextTiming_ = now + 0.5;
    if (done) done(true, "Mode " + std::to_string(mode) + " set");
  }, done);
}

void Dongle::ClearCrash(Done done) {
  Queue([=, this] {
    const bool ok = Command(kClearCrash, nullptr, 0, nullptr);
    if (done) done(ok, ok ? "Crash record cleared" : "the dongle didn't answer");
  }, done);
}

// ---------------------------------------------------------------------------------------------
// A Dongle's destructor waits for its thread, which can sit in a USB call on a device that's going
// away (Windows takes its time there): never on the UI thread.
static std::atomic<int> g_dropping{0};
static void DropLater(std::shared_ptr<Dongle> d) {
  if (!d) return;
  ++g_dropping;
  try {
    std::thread([d = std::move(d)]() mutable {
      try {
        d.reset();
      } catch (const std::exception&) {
      } catch (...) {
      }
      --g_dropping;
    }).detach();
  } catch (...) {
    try {
      d.reset();
    } catch (...) {
    }
    --g_dropping;
  }
}

DongleManager::DongleManager(ControlLockOwner controls) : controlOwner_(controls) {
  {
    std::lock_guard<std::mutex> lock(lh::HidApiMutex());
    hid_init();
  }
  scanner_ = std::thread([this] { Scan(); });
}
DongleManager::~DongleManager() {
  stop_ = true;
  // Every dongle told to stop first, then dropped on threads of their own: one after another, each
  // waited for its thread to finish the request it was in (over the air, up to seconds).
  for (auto& d : dongles_) if (d) d->RequestStop();
  for (auto& d : dongles_) DropLater(std::move(d));
  dongles_.clear();
  if (scanner_.joinable()) scanner_.join();
  // Dongles still closing on their own threads: hidapi must outlive them (bounded: we're exiting).
  if (WaitUntilDropped(3000)) {
    std::lock_guard<std::mutex> lock(lh::HidApiMutex());
    hid_exit();
  }
}

void DongleManager::RequestStopAll() {
  stop_ = true;
  paused_ = true;
  for (auto& d : dongles_) {
    if (d) d->RequestStop();
  }
}

bool DongleManager::WaitUntilDropped(int timeoutMs) {
  if (g_dropping.load() <= 0) return true;
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(std::max(0, timeoutMs));
  while (g_dropping.load() > 0 && std::chrono::steady_clock::now() < deadline) {
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  return g_dropping.load() <= 0;
}

void DongleManager::SetPaused(bool paused) {
  const bool was = paused_.exchange(paused);
  if (was && !paused) rescanNow_ = true;
}

void DongleManager::SetStreamCapture(bool on) {
  streamCapture_.store(on, std::memory_order_relaxed);
  for (auto& d : dongles_) {
    if (d) {
      d->SetStreamCapture(on);
      d->SetAutoIdentify(on);
    }
  }
}

void DongleManager::Scan() {
  try {
    while (!stop_) {
      if (paused_) {
        std::this_thread::sleep_for(std::chrono::milliseconds(100));
        continue;
      }
      rescanNow_ = false;
      try {
        std::vector<Found> found;
        // Zero USB I/O on Windows (SetupAPI + CfgMgr32 via ListHid); sysfs on Linux.
        for (const auto& d : lh::usb::ScanDoormanDongles()) {
          if (!d.paths[0].empty()) found.push_back({d.paths, d.serial});
        }
        {
          std::lock_guard lock(foundMutex_);
          found_ = std::move(found);
          foundFresh_ = true;
        }
      } catch (const std::exception&) {
      } catch (...) {
      }
      for (int i = 0; i < 20 && !stop_ && !rescanNow_ && !paused_; ++i)
        std::this_thread::sleep_for(std::chrono::milliseconds(100));
    }
  } catch (const std::exception&) {
  } catch (...) {
  }
}

void DongleManager::Poll(double) {
  if (paused_) {
    if (!dongles_.empty()) {
      for (auto& d : dongles_) d->RequestStop();
      for (auto& d : dongles_) DropLater(std::move(d));
      dongles_.clear();
    }
    std::lock_guard lock(foundMutex_);
    foundFresh_ = false;
    return;
  }
  for (auto it = dongles_.begin(); it != dongles_.end();) {
    if (!(*it)->Alive() && (*it)->Snapshot().error.empty()) { DropLater(std::move(*it)); it = dongles_.erase(it); }
    else ++it;
  }
  std::vector<Found> found;
  {
    std::lock_guard lock(foundMutex_);
    if (!foundFresh_) return;
    foundFresh_ = false;
    found = found_;
  }
  const bool captureStreams = streamCapture_.load(std::memory_order_relaxed);
  for (const auto& f : found) {
    bool have = false;
    for (auto& x : dongles_)
      if (x->Serial() == f.serial) {
        have = true;
        if (!x->Alive()) {  // retry one that failed to open
          DropLater(std::move(x));
          x = std::make_shared<Dongle>(f.paths, f.serial, captureStreams, controlOwner_);
        }
      }
    if (!have) {
      dongles_.push_back(std::make_shared<Dongle>(f.paths, f.serial, captureStreams, controlOwner_));
    }
  }
}

}  // namespace openhouse::dongle
