<div align="center">

<img src="images/xjbhouse.png" alt="XJBHouse" width="96">

# XJBHouse

[简体中文](README.md) · [English](README.en.md) · **日本語** · [한국어](README.ko.md)

**SteamVR 用の VIVE Lighthouse トラッキングツール**

XJBHouse は OpenHouse をベースにしています。デスクトップや VR 内で、トラッキング状況の確認、パラメーターの調整、空間のキャリブレーションができます。

[![Releases](https://img.shields.io/github/v/release/Claranceyy/XJBHouse?include_prereleases&label=Releases&color=22c55e)](https://github.com/Claranceyy/XJBHouse/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[Windows 版をダウンロード](https://github.com/Claranceyy/XJBHouse/releases) · [主な機能](#主な機能) · [使い方](#使い方) · [ビルド手順](#ビルド手順)

</div>

---

## 画面の紹介

初回起動時は設定ガイドで言語を選べます。後から変更するには、**ドライバー → 表示言語** を開きます。以下の画面では内蔵のデモデータを使用しています。

<p align="center">
  <img src="images/ja/preview-room-dark.png" alt="ダークモードのルーム画面。2 台のベースステーションのカバー範囲、デバイスの位置、共通の追跡設定を表示" width="100%">
</p>

<p align="center">
  <img src="images/ja/preview-firmware-dark.png" alt="ドライバー画面。SteamVR ドライバーの状態、アプリの更新、更新履歴、表示言語を確認できます" width="100%">
</p>

<details>
<summary>ライトモードのルーム画面を見る</summary>

<p align="center">
  <img src="images/ja/preview-room-light.png" alt="ライトモードのルームビューと追跡設定" width="100%">
</p>

</details>

---

## 主な機能

- **ルーム** では、ベースステーションのカバー範囲とデバイスの位置を 3D で確認し、トラッキングデータを記録できます。オーバーシュート抑制、姿勢・位置の平滑化、追跡異常の抑制は、全体またはトラッカーごとに調整できます。**カバレッジマップ** を有効にして歩くと、光学追跡が弱い場所を確認できます。**プリセット** から選択した対象の 3 項目を保存、切り替え、インポート、エクスポートできます。
- **ヘッドセット** では、リフレッシュレート、解像度、バッテリー残量を確認できます。単発または連続キャリブレーションで、ヘッドセットと Lighthouse のトラッキング空間を合わせます。**顔** では目の動きや表情をリアルタイムで確認し、OSC 出力を設定できます。どちらもベータ版です。
- **ヘッドセットプロファイル** は SteamVR の識別情報に応じて自動で切り替わります。各プロファイルには `H00001` などの番号が付き、部屋ごとにベースステーション配置と単発・連続キャリブレーションを別々に保存します。更新後は以前のデータを引き継ぐため、いつものヘッドセットを先に接続してください。複数台が同じ識別情報で配信される場合は、**ヘッドセット** または **ルーム** でプロファイルを追加して名前を付け、再接続時に番号で選びます。
- **部屋の変更通知** には、配置済みのベースステーション 3 台以上とトラッキングデバイス 2 台以上の安定したデータが必要です。複数台の移動を検出した場合、初期設定では通知のみ行います。プロファイルごとに **現在の部屋を自動でバックアップして再学習** を有効にできます。再学習中は追跡が一時的に中断します。**ルーム** の配置リセットから前回のバックアップを復元したり、2 台構成で手動再学習したりできます。
- **デバイス** では、コントローラーやトラッカーのペアリング、身体の部位への割り当て、バッテリー残量の確認、Doorman レシーバーと中継器の管理ができます。接続中のコントローラーとトラッカーの電源をまとめて切ることもできます。**健康状態** では直近 60 秒の光学追跡、パケット損失、中断、電池残量からトラッカーを評価します。
- **チャンネル** では 2.4 GHz 帯をスキャンできます。スペクトラム、ウォーターフォール表示、パケットロス率から干渉を確認し、Doorman レシーバーで使用するチャンネルを 16 個の中から自動または手動で選択できます。
- **基地局** では Bluetooth 経由で Lighthouse 2.0 ベースステーションを起動したり、スタンバイにしたりできます。チャンネルの重複も自動で解消できます。
- **ログ** では、リアルタイムのメッセージを確認し、SteamVR のセッションを分析して、診断情報を ZIP ファイルに出力できます。
- Windows 版にはトラッキングドライバーと、レシーバー、無線モジュール、Lighthouse 1.0 ベースステーション用のファームウェアが同梱されています。ドライバーのインストール、同梱ファームウェアの書き込み、ペアリングはオフラインで行えます。

---

## 使い方

1. [Releases](https://github.com/Claranceyy/XJBHouse/releases) から `xjbhouse-windows-x64.zip` をダウンロードし、`C:\XJBHouse` など、英数字のみのフォルダーにすべて展開します。`xjbhouse.exe` を実行すると、初回は設定ガイドが開きます。右上の **ガイド** からいつでも開き直せます。
2. **ドライバー導入** で SteamVR のインストール先を確認します。インストールや更新が必要な場合は、ゲームを保存して Steam と SteamVR を終了し、**ドライバーをインストール** または **ドライバーを更新** を選びます。**準備完了** と表示されたら次に進みます。初回インストール時に純正ドライバーがバックアップされます。元に戻すには **ドライバー → 純正に戻す** を選びます。
3. **無線接続方式** でレシーバーを選びます。Valve Index 内蔵または VIVE 純正のレシーバーなら **純正レシーバー** を選びます。ファームウェアの書き込みは不要です。**Doorman 方式** で書き込み済みの場合は **無線ペアリング** に進めます。書き込みが必要な場合は先に機種を確認し、完了するまでケーブルを抜いたり、電源を切ったり、SteamVR を起動したりしないでください。
4. **設定の確認** を終えたら SteamVR を起動します。**ルーム** で SteamVR が **実行中** になっていることを確認し、直近で観測されたベースステーションの台数とデバイスの位置を確認します。

> Doorman の接続が不安定な場合は SteamVR を終了し、**チャンネル** で対象のレシーバーを選びます。**1 回スキャン**、**チャンネルを自動選択** の順にクリックし、画面の案内に従って設定を保存してください。

---

## ビルド手順

Windows でフロントエンドと Tauri デスクトップアプリをビルドするには、Node.js 22 以降と安定版の Rust をインストールし、リポジトリのルートで以下を実行します。

```powershell
cd xjbhouse-ui
npm ci
npm run build
cd src-tauri
cargo build --release
```

実行ファイルの出力先は `xjbhouse-ui\src-tauri\target\release\xjbhouse.exe` です。配布パッケージには `driver_lighthouse.dll`、`xjbhouse_bridge.dll`、ファームウェアも必要です。Windows 用のネイティブコンポーネントは Linux 上の MinGW でクロスコンパイルします。パッケージ作成手順は [GitHub Actions のワークフロー](.github/workflows/build.yml) と [PVE ビルドスクリプト](scripts/pve-build.ps1) を参照してください。

---

## 謝辞とライセンス

Lighthouse の光学トラッキング、ベースステーションのファームウェア、Doorman の無線通信に関する成果を公開してくださった [YusufOzmen01/openhouse](https://github.com/YusufOzmen01/openhouse) と [collabora/libsurvive](https://github.com/collabora/libsurvive) の皆様に感謝します。

XJBHouse は [MIT ライセンス](LICENSE) で公開しているコミュニティプロジェクトです。Valve および HTC とは独立して開発しています。
