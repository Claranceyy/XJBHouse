#pragma once

#include <algorithm>
#include <atomic>
#include <filesystem>
#include <functional>
#include <future>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include <nlohmann/json.hpp>
#include "platform/firmware_access.hpp"

namespace xjb::bridge {
using json = nlohmann::json;
namespace fs = std::filesystem;

char* Ok(json data = json::object());
char* Err(const std::string& message, bool accessDenied = false);
struct DeviceMismatchInfo {
  std::string target;
  std::string expectedModel;
  std::string actualModel;
  std::string reason;
};

char* ErrDeviceMismatch(const DeviceMismatchInfo& info);
std::string FormatHex16(uint16_t value);
std::string FormatHex32(uint32_t value);
fs::path ResolveSteamVR(const json& params);
fs::path DongleFwFolder();
bool PauseAllUsbForJob(int timeoutMs = 3500);
void RequestStopAllDongles();

class BackgroundJob {
 public:
  ~BackgroundJob() { Join(); }

  bool Running() const { return running_.load(); }

  void Join() {
    std::lock_guard lifecycle(lifecycle_);
    if (thread_.joinable()) thread_.join();
  }

  void Reset() {
    std::lock_guard lifecycle(lifecycle_);
    if (running_.load()) return;
    if (thread_.joinable()) thread_.join();
    std::lock_guard lock(mu_);
    jobId_ = 0;
    finished_ = false;
    ok_ = false;
    progress_ = 0.0f;
    status_.clear();
    error_.clear();
    logs_.clear();
    wiredChecks_.clear();
    otaSteps_.clear();
  }

  using Permit = lh::platform::OfflineFlash::Permit;
  static Permit ReserveFlash(const fs::path& steamvr = {}) {
    std::string reason;
    auto permit = lh::platform::OfflineFlash::Reserve(&reason, std::chrono::milliseconds(1500), steamvr);
    if (!permit) throw std::runtime_error(reason);
    return permit;
  }

  // Worker thread only. Queued writes retain a copy through the last HID command.
  Permit FlashPermit() const { return permit_; }

  bool Start(std::function<bool(BackgroundJob&)> fn, bool pauseUsb = true, bool requireUsbDropped = false,
             Permit flashLock = {}) {
    std::lock_guard lifecycle(lifecycle_);
    if (running_.load()) return false;
    if (thread_.joinable()) thread_.join();
    if (!flashLock) flashLock = ReserveFlash();
    {
      std::lock_guard lock(mu_);
      step_ = 0; steps_ = 1; stepLabel_.clear();
      finished_ = false;
      ok_ = false;
      progress_ = 0.0f;
      status_ = "正在初始化硬件通道...";
      error_.clear();
      logs_.clear();
      wiredChecks_.clear();
      otaSteps_.clear();
      jobId_ = ++sequence_;
      running_.store(true);
    }
    try {
      thread_ = std::thread(
          [this, fn = std::move(fn), flashHold = std::move(flashLock), pauseUsb, requireUsbDropped]() mutable {
            permit_ = std::move(flashHold);
            bool res = false;
            try {
              if (pauseUsb && !PauseAllUsbForJob() && requireUsbDropped) {
                throw std::runtime_error("接收器后台线程未能及时释放 USB 句柄，已中止写入以避免并发冲突，请稍后重试或重新插拔接收器");
              }
              if (lh::platform::OfflineRuntimeRunning())
                throw std::runtime_error("Steam、追踪服务或刷写工具已启动，已中止硬件任务");
              res = fn(*this);
            } catch (const std::exception& e) {
              Fail(e.what());
            } catch (...) {
              Fail("硬件任务发生未知异常");
            }
            // Release cross-process locks in reverse acquisition order before advertising completion.
            permit_.reset();
            std::lock_guard lock(mu_);
            ok_ = res;
            if (res && progress_ < 1.0f) progress_ = 1.0f;
            finished_ = true;
            running_.store(false);
          });
    } catch (...) {
      std::lock_guard lock(mu_);
      running_.store(false);
      finished_ = true;
      error_ = "无法启动硬件任务线程";
      throw;
    }
    return true;
  }

