#include <gtest/gtest.h>

#include <array>
#include <chrono>
#include <cstdint>
#include <fstream>
#include <string>
#include <thread>
#include <vector>

#include <nlohmann/json.hpp>

#include "common/doorman_channel_settings.hpp"
#include "common/slimevr_flash.hpp"
#include "drives.hpp"
#include "platform/firmware_access.hpp"
#include "radio.hpp"
#include "receiver_update.hpp"
#include "system.hpp"
#include "wired_verification.hpp"

namespace openhouse::installer {
fs::path StockRadioImageExact(const fs::path& steamvr, uint32_t hwid);
}

namespace {
using namespace openhouse::installer;

class WiredReadbackTest : public testing::Test {
 protected:
  static constexpr uint32_t stock = 0x5D27B2A9, dm = 0x6A00002E;
  WiredDevice target{"LHR-01234567", 0x2300, {0x84020109, "Tracker", RadioFamily::Newer, true}, 0, false};
  int scans = 0, runtimeChecks = 0, stopAt = 0;

  WiredReadback Run(uint32_t expected, std::vector<WiredDevice> samples, bool duplicate = false) {
    return VerifyWiredRadio(target, expected, [&] {
      const auto& sample = samples[std::min(size_t(scans++), samples.size() - 1)];
      if (sample.serial.empty()) return std::vector<WiredDevice>{};
      if (duplicate) return std::vector<WiredDevice>{sample, sample};
      return std::vector<WiredDevice>{sample};
    }, [&] { return ++runtimeChecks == stopAt; },
    [](auto delay) { EXPECT_GT(delay.count(), 0); }, [](int, uint32_t) {});
  }
  WiredDevice Reading(uint32_t version) {
    auto dev = target;
    dev.radioVersion = version;
    return dev;
  }
};

TEST_F(WiredReadbackTest, SuccessfulWatchmanButDoormanStillRunning) {
  std::string why;
  EXPECT_EQ(ClassifyWatchmanOutput(0, {"Found 1 matching device", "Sending reset command",
      "Successfully updated firmware.", "Waiting for firmware to apply update...", "Done"}, &why), WatchmanOutcome::Ok);
  auto old = Reading(dm);
  const auto result = Run(stock, {old, old, old, old});
  EXPECT_EQ(result.outcome, WiredOutcome::Mismatch);
  EXPECT_EQ(result.expected, stock);
  EXPECT_EQ(result.observed, dm);
  EXPECT_EQ(scans, 17);
}

TEST_F(WiredReadbackTest, LateReconnectBothDirectionsAndConsecutiveSamples) {
  for (const auto to : {dm, stock}) {
    const auto before = Reading(to == dm ? stock : dm);
    auto after = Reading(to);
    scans = 0;
    EXPECT_EQ(Run(to, {before, before, {}, Reading(0), after, {}, after, after}).outcome, WiredOutcome::Verified);
    EXPECT_EQ(scans, 8);
  }
}

TEST_F(WiredReadbackTest, UnknownUnstableOrDifferentDeviceNeverConfirms) {
  const auto good = Reading(dm);
  for (int n = 0; n < 8; ++n) {
    auto other = good;
    if (n == 0) other.serial = "LHR-76543210";
    if (n == 1) other.pid = 0x2301;
    if (n == 2) other.model.hwid++;
    if (n == 3) other.bootloader = true;
    if (n == 4) other.radioVersion = 0;
    if (n == 5) other.radioVersion = UINT32_MAX;
    if (n == 6) other.model.family = RadioFamily::Tracker10;
    if (n == 7) other = {};
    scans = 0;
    EXPECT_EQ(Run(dm, {good, other}).outcome, WiredOutcome::Pending);
  }
  EXPECT_EQ(Run(dm, {good}, true).outcome, WiredOutcome::Pending);
  std::vector<WiredDevice> unstable(17, Reading(stock));
  unstable.back() = good;
  scans = 0;
  EXPECT_EQ(Run(dm, unstable).outcome, WiredOutcome::Pending);
  scans = 0;
  EXPECT_EQ(Run(0, {good}).outcome, WiredOutcome::Pending);
  target.serial = "(bootloader)";
  EXPECT_EQ(Run(dm, {good}).outcome, WiredOutcome::Pending);
  EXPECT_EQ(scans, 0);
}

TEST_F(WiredReadbackTest, RuntimeReappearanceBeforeOrDuringReadStopsImmediately) {
  for (stopAt = 1; stopAt <= 4; ++stopAt) {
    scans = runtimeChecks = 0;
    EXPECT_EQ(Run(dm, {Reading(dm)}).outcome, WiredOutcome::Pending);
    EXPECT_EQ(scans, stopAt / 2);
  }
}

// ---- F1: ClassifyWatchmanOutput ----

TEST(WatchmanOutputTest, RecognizesPositiveCompletionOnZeroExit) {
  std::string reason = "stale";
  EXPECT_EQ(ClassifyWatchmanOutput(
                0,
                {
                    "Searching for matching devices...",
                    "Attempting to update LHR-4B7A3AB9...",
                    "Sending firmware...",
                    "Waiting for firmware to apply update...",
                    "Done",
                },
                &reason),
            WatchmanOutcome::Ok);
  EXPECT_TRUE(reason.empty());

  EXPECT_EQ(ClassifyWatchmanOutput(0, {"Successfully updated firmware."}, &reason), WatchmanOutcome::Ok);
  EXPECT_TRUE(reason.empty());

  EXPECT_EQ(ClassifyWatchmanOutput(0, {"Waiting for firmware to apply update... Done"}, &reason),
            WatchmanOutcome::Ok);
  EXPECT_EQ(ClassifyWatchmanOutput(0, {"Waiting for firmware to apply update...Done"}, &reason),
            WatchmanOutcome::Ok);
}

TEST(WatchmanOutputTest, DetectsWrongModeEvenWhenExitCodeIsZero) {
  std::string reason;
  EXPECT_EQ(ClassifyWatchmanOutput(
                0,
                {
                    "Searching for matching devices...",
                    "Attempting to update LHR-4B7A3AB9...",
                    "Waiting for firmware to apply update...",
                    "Device LHR-4B7A3AB9 reconnected in the wrong mode",
                },
                &reason),
            WatchmanOutcome::WrongMode);
  EXPECT_NE(reason.find("reconnected in the wrong mode"), std::string::npos);

  // WrongMode must win even if a trailing "Done" line appears.
  EXPECT_EQ(ClassifyWatchmanOutput(
                0,
                {
                    "Device LHR-4B7A3AB9 reconnected in the wrong mode",
                    "Done",
                },
                &reason),
            WatchmanOutcome::WrongMode);
}

TEST(WatchmanOutputTest, DetectsNotFoundSkippedAndErrorLinesOnZeroExit) {
  std::string reason;
  EXPECT_EQ(ClassifyWatchmanOutput(0, {"Searching...", "Found 0 matching devices"}, &reason),
            WatchmanOutcome::NotFound);
  EXPECT_NE(reason.find("Found 0 matching devices"), std::string::npos);

  EXPECT_EQ(ClassifyWatchmanOutput(0, {"Skipping device LHR-4B7A3AB9 (already up to date)", "Done"}, &reason),
            WatchmanOutcome::Skipped);
  EXPECT_NE(reason.find("Skipping"), std::string::npos);

  EXPECT_EQ(ClassifyWatchmanOutput(0, {"Error: invalid firmware header", "Done"}, &reason),
            WatchmanOutcome::Failed);
  EXPECT_NE(reason.find("Error:"), std::string::npos);

  EXPECT_EQ(ClassifyWatchmanOutput(0, {"Failed to send image"}, &reason), WatchmanOutcome::Failed);
  EXPECT_EQ(ClassifyWatchmanOutput(0, {"Unable to read image"}, &reason), WatchmanOutcome::Failed);

  // Explicit target success must win when unrelated USB devices logged "Skipping ...",
  // and usernames/paths containing "failed" must not trigger a false failure.
  EXPECT_EQ(ClassifyWatchmanOutput(
                0,
                {
                    "Loading C:\\Users\\failed_user\\doorman.fw",
                    "Skipping device LHR-OTHER001",
                    "Successfully updated firmware",
                },
                &reason),
            WatchmanOutcome::Ok);
}

TEST(WatchmanOutputTest, NonZeroExitCodeIsAlwaysFailed) {
  std::string reason;
  EXPECT_EQ(ClassifyWatchmanOutput(20, {"Unable to read image"}, &reason), WatchmanOutcome::Failed);
  EXPECT_EQ(reason, "Unable to read image");

  EXPECT_EQ(ClassifyWatchmanOutput(22, {"Device LHR-4B7A3AB9 did not reconnect"}, &reason),
            WatchmanOutcome::Failed);
  EXPECT_EQ(reason, "Device LHR-4B7A3AB9 did not reconnect");

  EXPECT_EQ(ClassifyWatchmanOutput(1, {"Done"}, &reason), WatchmanOutcome::Failed);

  EXPECT_EQ(ClassifyWatchmanOutput(-1, {}, &reason), WatchmanOutcome::Failed);
  EXPECT_FALSE(reason.empty());
}

TEST(WatchmanOutputTest, ZeroExitWithoutPositiveMarkerIsFailed) {
  std::string reason;
  EXPECT_EQ(ClassifyWatchmanOutput(0, {}, &reason), WatchmanOutcome::Failed);
  EXPECT_FALSE(reason.empty());

  EXPECT_EQ(ClassifyWatchmanOutput(0, {"Searching for matching devices...", "Attempting to update LHR-4B7A3AB9..."},
                                   &reason),
            WatchmanOutcome::Failed);
  EXPECT_EQ(reason, "Attempting to update LHR-4B7A3AB9...");

  EXPECT_EQ(ClassifyWatchmanOutput(0, {"Not Done"}, &reason), WatchmanOutcome::Failed);
}

// ---- F4: WriteUf2Blocks ----

TEST(Uf2TailWriteTest, WritesBulk8KiBChunksThen512ByteTailBlocks) {
  // 20480 = 2 * 8192 + 8 * 512
  std::vector<uint8_t> data(20480);
  for (size_t i = 0; i < data.size(); ++i) data[i] = static_cast<uint8_t>((i * 37u + 11u) & 0xFFu);

  std::vector<size_t> chunkSizes;
  std::vector<bool> finalFlags;
  std::vector<uint8_t> received;
  float lastProgress = 0.0f;

  const bool ok = WriteUf2Blocks(
      data,
      [&](const uint8_t* ptr, size_t size, bool isFinal) {
        chunkSizes.push_back(size);
        finalFlags.push_back(isFinal);
        received.insert(received.end(), ptr, ptr + size);
        return true;
      },
      [&](float p) { lastProgress = p; });

  ASSERT_TRUE(ok);
  EXPECT_EQ(received, data);
  EXPECT_FLOAT_EQ(lastProgress, 1.0f);
  const std::vector<size_t> expectedSizes = {8192, 8192, 512, 512, 512, 512, 512, 512, 512, 512};
  EXPECT_EQ(chunkSizes, expectedSizes);
  for (size_t i = 0; i + 1 < finalFlags.size(); ++i) EXPECT_FALSE(finalFlags[i]);
  ASSERT_FALSE(finalFlags.empty());
  EXPECT_TRUE(finalFlags.back());
}

TEST(Uf2TailWriteTest, ExactMultipleOf8KiBStillSplitsFinal8KiBInto512ByteBlocks) {
  std::vector<uint8_t> data(16384, 0x5Au);
  std::vector<size_t> chunkSizes;
  ASSERT_TRUE(WriteUf2Blocks(data, [&](const uint8_t*, size_t size, bool) {
    chunkSizes.push_back(size);
    return true;
  }));
  ASSERT_EQ(chunkSizes.size(), 17u);
  EXPECT_EQ(chunkSizes[0], 8192u);
  for (size_t i = 1; i < chunkSizes.size(); ++i) EXPECT_EQ(chunkSizes[i], 512u);
}

TEST(Uf2TailWriteTest, FailureBeforeFinalBlockFailsImmediately) {
  std::vector<uint8_t> data(20480, 0xA5u);

  // Fail on bulk chunk 0.
  int calls = 0;
  EXPECT_FALSE(WriteUf2Blocks(data, [&](const uint8_t*, size_t, bool) {
    ++calls;
    return false;
  }));
  EXPECT_EQ(calls, 1);

  // Fail on the second-to-last 512-byte tail block (call index 8 out of 0..9).
  calls = 0;
  EXPECT_FALSE(WriteUf2Blocks(data, [&](const uint8_t*, size_t, bool isFinal) {
    const int idx = calls++;
    EXPECT_FALSE(isFinal);
    return idx != 8;
  }));
  EXPECT_EQ(calls, 9);
}

TEST(Uf2TailWriteTest, Final512ByteBlockDetachIsTolerated) {
  std::vector<uint8_t> data(20480, 0x3Cu);
  int calls = 0;
  float lastProgress = 0.0f;

  // Simulate Windows WriteFile returning ERROR_GEN_FAILURE on the final 512-byte UF2 block
  // because the bootloader auto-resets immediately upon receiving the last block.
  const bool ok = WriteUf2Blocks(
      data,
      [&](const uint8_t*, size_t size, bool isFinal) {
        ++calls;
        if (isFinal) {
          EXPECT_EQ(size, 512u);
          return false;
        }
        return true;
      },
      [&](float p) { lastProgress = p; },
      /*tolerateFinalBlockDetach=*/true);

  EXPECT_TRUE(ok);
  EXPECT_EQ(calls, 10);
  EXPECT_FLOAT_EQ(lastProgress, 1.0f);

  // With tolerance disabled, final block error must fail.
  EXPECT_FALSE(WriteUf2Blocks(
      data,
      [&](const uint8_t*, size_t, bool isFinal) { return !isFinal; },
      nullptr,
      /*tolerateFinalBlockDetach=*/false));
}

TEST(Uf2TailWriteTest, EmptyDataFails) {
  std::vector<uint8_t> empty;
  EXPECT_FALSE(WriteUf2Blocks(empty, [](const uint8_t*, size_t, bool) { return true; }));
}

// ---- F8: SelectBaseStationImage ----

TEST(BaseStationImageSelectionTest, PrefersBuildJsonCommitOverNewerOrLexicographicallyLarger) {
  const std::vector<BaseStationImageCandidate> candidates = {
      {Path("/pkg/firmwares/basestation/lhbs-20261205-02536d9.bin"), 2000},
      {Path("/pkg/firmwares/basestation/lhbs-20261118-35680a1.bin"), 1000},
      {Path("/pkg/firmwares/basestation/README.txt"), 9999},
  };
  // Full 40-char git SHA from BUILD.json: must match 7-char prefix case-insensitively.
  EXPECT_EQ(SelectBaseStationImage(candidates, "35680a1deadbeef0123456789abcdef012345678"),
            Path("/pkg/firmwares/basestation/lhbs-20261118-35680a1.bin"));
  EXPECT_EQ(SelectBaseStationImage(candidates, "35680A1"),
            Path("/pkg/firmwares/basestation/lhbs-20261118-35680a1.bin"));
}

TEST(BaseStationImageSelectionTest, FallsBackToNewestMtimeThenLexicographicalFilename) {
  const std::vector<BaseStationImageCandidate> differentMtime = {
      {Path("/fw/lhbs-20261205-02536d9.bin"), 1000},
      {Path("/fw/lhbs-20261205-35680a1.bin"), 2000},
  };
  EXPECT_EQ(SelectBaseStationImage(differentMtime, ""), Path("/fw/lhbs-20261205-35680a1.bin"));
  EXPECT_EQ(SelectBaseStationImage(differentMtime, "fffffff"), Path("/fw/lhbs-20261205-35680a1.bin"));

  const std::vector<BaseStationImageCandidate> tiedMtime = {
      {Path("/fw/lhbs-20261205-02536d9.bin"), 5000},
      {Path("/fw/lhbs-20261205-35680a1.bin"), 5000},
  };
  EXPECT_EQ(SelectBaseStationImage(tiedMtime, ""), Path("/fw/lhbs-20261205-35680a1.bin"));
}

TEST(BaseStationImageSelectionTest, IgnoresNonBinFilesAndEmptyList) {
  EXPECT_TRUE(SelectBaseStationImage(std::vector<BaseStationImageCandidate>{}, "35680a1").empty());
  const std::vector<BaseStationImageCandidate> nonBins = {
      {Path("/fw/lhbs-20261205-35680a1.txt"), 5000},
      {Path("/fw/BUILD.json"), 6000},
  };
  EXPECT_TRUE(SelectBaseStationImage(nonBins, "35680a1").empty());
}

TEST(BaseStationImageSelectionTest, FilesystemOverloadUsesAdjacentBuildJson) {
  const auto stamp = std::to_string(std::chrono::steady_clock::now().time_since_epoch().count());
  const fs::path root = fs::temp_directory_path() / ("xjb-bs-select-test-" + stamp);
  const fs::path bsDir = root / "firmwares" / "basestation";
  std::error_code ec;
  ASSERT_TRUE(fs::create_directories(bsDir, ec));

  const fs::path oldBin = bsDir / "lhbs-20261205-02536d9.bin";
  const fs::path targetBin = bsDir / "lhbs-20261205-35680a1.bin";
  const fs::path noteTxt = bsDir / "notes.txt";
  {
    std::ofstream(oldBin, std::ios::binary) << "old";
    std::ofstream(targetBin, std::ios::binary) << "new";
    std::ofstream(noteTxt, std::ios::binary) << "ignore";
    std::ofstream(root / "BUILD.json", std::ios::binary)
        << R"({"version":"1.3.5","source_commit":"35680a1abcdef012345678901234567890abcdef"})";
  }

  // With BUILD.json pointing to 35680a1, selects targetBin deterministically.
  EXPECT_EQ(SelectBaseStationImage(bsDir), targetBin);

  // Even if BUILD.json points to 02536d9, honors BUILD.json commit preference.
  {
    std::ofstream(root / "BUILD.json", std::ios::binary | std::ios::trunc)
        << R"({"version":"1.3.5","source_commit":"02536d9abcdef012345678901234567890abcdef"})";
  }
  EXPECT_EQ(SelectBaseStationImage(bsDir), oldBin);

  // Without BUILD.json, falls back cleanly to mtime / lexicographical filename (never notes.txt).
  fs::remove(root / "BUILD.json", ec);
  const fs::path picked = SelectBaseStationImage(bsDir);
  EXPECT_TRUE(picked == oldBin || picked == targetBin);
  EXPECT_EQ(picked.extension(), ".bin");

  fs::remove_all(root, ec);
}

// ---- Stability regression tests: RunProcess timeout, ParsePolicy, StockRadioImageExact, FirmwareFlashLock ----

TEST(RunProcessStabilityTest, KillsProcessThatExceedsTimeoutAndReportsTimeoutLine) {
  std::vector<std::string> lines;
  const auto t0 = std::chrono::steady_clock::now();
#ifdef _WIN32
  const std::vector<std::string> argv = {"ping.exe", "-n", "20", "127.0.0.1"};
#else
  const std::vector<std::string> argv = {"sleep", "10"};
#endif
  const int rc = RunProcess(argv, [&](const std::string& l) { lines.push_back(l); }, 250);
  const auto elapsedMs =
      std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - t0).count();

