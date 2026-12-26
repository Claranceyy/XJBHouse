// Serves the driver's live state and log to local viewers (lh/telemetry.hpp).
//
// The driver thread hands it snapshots and log lines; a thread of its own accepts
// clients and writes to them, so a slow or stuck viewer never stalls tracking (a
// client more than kMaxQueued behind is dropped).
#pragma once
#include <array>
#include <atomic>
#include <condition_variable>
#include <cstddef>
#include <deque>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <thread>
#include <vector>

#include "common/net.hpp"
#include "lh/log_level.hpp"
#include "lh/session.hpp"
#include "openvr/face_tracking_types.hpp"
#include "openvr/space_calibrator.hpp"

namespace lh::openvr {

struct RoomStatus {
  bool settled = false;
  unsigned long long epoch = 0;
  double settleSigma = 0;  // m: what a base needs to count as placed
  unsigned long long resets = 0;  // room resets this session
};

struct HmdTelemetry {
  bool connected = false;
  std::string serial;
  std::string model;
  std::string manufacturer;
  std::string trackingSystem;
  bool nativeLighthouse = false;
  std::optional<int> battery;  // 0..100
  bool charging = false;
  std::string activity = "unknown";  // "wearing" | "idle" | "standby" | "unknown"
  bool standby = false;
  std::optional<double> ipdMm;
  std::optional<double> refreshHz;
  std::optional<int> renderWidth;
  std::optional<int> renderHeight;
  std::optional<bool> wireless;
  std::optional<double> displayLatencyMs;
  std::string registeredDeviceType;
  std::string driverVersion;
  std::string resourceRoot;
  bool valid = false;
  std::string result = "uninitialized";
  std::array<double, 3> p{0.0, 0.0, 0.0};
  std::array<double, 4> q{1.0, 0.0, 0.0, 0.0};
  std::array<double, 3> v{0.0, 0.0, 0.0};
};

struct ExternalDeviceTelemetry {
  int id = 0;
  std::string serial;
  std::string role = "controller";  // "controller" | "tracker"
  std::string hand;                 // "left" | "right" | ""
  std::string model;
  std::string manufacturer;
  std::string trackingSystem;
  bool connected = false;
  std::optional<int> battery;  // 0..100
  bool charging = false;
  bool valid = false;
  std::array<double, 3> p{0.0, 0.0, 0.0};
  std::array<double, 4> q{1.0, 0.0, 0.0, 0.0};
};

struct TelemetryExtra {
  std::optional<HmdTelemetry> hmd;
  std::vector<ExternalDeviceTelemetry> externalDevices;
  SpaceCalibTelemetry spaceCalib;
  std::optional<lh::face::FaceTrackingTelemetry> faceTracking;
  std::set<std::string> hiddenSerials;
};

class TelemetryServer {
 public:
  TelemetryServer() = default;
  TelemetryServer(const TelemetryServer&) = delete;
  TelemetryServer& operator=(const TelemetryServer&) = delete;
  ~TelemetryServer() { Stop(); }

  // false (and *error) when the port can't be opened; the driver runs on without it.
  bool Start(int port, std::string host, std::string* error = nullptr);
  void Stop();
  bool HasClients() const { return clientCount_.load(std::memory_order_acquire) > 0; }

  void Log(double time, LogLevel level, const std::string& serial, const std::string& text);
  void PublishState(double time, const SessionSnapshot& snapshot, const std::vector<DeviceUpdate>& updates,
                    const std::vector<Session::Receiver>& receivers, const RoomStatus& room,
                    const std::vector<DoormanRepeaterStatus>& doormanDongles = {},
                    const TelemetryExtra& extra = {});
  // The driver's settings as the overlay shows them: a JSON object, sent in every state
  // (or on revision change for delta-capable clients).
  void SetSettings(std::string json);

  // Commands from clients (openhouse-overlay): one JSON object per line,
  // {"type":"command","id":N,"cmd":"...", ...}. The driver takes them on its own thread
  // and answers each with Reply(): {"type":"reply","id":N,"ok":B,"error":"..."}.
  struct Command {
    uint64_t client = 0;
    std::string json;
  };
  std::vector<Command> TakeCommands();
  void Reply(uint64_t client, const std::string& json);

  static constexpr std::size_t kBacklog = 2000;            // log lines a new client gets
  static constexpr std::size_t kMaxQueued = 8 << 20;       // bytes

 private:
  struct PendingState {
    uint64_t seq = 0;
    uint64_t nextClient = 0;  // viewers joining after publication wait for a fresh pose
    double time = 0;
    SessionSnapshot snapshot;
    std::vector<DeviceUpdate> updates;
    std::vector<Session::Receiver> receivers;
    RoomStatus room;
    std::vector<DoormanRepeaterStatus> doormanDongles;
    TelemetryExtra extra;
  };
  struct PendingLog {
    uint64_t seq = 0;
    double time = 0;
    LogLevel level = LogLevel::Info;
    std::string serial;
    std::string text;
  };
  struct Client {
    net::Socket socket = net::kInvalid;
    std::string out;
    std::string in;  // a command line still arriving
    uint64_t id = 0;
    bool delta = false;  // client supports omitting unchanged settings & faceTracking.config
    uint64_t sentSettingsRev = 0;
    uint64_t sentFaceConfigRev = 0;
  };
  static constexpr std::size_t kMaxCommand = 64 << 10;  // bytes: longer lines drop the client
  static constexpr std::size_t kMaxPending = 256;        // commands not taken yet
  void Main();
  void UpdateClientCount();  // under mutex_, after either read or write disconnects
  void Broadcast(const std::string& line);  // under mutex_

  std::mutex mutex_;
  std::condition_variable wake_;
  std::vector<Client> clients_;
  std::atomic<size_t> clientCount_{0};
  uint64_t nextEventSeq_ = 1;
  std::optional<PendingState> pendingState_;
  std::deque<PendingLog> pendingLogs_;
  std::deque<std::string> backlog_;
  std::vector<Command> commands_;
  std::atomic<bool> commandsPending_{false};
  std::string settings_ = "{}";
  uint64_t settingsRev_ = 1;
  std::string lastFaceConfigDump_;
  uint64_t faceConfigRev_ = 0;
  uint64_t nextClient_ = 1;
  net::Socket listener_ = net::kInvalid;
  std::string host_;
  std::thread thread_;
  std::atomic<bool> stop_{false};
};

}  // namespace lh::openvr