  void BeginStep(size_t index, size_t count, const std::string& label) {
    std::lock_guard lock(mu_);
    otaSteps_.resize(count, "pending");
    otaSteps_.at(index) = "running";
    step_ = index;
    steps_ = count;
    stepLabel_ = std::to_string(index + 1) + "/" + std::to_string(count) + " · " + label + " · ";
    progress_ = float(index) / count;
    status_ = stepLabel_ + "正在核对设备";
    logs_.push_back(status_);
  }

  void OtaStepDone(const std::string& result) {
    std::lock_guard lock(mu_);
    otaSteps_.at(step_) = result;
  }

  void FinishBatch(const std::string& summary) {
    std::lock_guard lock(mu_);
    progress_ = 1.0f;
    status_ = summary;
    logs_.push_back(summary);
  }

  void Status(float p, const std::string& text) {
    std::lock_guard lock(mu_);
    progress_ = (float(step_) + std::clamp(p, 0.0f, 1.0f)) / steps_;
    status_ = stepLabel_ + text;
  }

  std::pair<bool, std::string> WaitForWirelessFlash(
      std::future<std::pair<bool, std::string>>& completion, const std::function<void()>& requestStop,
      std::chrono::milliseconds timeout = std::chrono::minutes(3)) {
    if (completion.wait_for(timeout) == std::future_status::ready) return completion.get();
    // A failed cancellation request must not let the progress callback outlive the job.
    try {
      requestStop();
      std::lock_guard lock(mu_);
      status_ = "无线刷写超时，正在等待接收器停止写入，刷机锁仍在占用";
      logs_.push_back(status_);
    } catch (...) {
      completion.wait();
      throw;
    }
    auto result = completion.get();
    if (!result.first) result.second = "无线刷写超时，接收器已停止写入。请确认设备固件版本。" + result.second;
    return result;
  }

  void Log(const std::string& line) {
    std::lock_guard lock(mu_);
    logs_.push_back(line);
  }

  void Fail(const std::string& err) {
    std::lock_guard lock(mu_);
    error_ = err;
    if (step_ < otaSteps_.size() && otaSteps_[step_] == "running") otaSteps_[step_] = "failed";
  }

  void RecordWiredCheck(json check) {
    std::lock_guard lock(mu_);
    wiredChecks_.push_back(std::move(check));
  }

  json Snapshot(uint64_t knownJob = 0, uint64_t offset = 0) const {
    std::vector<std::string> lines;
    json state;
    {
      std::lock_guard lock(mu_);
      if (!jobId_ || jobId_ != knownJob || offset > logs_.size()) offset = 0;
      lines.assign(logs_.begin() + static_cast<std::ptrdiff_t>(offset), logs_.end());
      state = {{"jobId", jobId_}, {"logOffset", offset}, {"running", running_.load()},
               {"finished", finished_}, {"ok", ok_}, {"progress", progress_},
               {"statusText", status_}, {"error", error_}};
      if ((finished_ || !error_.empty()) && !otaSteps_.empty()) state["otaSteps"] = otaSteps_;
      if (finished_ && !wiredChecks_.empty()) state["wiredChecks"] = wiredChecks_;
    }
    state["logs"] = std::move(lines);
    return state;
  }

 private:
  Permit permit_;
  uint64_t sequence_ = 0, jobId_ = 0;
  std::mutex lifecycle_;
  mutable std::mutex mu_;
  std::atomic<bool> running_{false};
  bool finished_ = false;
  bool ok_ = false;
  size_t step_ = 0, steps_ = 1;
  std::string stepLabel_;
  float progress_ = 0.0f;
  std::string status_;
  std::string error_;
  std::vector<std::string> logs_;
  std::vector<json> wiredChecks_;
  std::vector<std::string> otaSteps_;
  std::thread thread_;
};

extern BackgroundJob g_job;
char* StartOtaBatch(const json& params);
bool FlashBatchUsbReceiver(BackgroundJob& job, const std::string& serial, int board, bool& skipped);
extern std::mutex g_scanMutex;
char* DispatchFirmware(const std::string& method, const json& params);
}  // namespace xjb::bridge