  EXPECT_EQ(rc, 124);
  EXPECT_LT(elapsedMs, 5000);
  bool sawTimeoutLine = false;
  for (const auto& l : lines) {
    if (l.find("timed out") != std::string::npos) {
      sawTimeoutLine = true;
      break;
    }
  }
  EXPECT_TRUE(sawTimeoutLine);

  std::string reason;
  EXPECT_EQ(ClassifyWatchmanOutput(rc, lines, &reason), WatchmanOutcome::Failed);
  EXPECT_NE(reason.find("timed out"), std::string::npos);
}

TEST(RunProcessStabilityTest, QuickCommandSucceedsAndCapturesOutput) {
  std::vector<std::string> lines;
#ifdef _WIN32
  const std::vector<std::string> argv = {"cmd.exe", "/c", "echo", "hello-openhouse"};
#else
  const std::vector<std::string> argv = {"/bin/sh", "-c", "printf 'hello-openhouse\\n'"};
#endif
  const int rc = RunProcess(argv, [&](const std::string& l) { lines.push_back(l); }, 5000);
  EXPECT_EQ(rc, 0);
  bool sawHello = false;
  for (const auto& l : lines) {
    if (l.find("hello-openhouse") != std::string::npos) sawHello = true;
  }
  EXPECT_TRUE(sawHello);
}

