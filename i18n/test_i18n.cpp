#include "i18n.hpp"

#include <gtest/gtest.h>

#include <cstdio>
#include <string>

namespace {

TEST(I18nTest, BuiltinDictionaryLoadsAndTranslatesCoreStrings) {
  lh::i18n::ResetForTest();
  EXPECT_EQ(lh::i18n::Translate("Install Driver"), "安装驱动");
  EXPECT_EQ(lh::i18n::Translate("Base stations"), "基站");
  EXPECT_EQ(lh::i18n::Translate("Overview"), "概览");
  EXPECT_EQ(lh::i18n::Translate("Tracking parameters"), "驱动定位参数");
  EXPECT_EQ(lh::i18n::Translate("Pure stock"), "原厂直出");
  EXPECT_EQ(lh::i18n::Translate("Balanced default"), "均衡默认");
  EXPECT_EQ(lh::i18n::Translate("Prediction"), "预测");
  EXPECT_EQ(lh::i18n::Translate("Anti-jitter"), "防抖");
  EXPECT_EQ(lh::i18n::Translate("Anti-fly"), "防飞");
  EXPECT_EQ(lh::i18n::Translate("SteamVR room calibration (PCVR headsets only)"), "SteamVR 房间标定（仅PCVR头显）");
  EXPECT_EQ(lh::i18n::Translate("A SteamVR update replaced the openhouse driver."), "SteamVR 更新已覆盖 openhouse 驱动程序。");
}

TEST(I18nTest, ExactAndFormatAndSafetyValidation) {
  lh::i18n::LoadJsonForTest(R"json({
    "exact": {
      "Ready": "就绪",
      "Tracking": "追踪中",
      "Hello": "你好"
    },
    "format": {
      "Firmware %04X": "固件 %04X",
      "Bad %d %s": "错误顺序 %s %d",
      "BadCount %d": "参数过多 %d %d"
    },
    "patterns": [
      { "match": "Room: {@1} ({2} / {3} placed)", "replace": "房间：{@1}（已定位 {2} / {3}）" },
      { "match": "Placed ({1} mm)", "replace": "已定位 ({1} mm)" }
    ]
  })json");

  // Exact
  EXPECT_EQ(lh::i18n::Translate("Hello"), "你好");

  // Valid format preserved
  const char* ok_fmt = lh::i18n::TranslateFormat("Firmware %04X");
  EXPECT_STREQ(ok_fmt, "固件 %04X");
  char buf[64];
  std::snprintf(buf, sizeof buf, ok_fmt, 0x002C);
  EXPECT_STREQ(buf, "固件 002C");

  // Mismatched printf signatures must be rejected safely
  EXPECT_STREQ(lh::i18n::TranslateFormat("Bad %d %s"), "Bad %d %s");
  EXPECT_STREQ(lh::i18n::TranslateFormat("BadCount %d"), "BadCount %d");

  // Patterns with recursive {@1}
  EXPECT_EQ(lh::i18n::Translate("Room: Ready (2 / 2 placed)"), "房间：就绪（已定位 2 / 2）");
  EXPECT_EQ(lh::i18n::Translate("Placed (1.4 mm)"), "已定位 (1.4 mm)");

  // Multi-line automatic fallback
  EXPECT_EQ(lh::i18n::Translate("Hello\nPlaced (2.5 mm)"), "你好\n已定位 (2.5 mm)");

  // ScopedBypass disables translation cleanly
  {
    lh::i18n::ScopedBypass bypass;
    EXPECT_TRUE(lh::i18n::InBypass());
    EXPECT_EQ(lh::i18n::Translate("Hello"), "Hello");
    EXPECT_STREQ(lh::i18n::TranslateFormat("Firmware %04X"), "Firmware %04X");
  }
  EXPECT_FALSE(lh::i18n::InBypass());
  EXPECT_EQ(lh::i18n::Translate("Hello"), "你好");

  // Untranslated & non-alpha strings pass through untouched
  EXPECT_EQ(lh::i18n::Translate("LHR-12345678"), "LHR-12345678");
  EXPECT_EQ(lh::i18n::Translate("12.3 ms"), "12.3 ms");
  EXPECT_EQ(lh::i18n::Translate("已经是中文"), "已经是中文");
}

