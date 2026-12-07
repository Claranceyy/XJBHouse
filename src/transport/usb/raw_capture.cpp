#include "raw_capture.hpp"

#include <zlib.h>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <limits>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

namespace lh::usb {
namespace {
constexpr char kMagic[8] = {'L', 'H', 'R', 'A', 'W', '0', '0', '1'};
constexpr size_t kMaxQueuedReports = 32768;

gzFile OpenGz(const std::string& path, const char* mode) {
#ifdef _WIN32
  return gzopen_w(std::filesystem::u8path(path).wstring().c_str(), mode);
#else
  return gzopen(path.c_str(), mode);
#endif
}

template <typename T>
void Append(std::string& out, T v) { out.append(reinterpret_cast<const char*>(&v), sizeof v); }
void AppendString(std::string& out, const std::string& s) {
  Append<uint32_t>(out, uint32_t(s.size()));
  out += s;
}

template <typename T>
bool R(gzFile f, T& v) { return gzread(f, &v, sizeof v) == int(sizeof v); }
bool RS(gzFile f, std::string& s) {
  uint32_t n;
  if (!R(f, n) || n > (64u << 20)) return false;
  s.resize(n);
  return n == 0 || gzread(f, s.data(), n) == int(n);
}

std::string EndpointRecord(const EndpointInfo& e) {
  std::string r;
  Append<uint8_t>(r, 1);
  Append(r, e.ep); Append(r, e.vid); Append(r, e.pid); Append(r, e.iface); Append(r, uint8_t(e.kind));
  AppendString(r, e.serial);
  Append(r, e.gyroRange); Append(r, e.accelRange);
  AppendString(r, e.configJson);
  return r;
}
}  // namespace

RawCaptureWriter::File::~File() {
  if (gz) gzclose(gzFile(gz));
}

RawCaptureWriter::~RawCaptureWriter() {
  Close();
  SetRecent("");
  StopWorker();
}

void RawCaptureWriter::EnsureWorkerStarted() {
  std::lock_guard qlock(queueMutex_);
  if (workerRunning_) return;
  stopWorker_ = false;
  pending_.reserve(4096);
  workerRunning_ = true;
  worker_ = std::thread([this] { WorkerMain(); });
}

void RawCaptureWriter::StopWorker() {
  std::thread t;
  {
    std::lock_guard qlock(queueMutex_);
    if (!workerRunning_ && !worker_.joinable()) return;
    stopWorker_ = true;
    queueCv_.notify_all();
    t = std::move(worker_);
  }
  if (t.joinable()) t.join();
  std::lock_guard qlock(queueMutex_);
  workerRunning_ = false;
  pending_.clear();
  flushCv_.notify_all();
}

void RawCaptureWriter::FlushWorker() {
  std::unique_lock qlock(queueMutex_);
  if (!workerRunning_) return;
  const uint64_t target = ++flushRequested_;
  queueCv_.notify_one();
  flushCv_.wait(qlock, [&] { return flushCompleted_ >= target || !workerRunning_; });
}

void RawCaptureWriter::WorkerMain() {
#ifdef _WIN32
  SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
#endif
  std::vector<QueuedItem> batch;
  batch.reserve(4096);
  std::string recBuf;
  recBuf.reserve(256);
  for (;;) {
    batch.clear();
    uint64_t pendingFlush = 0;
    {
      std::unique_lock qlock(queueMutex_);
      queueCv_.wait(qlock, [&] {
        return !pending_.empty() || flushCompleted_ < flushRequested_ || stopWorker_;
      });
      if (pending_.empty() && flushCompleted_ >= flushRequested_ && stopWorker_) break;
      batch.swap(pending_);
      pendingFlush = flushRequested_;
    }
    if (!batch.empty()) {
      std::lock_guard lock(mutex_);
      for (const auto& item : batch) {
        if (item.kind == QueuedItem::Kind::Endpoint) {
          endpoints_[item.endpoint.ep] = item.endpoint;
          if (main_) PutEndpoint(*main_, item.endpoint);
          if (recent_) PutEndpoint(*recent_, item.endpoint);
        } else {
          if (!main_ && recentDir_.empty()) continue;
          if (!recentDir_.empty() &&
              (!recent_ || item.hostTime - recentStart_ >= recentSeconds_ || item.hostTime < recentStart_)) {
            Rotate(item.hostTime);
          }
          recBuf.clear();
          Append<uint8_t>(recBuf, 2);
          Append(recBuf, item.hostTime);
          Append(recBuf, item.ep);
          Append<uint8_t>(recBuf, item.last ? 1 : 0);
          Append<uint16_t>(recBuf, item.len);
          const uint8_t* bytes = item.len <= item.inlineData.size()
                                     ? item.inlineData.data()
                                     : item.overflowData.data();
          if (item.len > 0 && bytes) recBuf.append(reinterpret_cast<const char*>(bytes), item.len);
          if (main_) Put(*main_, recBuf.data(), recBuf.size());
          if (recent_) Put(*recent_, recBuf.data(), recBuf.size());
        }
      }
    }
    if (pendingFlush > 0) {
      std::lock_guard qlock(queueMutex_);
      if (pendingFlush > flushCompleted_) flushCompleted_ = pendingFlush;
      flushCv_.notify_all();
    }
  }
}

bool RawCaptureWriter::IsOpen() const {
  std::lock_guard lock(mutex_);
  return main_ != nullptr;
}

void RawCaptureWriter::Put(File& f, const void* data, size_t n) {
  if (!f.gz) return;
  if (gzwrite(gzFile(f.gz), data, unsigned(n)) != int(n)) failed_ = true;
}

void RawCaptureWriter::PutEndpoint(File& f, const EndpointInfo& e) {
  const std::string r = EndpointRecord(e);
  Put(f, r.data(), r.size());
}

bool RawCaptureWriter::Open(const std::string& path) {
  Close();
  EnsureWorkerStarted();
  std::lock_guard lock(mutex_);
  failed_ = false;
  auto f = std::make_unique<File>();
  f->path = path;
  f->gz = OpenGz(path, "wb1");  // fast: runs on low-priority background thread
  if (!f->gz) { failed_ = true; return false; }
  Put(*f, kMagic, 8);
  if (failed_) return false;
  main_ = std::move(f);
  active_.store(true, std::memory_order_release);
  return true;
}

void RawCaptureWriter::Close() {
  FlushWorker();
  std::lock_guard lock(mutex_);
  if (main_ && main_->gz && gzclose(gzFile(main_->gz)) != Z_OK) failed_ = true;
  if (main_) main_->gz = nullptr;
  main_.reset();
  active_.store(!recentDir_.empty(), std::memory_order_release);
}

void RawCaptureWriter::WriteEndpoint(const EndpointInfo& e) {
  {
    std::lock_guard qlock(queueMutex_);
    if (workerRunning_) {
      QueuedItem item;
      item.kind = QueuedItem::Kind::Endpoint;
      item.endpoint = e;
      pending_.push_back(std::move(item));
      queueCv_.notify_one();
      return;
    }
  }
  std::lock_guard lock(mutex_);
  endpoints_[e.ep] = e;
  if (main_) PutEndpoint(*main_, e);
  if (recent_) PutEndpoint(*recent_, e);
}

void RawCaptureWriter::WriteReport(double hostTime, uint16_t ep, bool last, const uint8_t* data, size_t len) {
  if (!active_.load(std::memory_order_acquire)) return;
  if (len > std::numeric_limits<uint16_t>::max()) { failed_ = true; return; }
  QueuedItem item;
  item.kind = QueuedItem::Kind::Report;
  item.hostTime = hostTime;
  item.ep = ep;
  item.last = last;
  item.len = uint16_t(len);
  if (len > 0 && data) {
    if (len <= item.inlineData.size()) {
      std::memcpy(item.inlineData.data(), data, len);
    } else {
      item.overflowData.assign(data, data + len);
    }
  }
  std::lock_guard qlock(queueMutex_);
  if (!workerRunning_) return;
  if (pending_.size() >= kMaxQueuedReports) return;  // never stall the USB read thread on slow disk
  pending_.push_back(std::move(item));
  const size_t sz = pending_.size();
  if (sz == 1 || (sz & 31) == 0) queueCv_.notify_one();
}

// The next recent segment, dropping the oldest past recentKeep_ (under mutex_).
void RawCaptureWriter::Rotate(double hostTime) {
  recent_.reset();
  std::error_code ec;
  while (int(recentFiles_.size()) >= recentKeep_) {
    std::filesystem::remove(std::filesystem::u8path(recentFiles_.front()), ec);
    recentFiles_.pop_front();
  }
  auto f = std::make_unique<File>();
  f->path = recentDir_ + "/recent-" + std::to_string(recentIndex_++ % (recentKeep_ + 1)) + ".lhraw";
  f->gz = OpenGz(f->path, "wb1");
  recentStart_ = hostTime;
  if (!f->gz) return;  // tried again at the next segment
  Put(*f, kMagic, 8);
  for (const auto& [ep, e] : endpoints_) PutEndpoint(*f, e);
  recentFiles_.push_back(f->path);
  recent_ = std::move(f);
}

void RawCaptureWriter::SetRecent(const std::string& dir, double seconds, int keep) {
  FlushWorker();
  if (!dir.empty()) EnsureWorkerStarted();
  std::lock_guard lock(mutex_);
  recent_.reset();
  std::error_code ec;
  for (const auto& p : recentFiles_) std::filesystem::remove(std::filesystem::u8path(p), ec);
  recentFiles_.clear();
  recentDir_ = dir;
  recentSeconds_ = seconds;
  recentKeep_ = std::max(keep, 2);
  recentStart_ = -1;
  active_.store(main_ != nullptr || !recentDir_.empty(), std::memory_order_release);
  if (dir.empty()) return;
  std::filesystem::create_directories(std::filesystem::u8path(dir), ec);
  // Leftovers from an earlier run: an older session, not this one.
  for (const auto& e : std::filesystem::directory_iterator(std::filesystem::u8path(dir), ec))
    if (e.path().filename().string().rfind("recent-", 0) == 0) std::filesystem::remove(e.path(), ec);
}

bool RawCaptureWriter::SaveRecent(const std::string& path, std::string* error) {
  FlushWorker();
  std::lock_guard lock(mutex_);
  if (recentFiles_.empty()) {
    if (error) *error = "nothing recorded yet";
    return false;
  }
  // Close the segment being written (its gzip member complete), join them all, start the next one.
  const double start = recentStart_;
  recent_.reset();
  std::ofstream out(std::filesystem::u8path(path), std::ios::binary);
  for (const auto& p : recentFiles_) {
    std::ifstream in(std::filesystem::u8path(p), std::ios::binary);
    out << in.rdbuf();
  }
  out.close();
  // A fresh segment from here (the endpoints again), keeping the ones saved for the next save.
  recentStart_ = start;
  Rotate(start);
  if (!out) {
    if (error) *error = "couldn't write " + path;
    return false;
  }
  return true;
}

RawCaptureReader::~RawCaptureReader() {
  if (gz_) gzclose(gzFile(gz_));
}

bool RawCaptureReader::Open(const std::string& path) {
  if (gz_) gzclose(gzFile(gz_));
  gzFile f = OpenGz(path, "rb");  // plain files too (gzread passes them through)
  gz_ = f;
  if (!f) return false;
  gzbuffer(f, 1 << 18);
  char m[8];
  if (gzread(f, m, 8) == 8 && std::memcmp(m, kMagic, 8) == 0) return true;
  gzclose(f);
  gz_ = nullptr;
  return false;
}

bool RawCaptureReader::ReadAll(const std::function<void(const EndpointInfo&)>& onEndpoint,
                               const std::function<void(const RawReport&)>& onReport) {
  if (!gz_) return false;
  gzFile f = gzFile(gz_);
  std::map<uint16_t, std::string> seen;  // ep -> its record: a joined file repeats them at every segment
  uint8_t type;
  while (R(f, type)) {
    if (type == uint8_t(kMagic[0])) {  // the next joined file's header
      char m[7];
      if (gzread(f, m, 7) != 7 || std::memcmp(m, kMagic + 1, 7) != 0) return false;
    } else if (type == 1) {
      EndpointInfo e;
      uint8_t kind;
      if (!(R(f, e.ep) && R(f, e.vid) && R(f, e.pid) && R(f, e.iface) && R(f, kind) && RS(f, e.serial) &&
            R(f, e.gyroRange) && R(f, e.accelRange) && RS(f, e.configJson)))
        return false;
      if (kind > uint8_t(EndpointKind::Buttons) || e.gyroRange < -1 || e.gyroRange > 3 ||
          e.accelRange < -1 || e.accelRange > 3) return false;
      e.kind = EndpointKind(kind);
      std::string record = EndpointRecord(e);
      auto& before = seen[e.ep];
      if (before == record) continue;  // the same endpoint again
      before = std::move(record);
      onEndpoint(e);
    } else if (type == 2) {
      RawReport r;
      uint8_t last;
      uint16_t len;
      if (!(R(f, r.hostTime) && R(f, r.ep) && R(f, last) && R(f, len))) return false;
      if (!std::isfinite(r.hostTime) || last > 1) return false;
      r.lastInBatch = last != 0;
      r.data.resize(len);
      if (len && gzread(f, r.data.data(), len) != int(len)) return false;
      onReport(r);
    } else {
      return false;
    }
  }
  int err = Z_OK;
  gzerror(f, &err);
  return err == Z_OK || err == Z_BUF_ERROR;  // a recording cut short (vrserver killed) ends mid-record
}

}  // namespace lh::usb