TEST(DoormanChannelPolicyStabilityTest, NonStringModeDoesNotThrowAndValidEntriesSurvive) {
  const nlohmann::json settings = {
      {"doormanChannels",
       {{"dongles",
         {{"OHDG-INT", {{"mode", 123}, {"channels", {2404, 2409, 2414, 2419, 2424}}}},
          {"OHDG-NULL", {{"mode", nullptr}, {"channels", {2404}}}},
          {"OHDG-ARR", {{"mode", nlohmann::json::array({"whitelist"})}, {"channels", {2404}}}},
          {"OHDG-BOOL", {{"mode", true}, {"channels", {2404}}}},
          {"OHDG-GOOD", {{"mode", "whitelist"}, {"channels", {2404, 2409, 2414, 2419, 2424}}}}}}}}};

  lh::DoormanChannelPolicy policy;
  EXPECT_NO_THROW(policy = lh::doorman_channels::ParsePolicy(settings));
  EXPECT_EQ(policy.dongles.count("OHDG-INT"), 0u);
  EXPECT_EQ(policy.dongles.count("OHDG-NULL"), 0u);
  EXPECT_EQ(policy.dongles.count("OHDG-ARR"), 0u);
  EXPECT_EQ(policy.dongles.count("OHDG-BOOL"), 0u);
  ASSERT_EQ(policy.dongles.count("OHDG-GOOD"), 1u);
  EXPECT_EQ(policy.dongles.at("OHDG-GOOD").mode, lh::DoormanChannelPolicy::Mode::Whitelist);
  EXPECT_EQ(lh::doorman_channels::Popcount16(policy.dongles.at("OHDG-GOOD").mask), 5);
}

