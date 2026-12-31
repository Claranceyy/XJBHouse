<div align="center">

<img src="images/xjbhouse.png" alt="XJBHouse" width="96">

# XJBHouse

[简体中文](README.md) · [English](README.en.md) · [日本語](README.ja.md) · **한국어**

**SteamVR용 VIVE Lighthouse 트래킹 도구**

XJBHouse는 OpenHouse를 기반으로 합니다. 데스크톱과 VR에서 트래킹 상태를 확인하고, 추적 설정을 조정하고, 공간을 보정할 수 있습니다.

[![Releases](https://img.shields.io/github/v/release/Claranceyy/XJBHouse?include_prereleases&label=Releases&color=22c55e)](https://github.com/Claranceyy/XJBHouse/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[Windows용 다운로드](https://github.com/Claranceyy/XJBHouse/releases) · [주요 기능](#주요-기능) · [시작하기](#시작하기) · [빌드 방법](#빌드-방법)

</div>

---

## 화면 미리보기

처음 실행할 때 설정 마법사에서 언어를 선택할 수 있습니다. 나중에 변경하려면 **드라이버 → 표시 언어** 메뉴를 여세요. 아래 화면은 앱에 내장된 데모 데이터를 사용합니다.

<p align="center">
  <img src="images/ko/preview-room-dark.png" alt="다크 모드의 공간 탭에 표시된 베이스 스테이션 두 대의 커버리지, 기기 위치 및 전역 추적 설정" width="100%">
</p>

<p align="center">
  <img src="images/ko/preview-firmware-dark.png" alt="SteamVR 드라이버 상태, 앱 업데이트, 업데이트 기록, 표시 언어를 보여 주는 드라이버 탭" width="100%">
</p>

<details>
<summary>라이트 모드로 공간 탭 보기</summary>

<p align="center">
  <img src="images/ko/preview-room-light.png" alt="라이트 모드의 룸 보기와 추적 설정" width="100%">
</p>

</details>

---

## 주요 기능

- **공간** 탭에서 베이스 스테이션의 커버리지와 기기 위치를 3D로 확인하고 트래킹 데이터를 기록할 수 있습니다. 오버슈트 억제, 포즈 스무딩, 트래킹 이상 방지 설정을 전체 기기에 적용하거나 트래커별로 조정할 수 있습니다. **커버리지 지도** 를 켜고 걸어 다니면 광학 추적이 약한 위치를 확인할 수 있습니다. **프로필** 에서 선택한 대상의 세 가지 설정을 저장하거나 전환하고 가져오거나 내보낼 수 있습니다.
- **헤드셋** 탭에서 주사율, 해상도, 배터리 잔량을 확인할 수 있습니다. 일회성 보정이나 연속 보정으로 헤드셋과 Lighthouse의 트래킹 공간을 맞출 수 있습니다. **표정** 탭에서는 눈 움직임과 표정을 실시간으로 확인하고 OSC 출력을 설정할 수 있습니다. 두 기능 모두 베타 버전입니다.
- **헤드셋 프로필** 은 SteamVR이 전달하는 기기 정보에 따라 자동으로 전환됩니다. 각 프로필에는 `H00001` 같은 코드가 있으며 방별로 베이스 스테이션 배치와 일회성 및 연속 보정을 따로 저장합니다. 업데이트 후에는 기존 데이터를 이어받을 헤드셋을 먼저 연결하세요. 여러 헤드셋의 스트리밍 식별 정보가 같다면 **헤드셋** 또는 **공간** 에서 프로필을 추가하고 이름을 지정한 뒤 다시 연결할 때 코드로 선택하세요.
- **베이스 스테이션 이동 시 알림만 표시합니다.** 현재 배치로 추적을 계속하며 알림을 닫아도 자동으로 초기화되지 않습니다. 실제로 이동하면 정확도가 떨어질 수 있습니다. 편한 시간에 **공간 → 확인 후 재학습** 에서 현재 방의 재학습을 확인하세요. 배치를 먼저 백업한 후 추적이 잠시 중단될 수 있습니다. SteamVR을 다시 시작할 필요는 없습니다. 배치 초기화 메뉴에서 마지막 백업을 복원할 수 있습니다.
- **기기** 탭에서 컨트롤러와 트래커를 페어링하고, 트래커를 신체 부위에 할당하고, 배터리 잔량을 확인할 수 있습니다. Doorman 수신기와 중계기를 관리하고 연결된 컨트롤러와 트래커의 전원을 한 번에 끌 수도 있습니다. **상태** 에서는 최근 60초간의 광학 가시율, 패킷 손실, 연결 중단, 배터리 잔량을 바탕으로 트래커 점수를 표시합니다.
- **채널** 탭에서 2.4 GHz 대역을 스캔할 수 있습니다. 스펙트럼, 워터폴 그래프, 패킷 손실률을 보고 간섭을 확인한 뒤 16개 채널 중에서 Doorman 수신기에 사용할 채널을 자동 또는 수동으로 선택하세요.
- **베이스** 탭에서 Bluetooth로 Lighthouse 2.0 베이스 스테이션을 깨우거나 대기 모드로 전환할 수 있습니다. 채널 충돌도 자동으로 해결할 수 있습니다.
- **로그** 탭에서 실시간 메시지를 확인하고 SteamVR 세션을 분석하거나 진단 자료를 ZIP 파일로 내보낼 수 있습니다.
- Windows 배포 패키지에는 트래킹 드라이버와 수신기, 무선 모듈, Lighthouse 1.0 베이스 스테이션용 펌웨어가 포함되어 있습니다. 드라이버 설치, 동봉된 펌웨어 쓰기, 기기 페어링은 오프라인에서도 가능합니다.

---

## 시작하기

1. [Releases](https://github.com/Claranceyy/XJBHouse/releases)에서 `xjbhouse-windows-x64.zip`을 다운로드하세요. `C:\XJBHouse`처럼 폴더 이름이 영문과 숫자로만 된 경로에 압축을 모두 풀고 `xjbhouse.exe`를 실행하세요. 처음 실행하면 설정 마법사가 열립니다. 오른쪽 위의 **가이드** 버튼으로 언제든지 다시 열 수 있습니다.
2. **드라이버 설치** 단계에서 SteamVR 설치 경로를 확인하세요. 설치나 업데이트가 필요하면 게임 진행 상황을 저장하고 Steam과 SteamVR을 종료한 뒤 **드라이버 설치** 또는 **드라이버 업데이트** 버튼을 누르세요. **준비됨** 상태라면 다음 단계로 넘어가세요. 처음 설치할 때 기본 드라이버가 자동으로 백업됩니다. 복원하려면 **드라이버 → 기본 드라이버 복원** 메뉴를 선택하세요.
3. **무선 연결 방식** 단계에서 수신기를 선택하세요. Valve Index 내장 수신기나 VIVE 순정 수신기를 사용한다면 **순정 수신기** 항목을 선택하세요. 펌웨어를 쓸 필요가 없습니다. **Doorman 방식** 사용 시 펌웨어가 이미 설치되어 있다면 바로 **무선 페어링** 단계로 이동하세요. 펌웨어를 써야 한다면 먼저 기기 모델을 확인하세요. 작업이 끝날 때까지 전원과 케이블 연결을 유지하고 SteamVR을 실행하지 마세요.
4. **설정 확인** 단계를 마친 뒤 SteamVR을 실행하세요. **공간** 탭에서 SteamVR 상태가 **실행 중**으로 표시되는지 확인하고, 최근 관측된 베이스 스테이션 수와 기기 위치를 확인하세요.

> Doorman 연결이 불안정하면 SteamVR을 종료하고 **채널** 탭에서 수신기를 선택하세요. **한 번 스캔** 버튼과 **최적 채널 선택** 버튼을 차례로 누른 뒤 화면 안내에 따라 설정을 저장하세요.

---

## 빌드 방법

Windows에서 프런트엔드와 Tauri 데스크톱 앱을 빌드하려면 Node.js 22 이상과 Rust 안정 버전을 설치하세요. 저장소 루트에서 다음 명령을 실행하세요.

```powershell
cd xjbhouse-ui
npm ci
npm run build
cd src-tauri
cargo build --release
```

실행 파일은 `xjbhouse-ui\src-tauri\target\release\xjbhouse.exe`에 생성됩니다. 전체 배포 패키지에는 `driver_lighthouse.dll`, `xjbhouse_bridge.dll`과 펌웨어도 필요합니다. Windows 네이티브 구성 요소는 Linux에서 MinGW로 교차 컴파일합니다. 패키지 제작 과정은 [GitHub Actions 워크플로](.github/workflows/build.yml)와 [PVE 빌드 스크립트](scripts/pve-build.ps1)를 참고하세요.

---

## 기여 프로젝트 및 라이선스

Lighthouse 광학 트래킹, 베이스 스테이션 펌웨어, Doorman 무선 통신 기술을 오픈 소스로 공개한 [YusufOzmen01/openhouse](https://github.com/YusufOzmen01/openhouse)와 [collabora/libsurvive](https://github.com/collabora/libsurvive) 기여자 여러분께 감사드립니다.

XJBHouse는 [MIT 라이선스](LICENSE)로 배포하는 커뮤니티 프로젝트입니다. Valve 및 HTC와는 관련이 없습니다.
