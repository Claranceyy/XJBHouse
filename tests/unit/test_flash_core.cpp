#include <gtest/gtest.h>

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
#include "platform/platform.hpp"
#include "radio.hpp"
#include "receiver_update.hpp"
#include "system.hpp"

namespace openhouse::installer {
fs::path StockRadioImageExact(const fs::path& steamvr, uint32_t hwid);
}

namespace {
using namespace openhouse::installer;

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
  lh::platform::FirmwareFlashLock externalLock;
  ASSERT_TRUE(externalLock.TryAcquire());

  ReceiverBootloader target;
  std::string err;
  bool enterCalled = false;
  const bool okBlocked = EnterReceiverBootloader(
      /*nordic=*/true, "nrf52840", "TESTSERIAL", "",
      [&](std::string*) {
        enterCalled = true;
        return false;
      },
      &target, &err, /*callerHoldsFlashLock=*/false);
  EXPECT_FALSE(okBlocked);
  EXPECT_FALSE(enterCalled);
  EXPECT_NE(err.find("并发写入"), std::string::npos);

  // When callerHoldsFlashLock == true (e.g. inside BackgroundJob / Job), it proceeds without self-deadlock.
  err.clear();
  const bool okBypassedLock = EnterReceiverBootloader(
      /*nordic=*/true, "nrf52840", "TESTSERIAL", "",
      [&](std::string* e) {
        enterCalled = true;
        if (e) *e = "simulated-enter-abort";
        return false;
      },
      &target, &err, /*callerHoldsFlashLock=*/true);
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

}  // namespace