TEST(StockRadioImageStabilityTest, HandlesMalformedRadioBinAndNonStringJsonFieldsSafely) {
  const auto stamp = std::to_string(std::chrono::steady_clock::now().time_since_epoch().count());
  const fs::path root = fs::temp_directory_path() / ("xjb-radio-manifest-test-" + stamp);
  const fs::path fwDir = root / "drivers" / "testdrv" / "resources" / "firmware";
  std::error_code ec;
  ASSERT_TRUE(fs::create_directories(fwDir, ec));

  const fs::path goodFw = fwDir / "good.fw";
  {
    std::ofstream(goodFw, std::ios::binary) << "dummy-firmware";
    std::ofstream(fwDir / "manifest.vrfirmware", std::ios::binary) << R"({
      "0x110f0001": { "Name": "Unterminated", "RadioBin": "{unterminated" },
      "0x110f0002": { "Name": "NoSlash", "RadioBin": "{testdrv}" },
      "0x110f0003": { "Name": "EmptyBrace", "RadioBin": "{}" },
      "0x110f0004": { "Name": "EmptyRel", "RadioBin": "{testdrv}/" },
      "0x110f0005": { "Name": 999, "RadioBin": 12345 },
      "0x110f0006": { "Name": "Good Device", "RadioBin": "{testdrv}/firmware/good.fw" },
      "0x110f0007": { "Name": 42, "RadioBin": "{testdrv}/firmware/good.fw" }
    })";
  }

  EXPECT_TRUE(StockRadioImageExact(root, 0x110f0001u).empty());
  EXPECT_TRUE(StockRadioImageExact(root, 0x110f0002u).empty());
  EXPECT_TRUE(StockRadioImageExact(root, 0x110f0003u).empty());
  EXPECT_TRUE(StockRadioImageExact(root, 0x110f0004u).empty());
  EXPECT_TRUE(StockRadioImageExact(root, 0x110f0005u).empty());
  EXPECT_EQ(StockRadioImageExact(root, 0x110f0006u), goodFw);
  EXPECT_EQ(StockRadioImageExact(root, 0x110f0007u), goodFw);

  std::vector<StockModel> models;
  EXPECT_NO_THROW(models = StockModels(root));
  EXPECT_GE(models.size(), 2u);

  fs::remove_all(root, ec);
}