TEST(I18nTest, BuiltinPatternsWorkOnRealDynamicStrings) {
  lh::i18n::ResetForTest();
  EXPECT_EQ(lh::i18n::Translate("Room: Learning (1 / 2 placed)"), "房间：学习中（已定位 1 / 2）");
  EXPECT_EQ(lh::i18n::Translate("openhouse v1.0.5 is available (you have v1.0.4)."), "发现新版 openhouse v1.0.5（当前版本 v1.0.4）。");
  EXPECT_EQ(lh::i18n::Translate("Pairing into slot 2  -  45 s left"), "正在配对到槽位 2  -  剩余 45 秒");
  EXPECT_EQ(lh::i18n::Translate("Channel 3 (D7B1AD76)"), "信道 3 (D7B1AD76)");
  EXPECT_EQ(lh::i18n::Translate("4.5 sensors, 12 sweeps"), "4.5 个传感器，12 次扫描");
  EXPECT_EQ(lh::i18n::Translate("Uninstall openhouse?\n\nVR will shut down. These will be closed:\n- Steam\n- SteamVR\n\nYour room and settings are kept."),
            "确定要卸载 openhouse 吗？\n\nVR 将会关闭，以下程序会被退出：\n- Steam\n- SteamVR\n\n你的房间地图和设置将会保留。");
  // Multi-line tooltips must not let single-line prefix patterns swallow later lines
  EXPECT_EQ(lh::i18n::Translate("Net 0x12345678\nCost 210 us  5 %"),
            "网络 0x12345678\n周期开销 210 us（5%）");
  EXPECT_EQ(lh::i18n::Translate("Slot 1\n-55 dBm at the dongle, -58 at the device\n12.3 kB/s\n0.5 drops/s\n15 answers/s from a repeater (12%)\nLoss without repeaters 4.5%\nRadio 6A000123, needs an update"),
            "槽位 1\n接收器端 -55 dBm，设备端 -58 dBm\n12.3 kB/s\n丢帧 0.5/秒\n来自中继器的回复 15 次/秒 (12%)\n无中继器时丢包率 4.5%\n无线固件 6A000123（需要更新）");
  EXPECT_EQ(lh::i18n::Translate("Mode 3 failed: this dongle firmware has no timing modes"),
            "模式 3 切换失败：当前接收器固件不支持时序模式");
  EXPECT_EQ(lh::i18n::Translate("Generic nRF52840 1041EDCB is working (firmware 0030)"),
            "通用 nRF52840 1041EDCB 工作正常（固件 0030）");
  EXPECT_EQ(lh::i18n::Translate("48 (Holyiot 21017, bank A, watchdog)"),
            "48（Holyiot 21017，分区 A，看门狗）");
  // Doorman channel policy, hop tuning, RF congestion scan, and Index DFU error reasons
  EXPECT_EQ(lh::i18n::Translate("Blocked 2414 MHz (15/16 allowed) (driver applies in ~1 s)"),
            "已屏蔽 2414 MHz（已允许 15/16）（驱动将在约 1 秒内生效）");
  EXPECT_EQ(lh::i18n::Translate("Min active channels set to 5 (driver applies in ~1 s)"),
            "最少活跃信道数已设为 5（驱动将在约 1 秒内生效）");
  EXPECT_EQ(lh::i18n::Translate("Manual blacklist enabled for this dongle (driver applies in ~1 s)"),
            "已为当前接收器启用手动黑名单（驱动将在约 1 秒内生效）");
  EXPECT_EQ(lh::i18n::Translate("2404 MHz (hop #0)\nStatus: Active\nCurrent loss (2 s): 3%\nRolling ~60 s: avg 1.2%, peak 8%\nDongle RF: Busy (peak -65 dBm, avg -78 dBm, busy 42%)\nClick to block"),
            "2404 MHz（跳频 #0）\n状态：活跃中\n当前丢包率（2 秒）：3%\n近约 60 秒统计：均值 1.2%，峰值 8%\n接收器射频：繁忙（峰值 -65 dBm，均值 -78 dBm，繁忙 42%）\n点击屏蔽此信道");
  EXPECT_EQ(lh::i18n::Translate("Active on dongle: +5%, min auto, cutoff 20%, 25th-pct, locked"),
            "接收器生效：+5%，最少 自动，全频上限 20%，25% 基准，已锁定");
  EXPECT_EQ(lh::i18n::Translate("Active on dongle: +8%, min 5, cutoff 25%"),
            "接收器生效：+8%，最少 5，全频上限 25%");
  EXPECT_EQ(lh::i18n::Translate("Scanning 2.4 GHz band: pass 3 / 12 (pausing between passes to keep trackers linked)..."),
            "正在扫描 2.4 GHz 频段：第 3 / 12 轮（轮次间短暂暂停以保持追踪器连接）...");
  EXPECT_EQ(lh::i18n::Translate("Scanned 4 s ago (12 passes)  |  Clean 8, Fair 3, Busy 3, Crowded 2"),
            "扫描于 4 秒前（共 12 轮）  |  干净 8，良好 3，繁忙 3，拥挤 2");
  EXPECT_EQ(lh::i18n::Translate("2412 MHz\nPeak: -58 dBm  |  Avg: -74 dBm  |  Busy: 50%"),
            "2412 MHz\n峰值：-58 dBm  |  均值：-74 dBm  |  繁忙：50%");
  EXPECT_EQ(lh::i18n::Translate("Deep RF scan failed: the dongle didn't answer the scan"),
            "深度射频扫描失败：接收器未响应扫描指令");
  EXPECT_EQ(lh::i18n::Translate("5 channels"), "5 个信道");
  EXPECT_EQ(lh::i18n::Translate("Failed: couldn't reach the radio (in use), close SteamVR and try again"),
            "失败：无法访问无线模块（正被占用），请关闭 SteamVR 后重试");
  EXPECT_EQ(lh::i18n::Translate("Failed: couldn't reach the radio (refused: Access denied), close SteamVR and try again"),
            "失败：无法访问无线模块（被拒绝：Access denied），请关闭 SteamVR 后重试");
  // Firmware auto-drop history & continuous channel diagnostics (debug mode)
  EXPECT_EQ(lh::i18n::Translate("Firmware auto-drops: 3 (95 s paused)"),
            "固件自动暂避：3 次（累计暂避 95 秒）");
  EXPECT_EQ(lh::i18n::Translate("Applied diagnostic recommendation (10/16 allowed, 6 blocked) (driver applies in ~1 s)"),
            "已应用诊断建议（已允许 10/16，已屏蔽 6 个）（驱动将在约 1 秒内生效）");
  EXPECT_EQ(lh::i18n::Translate("Busy (-65/-78 dBm, 42%)"), "繁忙（-65/-78 dBm，繁忙 42%）");
  EXPECT_EQ(lh::i18n::Translate("avg 4.2%, peak 18%"), "均值 4.2%，峰值 18%");
  EXPECT_EQ(lh::i18n::Translate("3x (95 s)"), "3 次（95 秒）");
  EXPECT_EQ(lh::i18n::Translate("(40 s paused)"), "（暂避 40 秒）");
}

}  // namespace
