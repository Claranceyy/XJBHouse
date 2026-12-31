<div align="center">

<img src="images/xjbhouse.png" alt="XJBHouse" width="96">

# XJBHouse

**简体中文** · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

**适用于 SteamVR 的 VIVE Lighthouse 追踪工具**

基于 OpenHouse，可在桌面和 VR 中查看追踪状态、调整定位参数和校准空间。

[![Releases](https://img.shields.io/github/v/release/Claranceyy/XJBHouse?include_prereleases&label=Releases&color=22c55e)](https://github.com/Claranceyy/XJBHouse/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[下载 Windows 发行包](https://github.com/Claranceyy/XJBHouse/releases) · [核心特色](#核心特色与功能模块) · [快速上手](#新手快速上手4-步) · [本地构建](#本地开发构建)

</div>

---

## 界面预览

首次启动时可在向导中选择语言，之后可在 **驱动 → 界面语言** 中切换。以下截图使用内置演示数据。

<p align="center">
  <img src="images/preview-room-dark.png" alt="XJBHouse 深色模式下的房间视图，显示两个基站的覆盖范围、追踪设备和全局追踪设置" width="100%">
</p>

<p align="center">
  <img src="images/preview-firmware-dark.png" alt="XJBHouse 驱动页，显示 SteamVR 驱动状态、软件更新、版本记录和界面语言" width="100%">
</p>

<details>
<summary>查看浅色模式下的房间定位界面</summary>

<p align="center">
  <img src="images/preview-room-light.png" alt="XJBHouse 浅色模式下的房间视图和追踪设置" width="100%">
</p>

</details>

---

## 核心特色与功能模块

- 在 **房间定位** 的三维视图中查看基站覆盖范围和设备位置，录制追踪数据。可为所有设备或单台追踪器调整过冲抑制、位姿平滑和追踪异常保护。打开 **覆盖热力图** 后带着设备走动，查看哪些位置容易丢失光学追踪。通过 **参数方案** 保存、切换或导入导出当前目标的三项设置。
- 在 **头显** 中查看刷新率、分辨率和电量，使用单次或连续校准对齐头显与 Lighthouse 的追踪空间。**面捕** 可实时预览眼动和面部表情，配置 OSC 输出。这两项功能仍在测试中。
- **头显档案** 会按 SteamVR 上报的设备身份自动切换。每台头显都有独立编号（如 `H00001`），分别保存各房间的基站布局、单次校准和连续校准。升级后请先连接原来用的头显，首个档案会继承旧数据。若串流软件为多台头显上报相同身份，请在 **头显** 或 **房间定位** 中新建并命名档案，以后连接时按编号选用。
- **基站移位只提醒**。检测到一座或多座基站移动时，保留当前布局并继续追踪。收起提醒不会重置，也不会安排下次启动时重学。基站实际移位仍可能影响精度。方便时打开 **房间定位 → 检查并重学 → 仅重学当前房间**，确认后才会备份并重学，期间追踪可能短暂中断。无需重启 SteamVR。需要撤销时可在 **重置基站布局** 中恢复上次备份。
- 在 **设备** 中配对手柄和追踪器、绑定身体部位、查看电量，管理 Doorman 接收器和中继器。支持一键关闭在线手柄和追踪器。**追踪健康** 按最近 60 秒的光学、丢包、断流和电量数据为追踪器评分。
- 在 **信道** 中扫描 2.4 GHz 频段，通过频谱、瀑布图和丢包率查找干扰。可从 16 个信道中手动选择，也可让软件为 Doorman 接收器自动优选。
- 在 **基站** 中通过蓝牙唤醒 Lighthouse 2.0 基站、设置待机并自动解决信道冲突。
- 在 **日志** 中查看实时消息、分析 SteamVR 会话，或导出诊断包。
- Windows 发行包内含定位驱动、接收器固件、无线电固件和 1.0 基站固件。安装驱动、刷写随包固件和配对均可离线完成。

---

## 新手快速上手（4 步）

1. 从 [Releases](https://github.com/Claranceyy/XJBHouse/releases) 下载 `xjbhouse-windows-x64.zip`，完整解压到不含中文及特殊符号的目录，例如 `C:\XJBHouse`。运行 `xjbhouse.exe`，首次配置向导会自动打开。之后可点击右上角的 **向导** 重新打开。
2. 在 **驱动安装** 步骤确认 SteamVR 目录。需要安装或更新时，先保存游戏进度，退出 Steam 和 SteamVR，再点击 **安装驱动** 或 **更新驱动**。若显示 **已就绪**，直接进入下一步。首次安装会备份原厂驱动，日后可点击 **驱动 → 恢复原厂驱动** 进行还原。
3. 在 **无线方案** 中选择接收器。Valve Index 内置接收器和 VIVE 原装接收器选 **原装接收器**，无需刷写固件。使用 **Doorman 方案** 时，已刷好固件的设备可直接进入 **无线配对**。如需刷写，请先核对硬件型号。完成前不要拔线、断电或启动 SteamVR。
4. 完成 **配置检查** 后启动 SteamVR。打开 **房间定位**，确认 SteamVR 显示 **运行中**，再核对近期可见基站数和追踪设备位置。

> 如果 Doorman 连接不稳定，先退出 SteamVR，在 **信道** 中选择目标接收器，依次点击 **单次扫描** 和 **自动优选信道**，再按界面提示保存。

---

## 本地开发构建

在 Windows 上准备 Node.js 22 或更高版本和 Rust stable，从仓库根目录运行以下命令，构建前端和 Tauri 桌面程序。

<details>
<summary>国内网络下载依赖较慢时，可先设置镜像</summary>

```powershell
$env:NPM_CONFIG_REGISTRY = "https://registry.npmmirror.com"
$env:RUSTUP_DIST_SERVER = "https://rsproxy.cn"
$env:RUSTUP_UPDATE_ROOT = "https://rsproxy.cn/rustup"
```

</details>

```powershell
cd xjbhouse-ui
npm ci
npm run build
cd src-tauri
cargo build --release
```

生成的程序位于 `xjbhouse-ui\src-tauri\target\release\xjbhouse.exe`。完整发行包还需要 `driver_lighthouse.dll`、`xjbhouse_bridge.dll` 和固件。Windows 原生组件使用 Linux/MinGW 交叉编译，打包流程见 [GitHub Actions](.github/workflows/build.yml) 和 [PVE 构建脚本](scripts/pve-build.ps1)。

---

## 上游致谢与开源协议

感谢 [YusufOzmen01/openhouse](https://github.com/YusufOzmen01/openhouse) 和 [collabora/libsurvive](https://github.com/collabora/libsurvive) 在 Lighthouse 光学定位、基站固件和 Doorman 无线通信方面的开源工作。

XJBHouse 采用 [MIT 许可证](LICENSE)，是由社区开发的工具，与 Valve 或 HTC 没有隶属关系。