TEST(FirmwareFlashLockTest, StrictlyExclusiveSameThreadAndCrossThreadUntilReleased) {
  {
    lh::platform::FirmwareFlashLock lock1;
    ASSERT_TRUE(lock1.TryAcquire());
    EXPECT_TRUE(lock1.Held());

    // Non-reentrant: a second lock on the SAME thread must fail while lock1 is held.
    lh::platform::FirmwareFlashLock sameThreadLock;
    EXPECT_FALSE(sameThreadLock.TryAcquire());
    EXPECT_FALSE(sameThreadLock.Held());

    // Cross-thread: a lock on another thread must also fail while lock1 is held.
    bool otherAcquired = true;
    std::thread worker([&] {
      lh::platform::FirmwareFlashLock otherLock;
      otherAcquired = otherLock.TryAcquire();
    });
    worker.join();
    EXPECT_FALSE(otherAcquired);

    // Releasing lock1 immediately allows re-acquisition.
    lock1.Release();
    EXPECT_FALSE(lock1.Held());
    EXPECT_TRUE(sameThreadLock.TryAcquire());
    EXPECT_TRUE(sameThreadLock.Held());
  }

  // After destruction of sameThreadLock, a fresh lock succeeds immediately.
  lh::platform::FirmwareFlashLock afterScope;
  EXPECT_TRUE(afterScope.TryAcquire());
  EXPECT_TRUE(afterScope.Held());
}

