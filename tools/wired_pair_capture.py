"""Passive recorder for one operator-controlled XJBHouse USB + Doorman session.

The diagnostic desktop app owns all USB and receiver access. This process only
observes its JSONL stream and the updater process. It never sends bridge calls.
"""

import argparse
import csv
import hashlib
import json
import os
import subprocess
import sys
import time
import uuid
import zipfile
from datetime import datetime
from pathlib import Path

SYSTEM = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32"
FLASH = "firmware.flash_wired"
RADIOS = {
    "newer": ("firmwares/radio/doorman-radio-wm3.fw", 0x24),
    "tracker10": ("firmwares/radio/doorman-radio-neo.bin", 0x18),
}


def now_ms():
    return time.time_ns() // 1_000_000


def event(folder, name, **data):
    with (folder / "capture.jsonl").open("a", encoding="utf-8") as log:
        log.write(
            json.dumps(
                {"time_ms": now_ms(), "event": name, "data": data}, ensure_ascii=False
            )
            + "\n"
        )


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def version(value):
    return f"0x{value:08X}" if value else "未读到"


def manifest(root):
    build = json.loads((root / "BUILD.json").read_text(encoding="utf-8-sig"))
    test = build.get("test_build", {})
    if not test.get("flash_interlock") or test.get("wired_trace_schema") != 3:
        raise ValueError(
            "请使用本次完整的 XJBHouse-PairTest 文件夹，不要混用旧诊断版或正式版。"
        )
    files = {f["file"]: f["sha256"] for f in build["artifacts"]}
    files["xjbhouse.exe"] = test["shell_sha256"]
    radio = {}
    for family, (name, offset) in RADIOS.items():
        files[name] = test["firmware_sha256"][name]
        raw = (root / name).read_bytes()
        radio[family] = int.from_bytes(raw[offset : offset + 4], "little")
        if not radio[family]:
            raise ValueError(f"未读到固件版本 {name}")
    for name in (
        "xjbhouse.exe",
        "xjbhouse_bridge.dll",
        "driver_lighthouse.dll",
        *(name for name, _ in RADIOS.values()),
    ):
        if sha256(root / name) != files[name]:
            raise ValueError(f"文件与测试包不一致，已停止启动。{name}")
    return {
        "root": str(root),
        "label": test["label"],
        "files": files,
        "target": radio,
        "interlock": test["flash_interlock"],
    }


