#include <gtest/gtest.h>

#include <cstring>
#include <set>
#include <string>
#include <vector>

#include "common/doorman_boards.hpp"
#include "common/slimevr_flash.hpp"
#include "../../apps/openhouse-installer/drives.hpp"

namespace {
using namespace lh::doorman_boards;
using namespace lh::slimevr_flash;

TEST(SlimeVrFlashTest, XiaoBleRemovedAndMarkedUnsupported) {
  for (const auto& b : kBoards) {
    EXPECT_STRNE(b.name, "xiao_ble");
    EXPECT_STRNE(b.name, "xiao_ble_sd");
  }
  EXPECT_EQ(BySlimeVrBoard("xiao_ble", "xiao_ble/nrf52840"), nullptr);
  const std::string reason = SlimeVrUnsupportedReason("xiao_ble", "xiao_ble/nrf52840");
  EXPECT_FALSE(reason.empty());
  EXPECT_NE(reason.find("0x27000"), std::string::npos);
}

TEST(SlimeVrFlashTest, BySlimeVrBoardExactTokenMatchingOnly) {
  const Board* fox = BySlimeVrBoard("foxdongle_uf2", "");
  ASSERT_NE(fox, nullptr);
  EXPECT_STREQ(fox->name, "foxdongle");

  // Unrecognized board revision must not match via substring.
  EXPECT_EQ(BySlimeVrBoard("foxdongle_uf2_rev2", ""), nullptr);
  EXPECT_EQ(BySlimeVrBoard("sk_cheesecake_recv33_v2", "sk_cheesecake_recv33_v2/nrf52833/uf2"), nullptr);

  // Target prefix before '/' should match exact token.
  const Board* sk33 = BySlimeVrBoard("", "sk_cheesecake_recv33/nrf52833/uf2");
  ASSERT_NE(sk33, nullptr);
  EXPECT_STREQ(sk33->name, "sk_cheesecake_recv33");
  EXPECT_STREQ(sk33->soc, "nrf52833");

  const Board* proMicro = BySlimeVrBoard("promicro_uf2", "promicro_uf2/nrf52840");
  ASSERT_NE(proMicro, nullptr);
  EXPECT_STREQ(proMicro->name, "nosd");

  const Board* pca = BySlimeVrBoard("nrf52840dongle_nrf52840", "");
  ASSERT_NE(pca, nullptr);
  EXPECT_STREQ(pca->name, "pca10059");

  const Board* pcaV4 = BySlimeVrBoard("nrf52840dongle", "nrf52840dongle/nrf52840");
  ASSERT_NE(pcaV4, nullptr);
  EXPECT_STREQ(pcaV4->name, "pca10059");

  EXPECT_EQ(BySlimeVrBoard("butterfly_p1_uf2", ""), nullptr);
  EXPECT_FALSE(SlimeVrUnsupportedReason("butterfly_p1_uf2", "").empty());
  EXPECT_EQ(BySlimeVrBoard("butterfly_p3", ""), nullptr);
  EXPECT_FALSE(SlimeVrUnsupportedReason("butterfly_p3", "").empty());
}

TEST(SlimeVrFlashTest, ValidateUf2LayoutPrefersSoftDeviceAndFallsBackToDefault) {
  const Board* sk33 = BySlimeVrBoard("sk_cheesecake_recv33", "");
  ASSERT_NE(sk33, nullptr);
  EXPECT_EQ(FindExact(sk33->id, true), nullptr);
  ASSERT_NE(FindExact(sk33->id, false), nullptr);

  const Board* chosen = nullptr;
  std::string err;
  // Missing SoftDevice string falls back to default variant instead of locking out flashing.
  EXPECT_TRUE(ValidateUf2Layout(sk33->id, "", &chosen, &err));
  ASSERT_NE(chosen, nullptr);
  EXPECT_STREQ(chosen->name, "sk_cheesecake_recv33");
  EXPECT_FALSE(chosen->softdevice);

  // SoftDevice present on a board without a packaged _sd variant falls back cleanly.
  EXPECT_TRUE(ValidateUf2Layout(sk33->id, "S140 6.1.1", &chosen, &err));
  ASSERT_NE(chosen, nullptr);
  EXPECT_STREQ(chosen->name, "sk_cheesecake_recv33");
  EXPECT_FALSE(chosen->softdevice);

  // Exact no-SD match succeeds.
  EXPECT_TRUE(ValidateUf2Layout(sk33->id, "not found", &chosen, &err));
  ASSERT_NE(chosen, nullptr);
  EXPECT_STREQ(chosen->name, "sk_cheesecake_recv33");
  EXPECT_FALSE(chosen->softdevice);

  // Boards with both variants prefer SoftDevice when reported, and nosd otherwise.
  EXPECT_TRUE(ValidateUf2Layout(0, "not found", &chosen, &err));
  ASSERT_NE(chosen, nullptr);
  EXPECT_STREQ(chosen->name, "nosd");
  EXPECT_FALSE(chosen->softdevice);

  EXPECT_TRUE(ValidateUf2Layout(0, "S140 6.1.1", &chosen, &err));
  ASSERT_NE(chosen, nullptr);
  EXPECT_STREQ(chosen->name, "sd");
  EXPECT_TRUE(chosen->softdevice);

  EXPECT_TRUE(ValidateUf2Layout(0, "S140 version 6.1.1", &chosen, &err));
  ASSERT_NE(chosen, nullptr);
  EXPECT_STREQ(chosen->name, "sd");
  EXPECT_TRUE(chosen->softdevice);

  EXPECT_TRUE(ValidateUf2Layout(6, "S140 7.2.0", &chosen, &err));
  ASSERT_NE(chosen, nullptr);
  EXPECT_TRUE(chosen->softdevice);

  // Unknown board id still fails.
  err.clear();
  EXPECT_FALSE(ValidateUf2Layout(999, "not found", &chosen, &err));
  EXPECT_FALSE(err.empty());
}

TEST(SlimeVrFlashTest, SelectNewUf2DriveAcceptsSingleNewDriveAndDisambiguatesMultiple) {
  const std::vector<Uf2Candidate> before = {{"D:\\", "0000000000000001", false, true}};
  size_t idx = 99;
  std::string err;

  // Single newly appeared UF2 drive is accepted even without matching/present serial.
  const std::vector<Uf2Candidate> singleNew = {
      {"D:\\", "0000000000000001", false, true},
      {"E:\\", "", true, false},
  };
  EXPECT_EQ(SelectNewUf2Drive(before, singleNew, "AAAAAAAAAAAAAAAA", "nrf52833", &idx, &err), PickStatus::Matched);
  EXPECT_EQ(idx, 1u);

  // Single newly appeared UF2 drive with an explicitly conflicting serial must NOT be flashed.
  const std::vector<Uf2Candidate> singleConflict = {
      {"D:\\", "0000000000000001", false, true},
      {"E:\\", "BBBBBBBBBBBBBBBB", true, false},
  };
  EXPECT_EQ(SelectNewUf2Drive(before, singleConflict, "AAAAAAAAAAAAAAAA", "nrf52833", &idx, &err), PickStatus::Wait);

  // Two simultaneous bootloaders where one matches expected serial: pick ONLY the matching one.
  const std::vector<Uf2Candidate> twoWithMatch = {
      {"D:\\", "0000000000000001", false, true},
      {"E:\\", "BBBBBBBBBBBBBBBB", true, false},
      {"F:\\", "AAAAAAAAAAAAAAAA", true, false},
  };
  EXPECT_EQ(SelectNewUf2Drive(before, twoWithMatch, "aaaaaaaaaaaaaaaa", "nrf52833", &idx, &err), PickStatus::Matched);
  EXPECT_EQ(idx, 2u);

  // Two simultaneous bootloaders without serial info: wait instead of guessing.
  const std::vector<Uf2Candidate> twoAmbiguous = {
      {"D:\\", "0000000000000001", false, true},
      {"E:\\", "", true, false},
      {"F:\\", "", true, false},
  };
  EXPECT_EQ(SelectNewUf2Drive(before, twoAmbiguous, "AAAAAAAAAAAAAAAA", "nrf52833", &idx, &err), PickStatus::Wait);

  // Swapped 32-bit DEVICEID halves still match.
  const std::vector<Uf2Candidate> swapped = {
      {"E:\\", "5566778811223344", true, false},
  };
  EXPECT_EQ(SelectNewUf2Drive({}, swapped, "1122334455667788", "nrf52833", &idx, &err), PickStatus::Matched);
  EXPECT_EQ(idx, 0u);

  // SoC mismatch must still fail when INFO_UF2.TXT explicitly names the opposite SoC.
  err.clear();
  const std::vector<Uf2Candidate> wrongSoc = {
      {"E:\\", "AAAAAAAAAAAAAAAA", false, true},
  };
  EXPECT_EQ(SelectNewUf2Drive({}, wrongSoc, "AAAAAAAAAAAAAAAA", "nrf52833", &idx, &err), PickStatus::Error);
  EXPECT_FALSE(err.empty());
}

TEST(SlimeVrFlashTest, SelectNewNordicDfuPortAcceptsSingleNewPortAndDisambiguatesMultiple) {
  const std::vector<SerialCandidate> before = {{"COM3", "111111111111"}};
  size_t idx = 99;
  std::string err;

  // Single new Nordic DFU port exposing 12-char DEVICEADDR.
  const std::vector<SerialCandidate> singleDeviceAddr = {
      {"COM3", "111111111111"},
      {"COM9", "E1A2B3C4D5F6", "usb/1"},
  };
  EXPECT_EQ(SelectNewNordicDfuPort(before, singleDeviceAddr, "1122334455667788", "usb/1", &idx, &err), PickStatus::Matched);
  EXPECT_EQ(idx, 1u);

  // Single new port with empty serial/location is still accepted cleanly.
  const std::vector<SerialCandidate> singleNoMeta = {
      {"COM3", "111111111111"},
      {"COM10", "", ""},
  };
  EXPECT_EQ(SelectNewNordicDfuPort(before, singleNoMeta, "1122334455667788", "usb/1", &idx, &err), PickStatus::Matched);
  EXPECT_EQ(idx, 1u);

  // Single new port on a conflicting USB location or with a conflicting same-length serial must wait.
  const std::vector<SerialCandidate> conflictLoc = {
      {"COM3", "111111111111"},
      {"COM11", "E1A2B3C4D5F6", "usb/2"},
  };
  EXPECT_EQ(SelectNewNordicDfuPort(before, conflictLoc, "1122334455667788", "usb/1", &idx, &err), PickStatus::Wait);
  const std::vector<SerialCandidate> conflictSer = {
      {"COM3", "111111111111"},
      {"COM12", "BBBBBBBBBBBBBBBB", ""},
  };
  EXPECT_EQ(SelectNewNordicDfuPort(before, conflictSer, "AAAAAAAAAAAAAAAA", "", &idx, &err), PickStatus::Wait);

  // Two simultaneous new ports without matching metadata: wait.
  const std::vector<SerialCandidate> twoDeviceAddr = {
      {"COM3", "111111111111"},
      {"COM9", "E1A2B3C4D5F6"},
      {"COM10", "AABBCCDDEEFF"},
  };
  EXPECT_EQ(SelectNewNordicDfuPort(before, twoDeviceAddr, "1122334455667788", "usb/1", &idx, &err), PickStatus::Wait);

  // Two ports where one matches exact serial: pick ONLY the matching one.
  const std::vector<SerialCandidate> twoWithExact = {
      {"COM9", "BBBBBBBBBBBBBBBB"},
      {"COM10", "AAAAAAAAAAAAAAAA"},
  };
  EXPECT_EQ(SelectNewNordicDfuPort({}, twoWithExact, "AAAAAAAAAAAAAAAA", "usb/1", &idx, &err), PickStatus::Matched);
  EXPECT_EQ(idx, 1u);
}

TEST(SlimeVrFlashTest, MatchesExpectedDoormanMatchesTargetBoardAndVersion) {
  const std::set<std::string> before = {"EXISTING00000001"};

  // Pre-existing healthy dongle stays plugged in while flashed target never returns: must NOT pass.
  const DoormanProbe existing = {"EXISTING00000001", 9, 0x0033};
  EXPECT_FALSE(MatchesExpectedDoorman(existing, "TARGET0000000002", 9, 0x0033, before));
  EXPECT_FALSE(MatchesExpectedDoorman(existing, "", 9, 0x0033, before));

  // Target returns with wrong board ID or wrong firmware version or firmware == 0: must NOT pass.
  EXPECT_FALSE(MatchesExpectedDoorman({"TARGET0000000002", 9, 0}, "TARGET0000000002", 9, 0x0033, before));
  EXPECT_FALSE(MatchesExpectedDoorman({"TARGET0000000002", 0, 0x0033}, "TARGET0000000002", 9, 0x0033, before));
  EXPECT_FALSE(MatchesExpectedDoorman({"TARGET0000000002", 9, 0x0032}, "TARGET0000000002", 9, 0x0033, before));

  // Exact match (both raw and OHDG- prefixed) passes.
  EXPECT_TRUE(MatchesExpectedDoorman({"TARGET0000000002", 9, 0x0033}, "target0000000002", 9, 0x0033, before));
  EXPECT_TRUE(MatchesExpectedDoorman({"OHDG-TARGET0000000002", 9, 0x0033}, "TARGET0000000002", 9, 0x0033, before));

  // A newly connected dongle is accepted even without location metadata, while mismatched non-empty locations fail.
  const DoormanProbe newlyConnected = {"NEWDONGLE0000003", 9, 0x0033};
  EXPECT_TRUE(MatchesExpectedDoorman(newlyConnected, "", 9, 0x0033, before));
  EXPECT_TRUE(MatchesExpectedDoorman(newlyConnected, "", 9, 0x0033, before, "usb/1", ""));
  EXPECT_FALSE(MatchesExpectedDoorman(newlyConnected, "", 9, 0x0033, before, "usb/1", "usb/2"));
  EXPECT_TRUE(MatchesExpectedDoorman(newlyConnected, "", 9, 0x0033, before, "usb/1", "usb/1"));
  EXPECT_FALSE(MatchesExpectedDoorman(existing, "", 9, 0x0033, before, "usb/1", "usb/1"));
}

TEST(SlimeVrFlashTest, ParseSlimeVrInfoRequiresCompleteTerminatedLines) {
  std::string board, target;
  bool complete = false;

  // Segmented chunk without trailing newline must not mark complete.
  ParseSlimeVrInfo("Board: sk_cheesecake", &board, &target, &complete);
  EXPECT_FALSE(complete);

  // Complete Board line, truncated Target line (missing '\n'): still incomplete.
  ParseSlimeVrInfo("Board: sk_cheesecake_recv33\r\nTarget: sk_cheesecake_recv33/nrf528", &board, &target, &complete);
  EXPECT_FALSE(complete);

  EXPECT_TRUE(board.empty());
  EXPECT_TRUE(target.empty());
  EXPECT_EQ(BySlimeVrBoard(board, target), nullptr);

  // Both lines terminated with '\n': complete and parsed cleanly.
  ParseSlimeVrInfo(
      "*** SlimeVR nRF Receiver ***\r\n"
      "Board: sk_cheesecake_recv33\r\n"
      "Target: sk_cheesecake_recv33/nrf52833/uf2\r\n",
      &board, &target, &complete);
  EXPECT_TRUE(complete);
  EXPECT_EQ(board, "sk_cheesecake_recv33");
  EXPECT_EQ(target, "sk_cheesecake_recv33/nrf52833/uf2");
}

TEST(SlimeVrFlashTest, HasVerificationIdentityAllowsFlashingWithoutSerialOrPort) {
  const Board* sk33 = BySlimeVrBoard("sk_cheesecake_recv33", "");
  ASSERT_NE(sk33, nullptr);
  const Board* pca = FindExact(2, false);
  ASSERT_NE(pca, nullptr);
  const Board* idx = Find(4, true);
  ASSERT_NE(idx, nullptr);

  std::string err;
  EXPECT_TRUE(HasVerificationIdentity("", "", *sk33, &err));
  EXPECT_TRUE(HasVerificationIdentity("", "   ", *pca, &err));
  EXPECT_TRUE(HasVerificationIdentity("AE7E8D2A14AB5532", "", *sk33, &err));
  EXPECT_TRUE(HasVerificationIdentity("", "", *idx, &err));
}

TEST(BaseStationTargetTest, MatchesBySerialOrMountWithoutBlockingMissingUsbMetadata) {
  using namespace openhouse::installer;
  Drive selected{"E:", "base", "", "AAA", "port1", "1"};
  const std::vector<Drive> devices{selected};
  EXPECT_EQ(MatchBaseStation(selected, devices), &devices.front());

  // A serial-less / port-less CRP DISABLD drive still matches cleanly by mount so recovery works.
  Drive letterOnly{"E:", "base", "", "", "", ""};
  const std::vector<Drive> letterOnlyList{letterOnly};
  EXPECT_EQ(MatchBaseStation(letterOnly, letterOnlyList), &letterOnlyList.front());
  EXPECT_EQ(MatchBaseStation(selected, {}), nullptr);
}

TEST(BaseStationTargetTest, ReplugFallsBackToSoleMountedDrive) {
  using namespace openhouse::installer;
  Drive selected{"E:", "base", "", "", "", ""};
  Drive moved{"G:", "base", "", "", "", ""};
  const std::vector<Drive> replugged{moved};
  EXPECT_EQ(MatchBaseStation(selected, replugged, true), &replugged.front());

  Drive other{"F:", "base", "", "", "", ""};
  EXPECT_EQ(MatchBaseStation(selected, {moved, other}, true), nullptr);
}

TEST(BaseStationTargetTest, PrefersMatchingSerialAcrossMounts) {
  using namespace openhouse::installer;
  Drive original{"E:", "base", "", "AAA", "port1", "1"};
  auto moved = original;
  moved.mount = "G:";
  moved.attachment = "2";
  auto other = original;
  other.usbSerial = "BBB";
  const std::vector<Drive> devices{other, moved};
  EXPECT_EQ(MatchBaseStation(original, devices), &devices.back());
  EXPECT_EQ(MatchBaseStation(original, devices, true), &devices.back());
}

}  // namespace