TEST(FirmwareFlashLockTest, StandaloneReceiverUpdateRefusesWhenExternalFlashLockIsHeld) {
  auto externalLock = lh::platform::OfflineFlash::Reserve();
  ASSERT_TRUE(externalLock);

  ReceiverBootloader target;
  std::string err;
  bool enterCalled = false;
  const bool okBlocked = EnterReceiverBootloader(
      /*nordic=*/true, "nrf52840", "TESTSERIAL", "",
      [&](std::string*) {
        enterCalled = true;
        return false;
      },
      &target, &err);
  EXPECT_FALSE(okBlocked);
  EXPECT_FALSE(enterCalled);
  EXPECT_NE(err.find("并发写入"), std::string::npos);

  // A real reservation from the caller avoids self-deadlock.
  err.clear();
  const bool okBypassedLock = EnterReceiverBootloader(
      /*nordic=*/true, "nrf52840", "TESTSERIAL", "",
      [&](std::string* e) {
        enterCalled = true;
        if (e) *e = "simulated-enter-abort";
        return false;
      },
      &target, &err, externalLock);
  EXPECT_FALSE(okBypassedLock);
  EXPECT_TRUE(enterCalled);
  EXPECT_EQ(err, "simulated-enter-abort");
}

TEST(DoormanSerialMatchTest, MatchesRawUsbSerialAgainstOhdgPrefixedManagerSerial) {
  // DongleManager / DevicesView emits "OHDG-<usbSerial>", while FindDoormanDongles() returns raw "<usbSerial>".
  EXPECT_TRUE(lh::slimevr_flash::SerialMatches("BB8CA2A2A7A84F67", "OHDG-BB8CA2A2A7A84F67"));
  EXPECT_TRUE(lh::slimevr_flash::SerialMatches("OHDG-BB8CA2A2A7A84F67", "BB8CA2A2A7A84F67"));
  EXPECT_TRUE(lh::slimevr_flash::SerialMatches("bb8ca2a2a7a84f67", "OHDG-BB8CA2A2A7A84F67"));
  EXPECT_TRUE(lh::slimevr_flash::SerialMatches("OHDG-BB8CA2A2A7A84F67", "OHDG-BB8CA2A2A7A84F67"));
  EXPECT_FALSE(lh::slimevr_flash::SerialMatches("BB8CA2A2A7A84F67", "OHDG-0000000000000000"));
}