def existing_processes():
    out = subprocess.check_output(
        [str(SYSTEM / "tasklist.exe"), "/fo", "csv", "/nh"],
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    names = {
        "steam.exe",
        "vrservice.exe",
        "vrserver.exe",
        "vrmonitor.exe",
        "vrstartup.exe",
        "monado-service.exe",
        "lhsession.exe",
        "lighthouse_watchman_update.exe",
    }
    return [
        r[0]
        for r in csv.reader(out.decode("mbcs", errors="replace").splitlines())
        if r and (r[0].lower() in names or r[0].lower().startswith("xjbhouse"))
    ]


def one_device(data):
    if data.get("busy") or data.get("activeWiredSkipped"):
        return None
    devices = data.get("wiredDevices", [])
    if len(devices) != 1:
        return None
    device = devices[0]
    if (
        device.get("bootloader")
        or not device.get("known")
        or not device.get("hwid")
        or not device.get("serial")
        or device["serial"].startswith("(")
        or device.get("family") not in RADIOS
        or not device.get("radioVersion")
    ):
        return None
    return device


class Session:
    """Track one USB identity and one accepted job in bridge append order."""

    def __init__(self, targets, restore=False):
        self.targets = targets
        self.restore = restore
        self.check = None
        self.base = None
        self.target = None
        self.requested = False
        self.job = None
        self.terminal = None
        self.stopped = None
        self.samples = []
        self.problem = None
        self.opened = None
        self.receivers = {}
        self.pair_requests = 0
        self.window_seen = False

    def observe(self, row):
        kind, data, stamp = row["event"], row["data"], row["time_ms"]
        if kind == "capture.open":
            self.opened = data
        elif kind == "receiver.snapshot":
            for receiver in data.get("dongles", []):
                serial = receiver.get("serial")
                if not serial:
                    continue
                self.window_seen |= bool(receiver.get("pairing"))
                self.receivers[serial] = receiver
        elif kind == "request" and data.get("method") == "dongles.pair":
            self.pair_requests += 1
        elif kind == "usb.scan" and not self.requested:
            if data.get("busy") or data.get("activeWiredSkipped"):
                return
            device = one_device(data)
            self.base = device
            packaged = self.targets[device["family"]] if device else None
            self.target = None if self.restore else packaged
            if device and device.get("packagedRadioVersion") != packaged:
                self.problem = "界面使用的固件与测试包不一致"
        elif kind == "request" and data.get("method") == FLASH:
            params = data["params"]
            serials = params.get("serials") or [
                d.get("serial") for d in params.get("expectedDevices", [])
            ]
            if self.requested:
                self.problem = "同一场次出现多次刷写请求"
            elif (
                not self.base
                or serials != [self.base["serial"]]
                or params.get("restore", False) is not self.restore
            ):
                self.problem = "未取得同一台设备的刷前版本，或操作类型与本次测试不符"
            self.requested = True
        elif self.requested and not self.problem:
            if kind == "bridge.error" and data.get("method") == FLASH:
                self.problem = "刷写请求被拒绝，详见界面和日志"
            elif kind == "reply" and data.get("method") == FLASH:
                state = data.get("state", {})
                self.job = state.get("jobId")
                if not self.job:
                    self.problem = "没有本次任务编号"
                else:
                    self.observe_job(state, stamp)
            elif kind == "job.state" and self.job and data.get("jobId") == self.job:
                self.observe_job(data, stamp)
            elif (
                kind == "usb.scan"
                and self.terminal in ("completed", "pending", "mismatch")
                and stamp > self.stopped
            ):
                if data.get("busy") or data.get("activeWiredSkipped"):
                    return
                device = one_device(data)
                if not device or any(
                    device.get(k) != self.base.get(k)
                    for k in ("serial", "pid", "hwid", "family", "packagedRadioVersion")
                ):
                    self.samples.clear()
                else:
                    self.samples.append((stamp, device["radioVersion"]))

    def observe_job(self, state, stamp):
        if self.terminal is None and state.get("finished") and not state.get("running"):
            self.stopped = stamp
            self.terminal = "completed" if state.get("ok") else "failed"
            checks = state.get("wiredChecks") or []
            if not checks and not (self.restore and state.get("ok")):
                return
            check = checks[0] if len(checks) == 1 else {}
            expected = check.get("expected")
            if (
                not self.base
                or any(check.get(k) != self.base.get(k) for k in ("serial", "pid", "hwid"))
                or check.get("restore") is not self.restore
                or not isinstance(expected, int)
                or not 0 < expected < 0xFFFFFFFF
                or (self.restore and expected >> 24 in (0x6A, 0x0A))
                or (not self.restore and expected != self.target)
            ):
                self.problem = "未取得同一设备的目标版本，已停止判定。"
                return
            self.target = expected
            self.check = check
            if state.get("ok"):
                if check.get("state") != "verified" or check.get("observed") != expected:
                    self.problem = "任务与设备回读不一致，已停止判定。"
            elif check.get("state") in ("pending", "mismatch"):
                self.terminal = check["state"]

    def readback(self):
        if self.problem or self.terminal not in ("completed", "pending", "mismatch") or len(self.samples) < 2:
            return None
        # Require independent, spaced scans. A stale first response can be
        # superseded by two newer scans once the device has rebooted.
        last_time, last = self.samples[-1]
        for when, radio in reversed(self.samples[:-1]):
            if radio != last:
                break
            if last_time - when >= 1000:
                return last
        return None


class Reader:
    def __init__(self, folder, pid, session):
        self.folder, self.pid, self.session = folder, pid, session
        self.offset = 0

    def poll(self):
        path = next(self.folder.glob(f"bridge-{self.pid}-*.jsonl"), None)
        if path is None:
            return
        with path.open("rb") as stream:
            stream.seek(self.offset)
            for line in stream:
                if not line.endswith(b"\n"):
                    break
                self.session.observe(json.loads(line))
                self.offset += len(line)


# Observe the updater process independently of the UI, without opening any USB handles.
WATCH = r"""
$ErrorActionPreference='Stop'
$log=Join-Path $env:XJBHOUSE_WIRED_TRACE_DIR 'watchman.jsonl'
$enc=New-Object Text.UTF8Encoding($false)
function Write-Row($type,$data) {
    $row=@{time_ms=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();event=$type;data=$data}
    [IO.File]::AppendAllText($log,(ConvertTo-Json -Compress -InputObject $row)+[Environment]::NewLine,$enc)
}
try {
    $tracked=@{}
    Write-Row 'watch.ready' @{interval_ms=120}
    while ((Get-Process -Id ([int]$env:XJB_CAPTURE_PARENT) -ErrorAction SilentlyContinue) -and !(Test-Path -LiteralPath (Join-Path $env:XJBHOUSE_WIRED_TRACE_DIR 'finished.marker'))) {
        foreach ($p in [Diagnostics.Process]::GetProcessesByName('lighthouse_watchman_update')) {
            $id=$p.Id
            if ($tracked.ContainsKey($id)) { $p.Dispose(); continue }
            try {
                $null=$p.Handle
                $tracked[$id]=$p
                $proc=Get-CimInstance Win32_Process -Filter ("ProcessId="+$id) -ErrorAction SilentlyContinue
                Write-Row 'Start' @{pid=$id;command_line=$proc.CommandLine}
            } catch { Write-Row 'process.unavailable' @{pid=$id;error=$_.Exception.Message} }
        }
        foreach ($id in @($tracked.Keys)) {
            $p=$tracked[$id]
            if ($p.HasExited) {
                Write-Row 'Stop' @{pid=$id;exit_code=$p.ExitCode}
                $tracked.Remove($id)
                $p.Dispose()
            }
        }
        Start-Sleep -Milliseconds 120
    }
} catch {Write-Row 'watch.unavailable' @{error=$_.Exception.Message}}
"""


def validate_app(root, opened):
    if not opened:
        return False
    for field, name in (("exe", "xjbhouse.exe"), ("bridge", "xjbhouse_bridge.dll")):
        if not opened.get(field) or not (root / name).samefile(opened[field]):
            raise ValueError(
                "诊断程序加载的文件不属于当前测试包，请保留日志并停止测试。"
            )
    return True


def record_outcome(folder):
    print("请等界面操作结束。若仍在刷写，保持供电和 USB 连接。")
    outcome = input("记录看到的结果和指示灯颜色（可留空），按回车保存日志包：").strip()
    event(folder, "operator.result", observation=outcome)


def monitor(root, folder, app, targets, restore=False):
    session = Session(targets, restore)
    reader = Reader(folder, app.pid, session)
    started = time.monotonic()
    announced = None
    wait_notice = False
    print("正在等诊断版读取设备。请停留在「设备 → 管理设备」，先不要刷写。")
    print("若无法继续，按 Ctrl+C 保存已有记录。采集器不会中止界面中的操作。")
    while True:
        reader.poll()
        if app.poll() is not None:
            event(folder, "app.exit", code=app.returncode)
            print("诊断版已退出，正在保存已有记录。")
            return
        if not validate_app(root, session.opened):
            if time.monotonic() - started > 40:
                raise RuntimeError(
                    "没有收到诊断版日志，请勿开始刷写。请先退出其他 XJBHouse。"
                )
        elif session.problem or session.terminal == "failed":
            print(session.problem or "工具报错，请保留现场。")
            event(folder, "flash.unconfirmed", reason=session.problem or "failed")
            break
        elif not session.requested:
            dev = session.base
            if not dev:
                if not wait_notice and time.monotonic() - started > 12:
                    print(
                        "未读到唯一设备的版本。请只接一台已支持的手柄或追踪器，点击「刷新」。"
                    )
                    wait_notice = True
                announced = None
            elif announced != (dev["serial"], dev["radioVersion"]):
                current = dev["radioVersion"]
                announced = dev["serial"], current
                event(folder, "usb.baseline", device=dev, target=session.target)
                if session.restore:
                    print(dev["serial"], "当前", version(current))
                    if current >> 24 not in (0x6A, 0x0A) or not dev.get("hasStockImage"):
                        print("设备已是其他固件，或缺少原厂文件。请勿刷写。")
                        event(folder, "unsupported.baseline")
                        break
                    print("恢复原厂记录已就绪。如需实测，仅手动确认一次。保持 USB 连接，等界面核对版本。")
                    continue
                print(
                    f"{dev.get('modelName') or 'USB 设备'}  {dev['serial']}  当前 {version(current)}  目标 {version(session.target)}"
                )
                if current == session.target:
                    print("已经是目标版本，跳过刷写，仅观察配对。")
                    event(folder, "pair_only", serial=dev["serial"])
                    return pairing(folder, reader)
                if current >> 24 in (0x6A, 0x0A) and (
                    current >> 24 != session.target >> 24 or current > session.target
                ):
                    print("当前 Doorman 固件较新或系列不匹配，不要降级。")
                    event(folder, "unsupported.baseline")
                    break
                print(
                    "已开始记录。确认型号、序列号和接收器后，如需实测，仅手动刷这台的 Doorman 一次。"
                )
                print(
                    "完成后先保持 USB 连接，等这里核对版本。请勿重复刷写、解绑或恢复原厂。"
                )
        elif not session.terminal:
            if announced != "job":
                announced = "job"
                event(
                    folder, "flash.observed", device=session.base, target=session.target
                )
                print("正在记录刷写过程。请保持 USB 连接，等界面任务结束。")
        else:
            if announced != "done":
                announced = "done"
                wait_notice = False
                event(
                    folder,
                    "flash.terminal",
                    jobId=session.job,
                    outcome=session.terminal,
                    check=session.check,
                )
                print("目标版本", version(session.target))
                if session.terminal == "completed":
                    print("界面已确认版本。请保持 USB 连接，关闭结果弹窗，在「管理设备」等待复核。")
                else:
                    print("界面未确认目标版本。请勿重刷或解绑。任务结束后可重新开机并接回 USB，在「管理设备」刷新。")
            elapsed = now_ms() - session.stopped
            live = session.readback()
            if live and live == session.target:
                others = [
                    p for p in existing_processes() if p.lower() != "xjbhouse.exe"
                ]
                if not others:
                    event(
                        folder,
                        "usb.confirmed",
                        serial=session.base["serial"],
                        version=live,
                        samples=session.samples[-2:],
                    )
                    print("同一台设备两次读回目标版本", version(live))
                    if session.restore:
                        print("已确认原厂版本。无需进行 Doorman 配对。")
                        break
                    return pairing(folder, reader)
            if elapsed > 45000 and live and live != session.target:
                print(
                    "同一台设备仍为",
                    version(live),
                    "，与目标不符。请保留现场，不要重刷。",
                )
                event(folder, "usb.mismatch", version=live, target=session.target)
                break
            if elapsed > 12000 and announced == "done" and not wait_notice:
                print(
                    "尚未完成核验。请保持 USB 连接、退出 Steam 和 SteamVR，回到管理设备点击「刷新」。"
                )
                wait_notice = True
            if elapsed > 60000:
                print(
                    "没有确认同一设备已更新或刷写工具仍在运行。请保留现场，不要重刷。"
                )
                event(folder, "usb.unconfirmed", samples=session.samples[-4:])
                break
        time.sleep(0.35)
    record_outcome(folder)
    reader.poll()


def pairing(folder, reader):
    event(folder, "pairing.observe")
    print("确认没有刷写任务后，拔掉目标设备的 USB 数据线并开机。保留接收器连接。")
    print("若已自动重连，直接记录。否则手动开一次 30 秒配对，并让设备进入配对模式。")
    print("保持设备页可见，观察到窗口结束。不要清槽或重刷。")
    record_outcome(folder)
    reader.poll()
    s = reader.session
    event(
        folder,
        "pairing.end",
        commands=s.pair_requests,
        window_seen=s.window_seen,
        receivers=list(s.receivers),
        problem=s.problem,
    )


def run(root, folder):
    pkg = manifest(root)
    event(folder, "package", **pkg)
    print("这是实机日志采集。手动确认刷写会写入硬件。采集器不会刷写、配对或清槽。")
    mode = input("选择记录内容。1 恢复原厂，2 刷入 Doorman 或仅配对。直接回车退出。\n").strip()
    if mode not in ("1", "2"):
        return
    restore = mode == "1"
    event(folder, "capture.mode", restore=restore)
    print("只接一台测试设备。请先退出 Steam、SteamVR、其他 XJBHouse 和本地追踪服务。")
    if not restore:
        print("配对测试请保留 Doorman 接收器。")
    while busy := existing_processes():
        input("请退出 " + ", ".join(busy) + "，再按回车检查：")
    env = {
        **os.environ,
        "XJBHOUSE_WIRED_TRACE_DIR": str(folder),
        "XJB_CAPTURE_PARENT": str(os.getpid()),
    }
    watcher = None
    try:
        try:
            watcher = subprocess.Popen(
                [
                    str(SYSTEM / "WindowsPowerShell/v1.0/powershell.exe"),
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    WATCH,
                ],
                env=env,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        except OSError as exc:
            event(folder, "watch.unavailable", error=str(exc))
        app = subprocess.Popen(
            [str(root / "xjbhouse.exe"), "--open-tab", "devices"], env=env, cwd=root
        )
        event(folder, "app.start", pid=app.pid)
        monitor(root, folder, app, pkg["target"], restore)
    finally:
        (folder / "finished.marker").touch()
        if watcher:
            try:
                watcher.wait(timeout=4)
            except subprocess.TimeoutExpired:
                event(folder, "watch.timeout")


def export(folder):
    # Raw files remain in place even if ZIP creation is interrupted.
    result = folder.with_suffix(".zip")
    with zipfile.ZipFile(result, "x", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(folder.glob("*.jsonl")):
            archive.write(path, path.name)
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path)
    parser.add_argument(
        "--check", action="store_true", help="Verify package files only"
    )
    args = parser.parse_args()
    root = (
        args.root
        or Path(sys.executable if getattr(sys, "frozen", False) else __file__)
        .resolve()
        .parent
    )
    root = root.resolve()
    if args.check:
        print(json.dumps(manifest(root), ensure_ascii=False))
        return
    name = datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
    folder = (
        Path(os.environ["LOCALAPPDATA"]) / "xjbhouse" / "logs" / "wired-pair" / name
    )
    folder.mkdir(parents=True)
    print("正在保存日志", folder, flush=True)
    try:
        run(root, folder)
    except (KeyboardInterrupt, EOFError):
        event(folder, "operator.interrupted")
        print("已结束采集。进行中的设备操作请在原界面确认结果。")
    except (
        OSError,
        ValueError,
        RuntimeError,
        KeyError,
        TypeError,
        subprocess.SubprocessError,
    ) as exc:
        event(folder, "capture.error", error=str(exc))
        print("采集提示", exc)
    try:
        print("本次日志包", export(folder))
    except (OSError, zipfile.BadZipFile) as exc:
        print("打包失败，原始日志仍在", folder, exc)
    if sys.stdin.isatty():
        try:
            input("按回车退出采集器。")
        except (EOFError, KeyboardInterrupt):
            pass


if __name__ == "__main__":
    main()
