#include <gtest/gtest.h>

#include <algorithm>
#include <array>
#include <vector>

#include "bridge/bridge_runtime.hpp"
#include "bridge/ota_batch.hpp"
#include "common/doorman_ota_slot.hpp"

namespace {
using namespace std::chrono_literals;
using FlashResult = std::pair<bool, std::string>;

TEST(OtaBatchTest, RetryDistinguishesStagedFailedAndUnattemptedTargets) {
  xjb::bridge::BackgroundJob job;
  job.BeginStep(0, 5, "left");
  job.OtaStepDone("verified");
  job.BeginStep(1, 5, "right");
  job.OtaStepDone("staged");
  job.BeginStep(2, 5, "waist");
  job.OtaStepDone("current");
  job.BeginStep(3, 5, "repeater");
  job.Fail("radio offline");
  EXPECT_EQ(job.Snapshot().at("otaSteps"),
            nlohmann::json::array({"verified", "staged", "current", "failed", "pending"}));
  job.Reset();
  EXPECT_FALSE(job.Snapshot().contains("otaSteps"));
}

TEST(OtaBatchTest, OrdersBothReceiversAfterTheirTrackersAndWirelessRepeaters) {
  using namespace xjb::bridge;
  const json a = {{"kind","tracker"},{"serial","A"},{"slot",1},{"pairId","tkA"}};
  const json b = {{"kind","tracker"},{"serial","B"},{"slot",1},{"pairId","tkB"}};
  const json usbA = {{"kind","receiver"},{"serial","A"},{"board",0}};
  const json usbB = {{"kind","receiver"},{"serial","B"},{"board",0}};
  const json relay = {{"kind","repeater"},{"serial","A"},{"satId",1},{"deviceSerial","123456789ABCDEF0"},{"board",0}};
  const auto queue = ReadOtaBatch(json::array({usbB,relay,a,usbA,b}), 10, 2);
  std::vector<std::string> order;
  BackgroundJob job;
  {
    auto lease = BackgroundJob::ReserveFlash();
    ExecuteOtaBatch(queue, [&](const OtaTarget& t, size_t i) {
      job.BeginStep(i, queue.size(), t.receiver);
      job.Status(0.5f, "writing");
      EXPECT_NEAR(job.Snapshot()["progress"].get<float>(), (i + 0.5f) / queue.size(), 0.0001f);
      lh::platform::FirmwareFlashLock contender;
      EXPECT_FALSE(contender.TryAcquire(0));
      order.push_back(t.kind == OtaKind::Tracker ? t.pairId : t.kind == OtaKind::Repeater ? t.deviceSerial : t.receiver);
    });
  }
  EXPECT_EQ(order, (std::vector<std::string>{"tkA","tkB","123456789ABCDEF0","B","A"}));
  EXPECT_THROW(ReadOtaBatch(json::array({a,a}), 10, 2), std::runtime_error);
  auto duplicate = b; duplicate["pairId"] = "tkA";
  EXPECT_THROW(ReadOtaBatch(json::array({a,duplicate}), 10, 2), std::runtime_error);
  auto shortId = relay; shortId["deviceSerial"] = "12345678";
  EXPECT_THROW(ReadOtaBatch(json::array({shortId}), 10, 2), std::runtime_error);
  EXPECT_THROW(ReadOtaBatch(json::array({relay,relay}), 10, 2), std::runtime_error);
  EXPECT_THROW(ReadOtaBatch(json::array({usbA,usbA}), 10, 2), std::runtime_error);
  auto alias = usbA; alias["serial"] = "OHDG-A";
  EXPECT_THROW(ReadOtaBatch(json::array({usbA,alias}), 10, 2), std::runtime_error);
  EXPECT_TRUE(OtaUsbSerialMatches("0123456789ABCDEF", "OHDG-0123456789ABCDEF"));
  EXPECT_FALSE(OtaUsbSerialMatches("FEDCBA9889ABCDEF", "OHDG-0123456789ABCDEF"));
  EXPECT_FALSE(OtaUsbSerialMatches("89ABCDEF", "OHDG-0123456789ABCDEF"));
}

TEST(OtaBatchTest, FailedTrackerStopsReceiverStageAndReleasesReservation) {
  using namespace xjb::bridge;
  const auto plan = ReadOtaBatch(json::parse(R"([{"kind":"receiver","serial":"A","board":0},
      {"kind":"tracker","serial":"B","slot":0,"deviceSerial":"TK"}])"), 10, 2);
  int started = 0;
  auto run = [&] {
    auto lease = BackgroundJob::ReserveFlash();
    ExecuteOtaBatch(plan, [&](const OtaTarget&, size_t) {
      ++started;
      throw std::runtime_error("target changed");
    });
  };
  EXPECT_THROW(run(), std::runtime_error);
  EXPECT_EQ(started, 1);
  lh::platform::FirmwareFlashLock next;
  EXPECT_TRUE(next.TryAcquire(0));
}

TEST(WirelessFlashWaitTest, OnlyTheSelectedBindingCanConfirmPowerOff) {
  std::array<uint8_t, 61> page{};
  const int slot = 7;
  page[10] = page[11] = 1;
  page[12] = 0x42;
  auto presence = [&] {
    return lh::radio::OtaSlotPresence(page.data(), slot, [](const uint8_t* id) { return id[0] == 0x42; });
  };
  using lh::radio::SlotPresence;
  EXPECT_EQ(presence(), SlotPresence::Online);
  page[60] = 1;
  EXPECT_EQ(presence(), SlotPresence::Changed);
  page[60] = 0;
  page[11] = 0;
  EXPECT_EQ(presence(), SlotPresence::Offline);
  page[12] = 0x43;
  EXPECT_EQ(presence(), SlotPresence::Changed);
  page[12] = 0x42;
  page[10] = 0;
  EXPECT_EQ(presence(), SlotPresence::Changed);
}

TEST(WirelessFlashWaitTest, StagedPowerOffRequiresPositiveOfflineEvidenceBeforeReleasingWriter) {
  using lh::radio::SlotPresence;
  struct Scenario { std::vector<SlotPresence> observations; bool confirmed; int sends; };
  const Scenario scenarios[] = {
      {{SlotPresence::Online, SlotPresence::Unknown, SlotPresence::Offline}, true, 1},
      {{SlotPresence::Online, SlotPresence::Changed}, false, 1},
      {{SlotPresence::Unknown}, false, 0},
      {{SlotPresence::Changed}, false, 0},
      {{SlotPresence::Online}, false, 3},
  };
  for (const auto& scenario : scenarios) {
    auto reservation = xjb::bridge::BackgroundJob::ReserveFlash();
    double now = 0;
    size_t reads = 0;
    int sends = 0;
    const bool ok = lh::radio::ConfirmStagedPowerOff(
        [&] { return scenario.observations[std::min(reads++, scenario.observations.size() - 1)]; },
        [&] { ++sends; }, [&] {
          lh::platform::FirmwareFlashLock contender;
          EXPECT_FALSE(contender.TryAcquire(0));
          now += 1;
        }, [&] { return now; });
    EXPECT_EQ(ok, scenario.confirmed);
    EXPECT_EQ(sends, scenario.sends);
  }
}

TEST(WirelessFlashWaitTest, SelectionReservesTheHardwareBeforeOpeningHandles) {
  auto reservation = xjb::bridge::BackgroundJob::ReserveFlash();
  EXPECT_THROW(xjb::bridge::BackgroundJob::ReserveFlash(), std::runtime_error);
  lh::platform::FirmwareFlashLock observer;
  EXPECT_FALSE(observer.TryAcquire(0));
  reservation.reset();
  EXPECT_TRUE(observer.TryAcquire(0));
}

TEST(WirelessFlashWaitTest, TimeoutHoldsFlashLockUntilWriterAcknowledgesStop) {
  xjb::bridge::BackgroundJob job;
  std::promise<FlashResult> writer;
  auto completion = writer.get_future();
  std::promise<void> stop;
  auto stopRequested = stop.get_future();
  auto operation = std::async(std::launch::async, [&] {
    lh::platform::FirmwareFlashLock lock;
    if (!lock.TryAcquire()) return FlashResult{false, "could not start test flash"};
    return job.WaitForWirelessFlash(completion, [&] { stop.set_value(); }, 0ms);
  });
  EXPECT_EQ(stopRequested.wait_for(2s), std::future_status::ready);
  EXPECT_EQ(operation.wait_for(10ms), std::future_status::timeout);
  lh::platform::FirmwareFlashLock secondWriter;
  EXPECT_FALSE(secondWriter.TryAcquire(0));
  writer.set_value({false, "device disconnected"});
  auto result = operation.get();
  EXPECT_FALSE(result.first);
  EXPECT_NE(result.second.find("device disconnected"), std::string::npos);
  EXPECT_TRUE(secondWriter.TryAcquire(0));
}

TEST(WirelessFlashWaitTest, KeepsConfirmedResultWhenCompletionRacesWithStop) {
  xjb::bridge::BackgroundJob job;
  std::promise<FlashResult> writer;
  auto completion = writer.get_future();
  const FlashResult installed{true, "restarting"};
  EXPECT_EQ(job.WaitForWirelessFlash(completion, [&] { writer.set_value(installed); }, 0ms), installed);
}

TEST(WirelessFlashWaitTest, CancellationExceptionStillWaitsForWriterAndKeepsBothLeases) {
  xjb::bridge::BackgroundJob job;
  std::promise<FlashResult> worker;
  auto done = worker.get_future();
  std::promise<void> stop;
  auto stopping = stop.get_future();
  auto run = std::async(std::launch::async, [&] {
    auto permit = job.ReserveFlash();
    return job.WaitForWirelessFlash(done, [&] {
      stop.set_value();
      throw std::runtime_error("stop failed");
    }, 0ms);
  });
  EXPECT_EQ(stopping.wait_for(3s), std::future_status::ready);
  EXPECT_EQ(run.wait_for(10ms), std::future_status::timeout);
  lh::platform::TrackingUsbLease driver;
  EXPECT_FALSE(driver.TryAcquire());
  EXPECT_TRUE(lh::platform::FirmwareFlashLock::IsLocked());
  worker.set_value({false, "writer drained"});
  EXPECT_THROW(run.get(), std::runtime_error);
  EXPECT_TRUE(driver.TryAcquire());
}

TEST(WirelessFlashWaitTest, CompletedUpdateDoesNotRequestStop) {
  xjb::bridge::BackgroundJob job;
  std::promise<FlashResult> writer;
  auto completion = writer.get_future();
  const FlashResult staged{true, "turnOn"};
  writer.set_value(staged);
  EXPECT_EQ(job.WaitForWirelessFlash(completion, [] { ADD_FAILURE() << "unexpected stop"; }, 0ms), staged);
}
}  // namespace