TEST(Uf2ImageValidationTest, AcceptsValidImageAndRejectsCorruptOrMisalignedData) {
  auto makeValidUf2 = [](uint32_t blocks) {
    std::vector<uint8_t> data(size_t(blocks) * 512u, 0u);
    auto putU32 = [&](size_t off, uint32_t v) {
      data[off + 0] = uint8_t(v & 0xFFu);
      data[off + 1] = uint8_t((v >> 8) & 0xFFu);
      data[off + 2] = uint8_t((v >> 16) & 0xFFu);
      data[off + 3] = uint8_t((v >> 24) & 0xFFu);
    };
    for (uint32_t i = 0; i < blocks; ++i) {
      const size_t base = size_t(i) * 512u;
      putU32(base + 0, 0x0A324655u);
      putU32(base + 4, 0x9E5D5157u);
      putU32(base + 16, 256u);
      putU32(base + 20, i);
      putU32(base + 24, blocks);
      putU32(base + 508, 0x0AB16F30u);
    }
    return data;
  };

  std::string err;
  auto good = makeValidUf2(3);
  EXPECT_TRUE(ValidateUf2Image(good, &err)) << err;

  EXPECT_FALSE(ValidateUf2Image({}, &err));

  auto truncated = good;
  truncated.pop_back();
  EXPECT_FALSE(ValidateUf2Image(truncated, &err));

  auto badMagic = good;
  badMagic[512] ^= 0xFFu;
  EXPECT_FALSE(ValidateUf2Image(badMagic, &err));

  auto badEndMagic = good;
  badEndMagic[508] ^= 0x01u;
  EXPECT_FALSE(ValidateUf2Image(badEndMagic, &err));

  auto badPayload = good;
  badPayload[16] = 0xFFu;
  badPayload[17] = 0x01u;  // 511 > 476
  EXPECT_FALSE(ValidateUf2Image(badPayload, &err));

  auto badCount = good;
  badCount[24] = 99u;  // numBlocks mismatch
  EXPECT_FALSE(ValidateUf2Image(badCount, &err));
}

TEST(WiredBatchUniquenessTest, RejectsMultipleTracker10WandOrBootloadersAllowsMultipleNewer) {
  WiredDevice t3a{"LHR-AAA00001", 0x2300, {0x85040000u, "VIVE Tracker 3.0", RadioFamily::Newer, true}, 0, false};
  WiredDevice t3b{"LHR-AAA00002", 0x2300, {0x85040000u, "VIVE Tracker 3.0", RadioFamily::Newer, true}, 0, false};
  WiredDevice t1a{"LHR-T1000001", 0x2022, {0x84010000u, "VIVE Tracker 1.0", RadioFamily::Tracker10, true}, 0, false};
  WiredDevice t1b{"LHR-T1000002", 0x2022, {0x84010000u, "VIVE Tracker 1.0", RadioFamily::Tracker10, true}, 0, false};
  WiredDevice wanda{"LHR-WND00001", 0x2012, {0x81010500u, "VIVE Wand", RadioFamily::Tracker10, true}, 0, false};
  WiredDevice wandb{"LHR-WND00002", 0x2012, {0x81010500u, "VIVE Wand", RadioFamily::Tracker10, true}, 0, false};
  WiredDevice bl1{"(Watchman v3 bootloader)", 0x2301, {0, "Watchman v3 Bootloader", RadioFamily::Newer, true}, 0, true};
  WiredDevice bl2{"(Watchman v3 bootloader)", 0x2301, {0, "Watchman v3 Bootloader", RadioFamily::Newer, true}, 0, true};

  std::string err;
  // Multiple Newer (2.0/3.0/Index) trackers + single Tracker 1.0 are safe (Newer uses -s <serial>).
  EXPECT_TRUE(ValidateWiredFlashBatchUniqueness({t3a, t3b, t1a}, {t3a, t3b, t1a}, &err)) << err;
  // Two Tracker 1.0 attached while flashing one or both must be rejected.
  EXPECT_FALSE(ValidateWiredFlashBatchUniqueness({t1a, t1b}, {t1a}, &err));
  EXPECT_NE(err.find("Tracker 1.0"), std::string::npos);
  // Two Vive Wands attached while flashing a wand must be rejected.
  err.clear();
  EXPECT_FALSE(ValidateWiredFlashBatchUniqueness({wanda, wandb}, {wanda}, &err));
  EXPECT_NE(err.find("VIVE 手柄"), std::string::npos);
  // Two Watchman v3 bootloaders attached while flashing bootloader must be rejected.
  err.clear();
  EXPECT_FALSE(ValidateWiredFlashBatchUniqueness({bl1, bl2}, {bl1}, &err));
  EXPECT_NE(err.find("Bootloader"), std::string::npos);
  // Two Tracker 1.0 attached while ONLY flashing Newer trackers (with -s) is still allowed.
  err.clear();
  EXPECT_TRUE(ValidateWiredFlashBatchUniqueness({t3a, t1a, t1b}, {t3a}, &err)) << err;
}

