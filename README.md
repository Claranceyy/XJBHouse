<div align="center">

<img src="images/xjbhouse.png" alt="XJBHouse Studio Logo" width="96">

# XJBHouse Studio (OpenHouse 中文优化版)

**全中文五合一 SteamVR Lighthouse 光学定位与 Doorman 2.4GHz 无线控制工作台**  
面向中文用户与国内网络环境深度优化：发行包内置全部离线固件，安装、刷机、配对与射频排障全程无需联网或科学上网。

[![Releases](https://img.shields.io/github/v/release/Claranceyy/openhouse-CN?include_prereleases&label=Releases&color=22c55e)](https://github.com/Claranceyy/openhouse-CN/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[立即下载 Windows 发行包 (Releases)](https://github.com/Claranceyy/openhouse-CN/releases) · [核心特色](#核心特色与功能模块) · [新手快速上手](#新手快速上手4-步) · [本地构建](#本地开发构建)

</div>

---

## 界面预览

<p align="center">
  <img src="images/preview-room-dark.png" alt="XJBHouse Studio 房间定位与实时调参（暗夜石墨）" width="100%">
</p>

<p align="center">
  <img src="images/preview-firmware-dark.png" alt="XJBHouse Studio 驱动管理与硬件刷机图文引导" width="100%">
</p>

<details>
<summary>点击展开浅色陶瓷主题预览（Ceramic Alabaster）</summary>
<br>
<p align="center">
  <img src="images/preview-room-light.png" alt="XJBHouse Studio 浅色陶瓷主题" width="100%">
</p>
</details>

---

## 核心特色与功能模块

将原版分散的 5 套独立工具整合为统一的 **`xjbhouse.exe`** 桌面工作台（保留零损耗 C++20 光学定位核心与完整实时日志诊断）：

- **国内网络友好 · 离线开箱即用**：发行包已完整内置所有接收器、头显无线电与 1.0 四基站固件镜像，驱动注入、硬件刷机、无线配对与频谱扫频全程离线完成，无需科学上网。
- **房间定位（3D 视口与实时调参）**：右手 Y-up 实时三维房间视口（支持基站激光扇面、光学视线、运动轨迹切换与录制回放），位置/旋转平滑、加速度预测及 1.0+2.0 混光追踪参数实时写入生效。
- **射频频谱（2.4GHz 抗干扰排障）**：81 频点 LED 频谱柱 + 实时瀑布图，1:1 对应的 16 信道开关矩阵与 Wi-Fi 1/6/11 干扰提示，支持硬件一键扫频汇总与 `Cmd 0x30` 自适应跳频策略下发。
- **设备中继与基站管理**：直观展示主接收器 ↔ 中继器 ↔ 8 槽追踪器无线拓扑，支持单槽配对/改名/闪灯识别/纯光学模式切换；内置 2.0 基站蓝牙（BLE）管理，一键自动排布避免信道冲突。
- **驱动固件与新手刷机图文引导**：一键安全注入 SteamVR 驱动并自动保存原厂 `.stock` 备份，随时无损还原；内置 **Holyiot 21017**（磁铁触发 DFU）、**Nordic PCA10059**、**ProMicro nRF52840**（含 31.2mm 外置天线焊点标注）、**Kuroshin** 及 **HTC 1.0 基站** `CRP DISABLD` 矢量 PCB 图文教程。
- **头显内 VR 面板 & 现代桌面体验**：SteamVR 内直接呼出完整功能面板并用激光操控，进入 VR 游戏关闭面板后自动休眠（零占用）；支持暗夜石墨 / 浅色陶瓷 / 跟随系统三态切换、全站连续性微动效、系统减弱动态效果与键盘导航，并附带 **实时日志** 模块方便排障。

---

## 新手快速上手（4 步）

> 首次打开 `xjbhouse.exe` 会自动弹出交互式新手引导向导（覆盖驱动注入、原装/Doorman 方案选择、接收器与手柄/追踪器刷机及配对避让），日常使用中也可随时点击顶栏 **「向导」** 重新打开。

1. **下载并解压**  
   前往 [Releases](https://github.com/Claranceyy/openhouse-CN/releases) 下载 `xjbhouse-windows-x64.zip`，解压到**不含中文及特殊符号**的任意路径（如 `D:\XJBHouse`），双击运行 `xjbhouse.exe`。  
   > 国内网络若直接下载 GitHub 附件较慢，可使用任意 GitHub 下载加速镜像获取压缩包；解压后所有功能均可全程离线运行。
2. **安装 SteamVR 驱动**  
   切换到顶栏 **「驱动固件」** 页：若界面提示进程运行中，先点击 **「一键关闭 Steam / SteamVR」**，再点击 **「注入驱动」**（首次注入会自动保存原厂 `.stock` 备份，日后可随时点击「卸载还原原厂」一键无损恢复）。
3. **（可选）接收器首刷与 2.4GHz 抗干扰优化**  
   - 使用 Doorman 接收器的新手，可在 **「驱动固件 → 首刷 / Index」** 中选择对应硬件型号，对照内置矢量 PCB 图文步骤完成刷机。  
   - 刷机或连接接收器后，建议前往 **「射频频谱」** 执行一次环境扫频，点击 **「自动优选信道」** 避开家中路由器 Wi-Fi 频段干扰。
4. **启动 SteamVR 使用**  
   正常启动 SteamVR 后，软件顶栏状态会自动变为 **「SteamVR 运行中 / 定位在线」**，此时既可在桌面实时调参，也可在头显内呼出 **「VR 面板」** 随时调整与查看状态。

---

## 本地开发构建

如仅需日常使用，请直接下载 Releases 成品包；如需从源码自行编译 `XJBHouse Studio` 前端与 Tauri 桌面外壳（需 Node.js 22+ 与 Rust stable）：

```powershell
# 国内网络建议配置 npm 与 crates.io 镜像加速（可选）
$env:NPM_CONFIG_REGISTRY = "https://registry.npmmirror.com"
$env:RUSTUP_DIST_SERVER = "https://rsproxy.cn"
$env:RUSTUP_UPDATE_ROOT = "https://rsproxy.cn/rustup"

# 1. 构建前端与桌面端外壳 (输出 xjbhouse-ui\src-tauri\target\release\xjbhouse.exe)
cd xjbhouse-ui
npm ci
npm run build
cd src-tauri
cargo build --release
```

> 底层 C++20 SteamVR 驱动（`driver_lighthouse.dll`）、原生桥接库（`xjbhouse_bridge.dll`）与离线固件由 Linux/MinGW 交叉编译生成，可参考 `.github/workflows/build.yml` 或本地 `scripts/pve-build.ps1`。

---

## 上游致谢与开源协议

- 核心光学定位解算引擎、1.0 四基站固件与 Doorman 无线协议源自开源项目 **[YusufOzmen01/openhouse](https://github.com/YusufOzmen01/openhouse)** 及 **[collabora/libsurvive](https://github.com/collabora/libsurvive)**，特此致谢。
- 本项目严格遵循 **MIT License** 开源协议，详见 [LICENSE](LICENSE)。
- 本项目为社区开源工具，与 Valve Corporation 或 HTC Corporation 无任何关联。
