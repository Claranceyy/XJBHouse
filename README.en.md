<div align="center">

<img src="images/xjbhouse.png" alt="XJBHouse" width="96">

# XJBHouse

[简体中文](README.md) · **English** · [日本語](README.ja.md) · [한국어](README.ko.md)

**VIVE Lighthouse tracking for SteamVR**

Built on OpenHouse, XJBHouse lets you monitor devices, tune tracking and align play spaces on the desktop or in VR.

[![Releases](https://img.shields.io/github/v/release/Claranceyy/XJBHouse?include_prereleases&label=Releases&color=22c55e)](https://github.com/Claranceyy/XJBHouse/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[Download for Windows](https://github.com/Claranceyy/XJBHouse/releases) · [Features](#features) · [Quick start](#quick-start) · [Build from source](#build-from-source)

</div>

---

## Screenshots

Choose a language in the setup wizard on first launch. To change it later, go to **Driver → Interface language**. These screenshots use the built-in demo data.

<p align="center">
  <img src="images/en/preview-room-dark.png" alt="XJBHouse Room in dark mode, showing coverage from two base stations, tracked devices and global tracking settings" width="100%">
</p>

<p align="center">
  <img src="images/en/preview-firmware-dark.png" alt="XJBHouse Driver tab with SteamVR driver status, app updates, release history and language selection" width="100%">
</p>

<details>
<summary>View the Room tab in light mode</summary>

<p align="center">
  <img src="images/en/preview-room-light.png" alt="XJBHouse Room and tracking settings in light mode" width="100%">
</p>

</details>

---

## Features

- **Room** shows base station coverage and device positions in 3D. Record tracking data and adjust overshoot control, pose smoothing and tracking protection globally or for individual trackers. Walk around with **Coverage map** enabled to see where optical tracking weakens. Use **Profiles** to save, switch, import or export the three settings for the selected target.
- **Headset** shows refresh rate, resolution and battery level. Use one-time or continuous calibration to align your headset’s tracking space with Lighthouse. **Face** previews eye and facial movements and lets you configure OSC output. Both tabs are in beta.
- **Headset profiles** switch automatically using the identity reported by SteamVR. Each profile has a code such as `H00001` and stores separate base station layouts, one-time calibrations and continuous calibrations for each room. After upgrading, connect your usual headset first to inherit the previous data. If two headsets share a streaming identity, create and name a second profile in **Headset** or **Room**, then select the right code on reconnect.
- **Base station movement triggers a notice only.** Tracking continues with the current layout. Dismissing the notice never schedules a reset. Physical movement can still affect accuracy. When ready, choose **Room → Review and relearn** and confirm relearning the current room. This backs up the layout first and may briefly interrupt tracking. SteamVR can stay running. Restore the last backup from the layout reset menu.
- **Devices** lets you pair controllers and trackers, assign trackers to body parts, check battery levels and manage Doorman receivers and relays. You can also turn off all connected controllers and trackers at once. **Health** scores trackers using optical visibility, packet loss, interruptions and battery readings from the last 60 seconds.
- **Channels** scans the 2.4 GHz band. Use the spectrum, waterfall and packet loss charts to spot interference. Choose from 16 channels for your Doorman receiver or let XJBHouse select them automatically.
- **Bases** uses Bluetooth to wake Lighthouse 2.0 base stations, put them in standby and resolve channel conflicts.
- **Logs** lets you review live messages, analyze SteamVR sessions and export a diagnostic bundle.
- The Windows package includes the tracking driver and firmware for receivers, radios and Lighthouse 1.0 base stations. You can install the driver, flash the bundled firmware and pair devices offline.

---

## Quick start

1. Download `xjbhouse-windows-x64.zip` from [Releases](https://github.com/Claranceyy/XJBHouse/releases). Extract the entire archive into a folder with a simple path such as `C:\XJBHouse`. Run `xjbhouse.exe`. The wizard opens on first launch. To reopen it, select **Setup** in the upper right.
2. Check the SteamVR folder in **Driver installation**. If the driver needs to be installed or updated, save your game and exit Steam and SteamVR before selecting **Install driver** or **Update driver**. If the status is **Ready**, continue to the next step. The first installation backs up the original driver. To restore it, use **Driver → Restore stock driver**.
3. Under **Wireless options**, choose **Original receiver** for a Valve Index headset’s built-in receiver or an original VIVE receiver. Neither requires a firmware flash. For **Doorman setup**, go straight to **Pairing** if the firmware is already installed. If you need to flash firmware, check the hardware model first. Keep the device connected and powered throughout the update. Wait until it finishes before starting SteamVR.
4. Complete **Setup check** and start SteamVR. In **Room**, confirm that SteamVR shows **Running**, then check the number of base stations recently in view and the positions of your devices.

> If your Doorman connection is unstable, exit SteamVR and select the receiver under **Channels**. Click **Scan once**, then **Pick best channels** and follow the prompt to save the settings.

---

## Build from source

To build the frontend and Tauri desktop app on Windows, install Node.js 22 or later and stable Rust. Run these commands from the repository root.

```powershell
cd xjbhouse-ui
npm ci
npm run build
cd src-tauri
cargo build --release
```

The executable is written to `xjbhouse-ui\src-tauri\target\release\xjbhouse.exe`. The full package also needs `driver_lighthouse.dll`, `xjbhouse_bridge.dll` and the firmware files. The build uses MinGW on Linux to cross-compile the native Windows components. See the [GitHub Actions workflow](.github/workflows/build.yml) and [PVE build script](scripts/pve-build.ps1) for packaging steps.

---

## Credits and license

Thanks to [YusufOzmen01/openhouse](https://github.com/YusufOzmen01/openhouse) and [collabora/libsurvive](https://github.com/collabora/libsurvive) for their open-source work on Lighthouse optical tracking, base station firmware and Doorman wireless communication.

XJBHouse is a community project released under the [MIT License](LICENSE). It is independent of Valve and HTC.