TEST(FirmwareFlashLockTest, IsLockedReflectsExclusiveLockStateWithoutLeaking) {
  EXPECT_FALSE(lh::platform::FirmwareFlashLock::IsLocked());
  {
    lh::platform::FirmwareFlashLock held;
    ASSERT_TRUE(held.TryAcquire());
    EXPECT_TRUE(lh::platform::FirmwareFlashLock::IsLocked());
  }
  EXPECT_FALSE(lh::platform::FirmwareFlashLock::IsLocked());
}

TEST(VrcVersionReportTest, ParsesPrefixedUnprefixedAndRejectsMalformed) {
  // Watchman v3 USB Interface 2 (Report ID 0x00, 65-byte hidapi buffer) with Doorman 0x6A00002E.
  std::array<uint8_t, 65> usbBuf{};
  usbBuf[0] = 0x00;
  usbBuf[1] = 0x83;
  usbBuf[2] = 15;  // 3 TLV entries
  // TLV 0: serial = 0x4B7A3AB9
  usbBuf[3] = 0;
  usbBuf[4] = 0xB9; usbBuf[5] = 0x3A; usbBuf[6] = 0x7A; usbBuf[7] = 0x4B;
  // TLV 4: vrc = 1693638519 (0x64F2DF77)
  usbBuf[8] = 4;
  usbBuf[9] = 0x77; usbBuf[10] = 0xDF; usbBuf[11] = 0xF2; usbBuf[12] = 0x64;
  // TLV 5: radioVersion = 0x6A00002E
  usbBuf[13] = 5;
  usbBuf[14] = 0x2E; usbBuf[15] = 0x00; usbBuf[16] = 0x00; usbBuf[17] = 0x6A;

  uint32_t radio = 0, serial = 0;
  ASSERT_TRUE(ParseVrcVersionReport(usbBuf.data(), int(usbBuf.size()), &radio, &serial));
  EXPECT_EQ(serial, 0x4B7A3AB9u);
  EXPECT_EQ(radio, 0x6A00002Eu);
  EXPECT_TRUE(IsDoormanRadio(radio));

  // Report ID 0xFF (Watchman dongle / numbered feature report) with stock radio 1562882729 (0x5D27B2A9).
  std::array<uint8_t, 64> ffBuf{};
  ffBuf[0] = 0xFF;
  ffBuf[1] = 0x83;
  ffBuf[2] = 5;
  ffBuf[3] = 5;
  ffBuf[4] = 0xA9; ffBuf[5] = 0xB2; ffBuf[6] = 0x27; ffBuf[7] = 0x5D;
  ASSERT_TRUE(ParseVrcVersionReport(ffBuf.data(), int(ffBuf.size()), &radio));
  EXPECT_EQ(radio, 1562882729u);
  EXPECT_FALSE(IsDoormanRadio(radio));

  // Unprefixed buffer ([0x83, len, ...]) with zero radioVersion (cold-boot pending SPI 'X').
  const std::array<uint8_t, 7> rawBuf{0x83, 5, 5, 0, 0, 0, 0};
  radio = 0xDEADBEEFu;
  ASSERT_TRUE(ParseVrcVersionReport(rawBuf.data(), int(rawBuf.size()), &radio));
  EXPECT_EQ(radio, 0u);

  // Malformed / truncated buffers must return false cleanly.
  const std::array<uint8_t, 6> shortBuf{0x00, 0x83, 5, 5, 0x2E, 0x00};
  EXPECT_FALSE(ParseVrcVersionReport(shortBuf.data(), int(shortBuf.size()), &radio));
  const std::array<uint8_t, 8> wrongOp{0x00, 0x84, 5, 5, 0x2E, 0x00, 0x00, 0x6A};
  EXPECT_FALSE(ParseVrcVersionReport(wrongOp.data(), int(wrongOp.size()), &radio));
  EXPECT_FALSE(ParseVrcVersionReport(nullptr, 65, &radio));
}

}  // namespace
