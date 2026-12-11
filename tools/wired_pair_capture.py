"""Interactive Windows capture for a manual XJBHouse wired flash followed by pairing."""
import argparse
import csv
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid

import hid

APP_PIDS = {0x2300, 0x2012, 0x2022}
BOOT_PIDS = {0x2301, 0x2011}
SYSTEM = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32"


def now_ms():
    return time.time_ns() // 1_000_000


def event(folder, name, **data):
    with (folder / "capture.jsonl").open("a", encoding="utf-8") as log:
        log.write(json.dumps({"time_ms": now_ms(), "event": name, "data": data},
                             ensure_ascii=False) + "\n")


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def manifest(root):
    files = ["xjbhouse.exe", "xjbhouse-diagnostics.exe", "xjbhouse_bridge.dll",
             "firmwares/radio/doorman-radio-wm3.fw", "firmwares/radio/doorman-radio-neo.bin"]
    images = {}
    for name in files:
        path = root / name
        images[name] = {"sha256": sha256(path), "bytes": path.stat().st_size}
        if name.endswith((".fw", ".bin")):
            offset = 0x24 if name.endswith(".fw") else 0x18
            images[name]["target_version"] = f"0x{int.from_bytes(path.read_bytes()[offset:offset+4], 'little'):08X}"
    return {"root": str(root), "version": (root / "VERSION.txt").read_text().strip(),
            "build": json.loads((root / "BUILD.json").read_text())["source_commit"], "files": images}


def parse_version(raw):
    start = 2 if raw[:1] == b"\x83" else 3 if raw[:2] in (b"\x00\x83", b"\xff\x83") else 0
    if not start or len(raw) < start or raw[start - 1] < 5:
        return None
    end = min(len(raw), start + raw[start - 1])
    for i in range(start, end - 4, 5):
        if raw[i] == 5:
            return int.from_bytes(raw[i+1:i+5], "little")
    return None


def inspect_usb(folder, phase, expected=None):
    all_hid = [d for d in hid.enumerate(0x28DE, 0) if d["product_id"] in APP_PIDS | BOOT_PIDS]
    inventory = sorted({(d["serial_number"] or "", d["product_id"]) for d in all_hid})
    event(folder, "usb.inventory", phase=phase, devices=inventory)
    serials = {serial for serial, pid in inventory if pid in APP_PIDS and serial}
    if expected is None and len(serials) != 1:
        print("当前 USB 目标数为", len(serials), "。请仅连接一台要测试的手柄或追踪器。")
        return None, None
    serial = expected or next(iter(serials))
    if expected and expected not in serials:
        event(folder, "usb.target_missing", phase=phase, serial=expected)
    paths = [d for d in all_hid if d["serial_number"] == serial and d["product_id"] in APP_PIDS
             and d["interface_number"] == 2]
    for info in sorted(paths, key=lambda d: d["usage_page"] < 0xFF00):
        device = hid.device()
        try:
            device.open_path(info["path"])
            # Watchman VRC 0x83 asks for version TLVs. No update, pairing or reset commands are sent.
            for report_id, size in ((0, 65), (255, 64)):
                for attempt in range(3):
                    request = bytes([report_id, 0x83]) + bytes(size - 2)
                    try:
                        device.send_feature_report(request)
                        found_report = False
                        for _ in range(4):
                            data = bytes(device.get_feature_report(report_id, size))
                            version = parse_version(data)
                            event(folder, "usb.version_reply", phase=phase, serial=serial, pid=info["product_id"],
                                  report_id=report_id, usage_page=info["usage_page"], raw=data.hex(),
                                  version=f"0x{version:08X}" if version else None)
                            if version:
                                print(f"{phase}  {serial}  无线电版本 0x{version:08X}")
                                return serial, version
                            found_report |= version is not None
                            time.sleep(0.005)
                    except OSError as exc:
                        event(folder, "usb.report_error", phase=phase, serial=serial, report_id=report_id,
                              error=str(exc))
                        break
                    if not found_report:
                        break
                    time.sleep(0.025)
        except OSError as exc:
            event(folder, "usb.open_error", phase=phase, serial=serial, error=str(exc))
        finally:
            device.close()
    event(folder, "usb.version_unavailable", phase=phase, serial=serial, candidates=len(paths))
    print(f"{phase}  {serial}  未读到无线电版本，原因已记录。")
    return serial, None


def existing_processes():
    out = subprocess.check_output([str(SYSTEM / "tasklist.exe"), "/fo", "csv", "/nh"],
                                  creationflags=subprocess.CREATE_NO_WINDOW)
    names = {"xjbhouse.exe", "xjbhouse-diagnostics.exe", "vrserver.exe", "vrmonitor.exe",
             "vrstartup.exe", "lhsession.exe", "lighthouse_watchman_update.exe"}
    return [r[0] for r in csv.reader(out.decode("mbcs", errors="replace").splitlines())
            if r and r[0].lower() in names]


def bridge_records(folder):
    for path in folder.glob("bridge-*.jsonl"):
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                yield json.loads(line)
            except ValueError:
                continue  # another thread may still be writing the last line


def completed_flash(folder, serial):
    records = sorted(bridge_records(folder), key=lambda e: e["time_ms"])
    started = accepted = False
    terminal = None
    for record in records:
        name, data = record["event"], record["data"]
        if name == "request" and data["method"] == "firmware.flash_wired":
            params = data["params"]
            serials = params.get("serials") or [d.get("serial") for d in params.get("expectedDevices", [])]
            started = serial in serials and not params.get("restore")
            accepted = False
            terminal = None
        if started and name == "reply" and data["method"] == "firmware.flash_wired":
            accepted = True
            state = data.get("state", {})
            if state.get("finished") and not state.get("running"):
                terminal = "completed" if state.get("ok") else "failed"
        if started and name == "bridge.error" and data["method"] == "firmware.flash_wired":
            terminal = "rejected"
        if accepted and name == "job.state" and not data.get("running") and data.get("finished"):
            terminal = "completed" if data.get("ok") else "failed"
    return terminal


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
    while (!(Test-Path -LiteralPath (Join-Path $env:XJBHOUSE_WIRED_TRACE_DIR 'finished.marker'))) {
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


def run(root, folder):
    pkg = manifest(root)
    event(folder, "package", **pkg)
    if pkg["version"] != "1.3.6.02":
        raise ValueError("请从 1.3.6.02 发布目录运行本次测试。")
    print("日志目录", folder, flush=True)
    print("选一台当前运行原厂或 01 的测试设备，用 USB 数据线连接。保留原有绑定。")
    input("请退出其他 XJBHouse、SteamVR 和本地追踪服务后，按回车读取刷前版本：")
    while (busy := existing_processes()):
        input("请先关闭 " + ", ".join(busy) + "，再按回车：")
    while True:
        serial, current = inspect_usb(folder, "before")
        if serial:
            break
        input("调整 USB 连接后按回车重查，Ctrl+C 可结束：")
    if current in (0x6A00002E, 0x0A00001F):
        print("该设备已经运行 02。要复现指定的升级路径，请选一台当前在原厂或 01 的测试设备。")
        event(folder, "already_running_target", serial=serial, version=current)
        return
    details = input("记录设备型号、刷前来源（原厂/01/不详）及此前是否绑定这只接收器：").strip()
    event(folder, "operator.baseline", serial=serial, details=details)
    env = {**os.environ, "XJBHOUSE_WIRED_TRACE_DIR": str(folder)}
    watcher = subprocess.Popen([str(SYSTEM / "WindowsPowerShell/v1.0/powershell.exe"), "-NoProfile",
                                "-NonInteractive", "-Command", WATCH], env=env,
                               creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        app = subprocess.Popen([str(root / "xjbhouse-diagnostics.exe")], env=env, cwd=root)
        event(folder, "app.start", pid=app.pid)
        print("打开诊断版「管理设备」，进入 USB 添加设备页面，等到显示目标设备。")
        input("此时尚未刷写。按回车检查日志是否已经开始写入：")
        while not any(r["event"] == "capture.open" for r in bridge_records(folder)):
            if app.poll() is not None:
                raise RuntimeError("诊断版已退出，尚未看到采集回执。")
            input("尚未收到界面日志。请打开管理设备、刷新一次，再按回车；Ctrl+C 可结束。")
        print("现在可在诊断版仅选择", serial, "，手动执行「刷入 Doorman 无线电固件」。")
        while True:
            input("等界面显示结果，保留 USB 连接，回到此窗口按回车：")
            result = completed_flash(folder, serial)
            if result:
                break
            print("还没有收到这台设备的刷写结束记录。请保持应用与 USB 连接；Ctrl+C 可保存现有日志退出。")
        event(folder, "flash.terminal", serial=serial, outcome=result)
        print("工具结果", result)
        while "lighthouse_watchman_update.exe" in (p.lower() for p in existing_processes()):
            input("刷写工具进程仍在运行，等它退出后按回车，再读回版本：")
        for attempt in range(2):
            _, version = inspect_usb(folder, "after", serial)
            if version or attempt == 1:
                break
            input("暂未读到同一设备的版本。保留 USB 连接，等设备重启稳定后按回车再读取一次：")
        if result != "completed":
            print("本次工具已经报错，现有记录已保留。")
            return
        input("现在拔掉目标的 USB 数据线，回到「管理设备」的接收器页面，按回车标记：")
        event(folder, "operator.unplugged", serial=serial)
        print("若它已自动上线，请照实记录为旧绑定重连。否则手动开启接收器 30 秒配对窗口，")
        print("让目标设备按该型号的方式进入配对。保持设备页面打开，观察目标槽位至窗口结束。")
        outcome = input("记录结果（原槽位重连 / 新配对成功 / 窗口结束仍离线），以及设备指示灯和槽位：")
        event(folder, "operator.result", serial=serial, observation=outcome)
    finally:
        (folder / "finished.marker").touch()
        try:
            watcher.wait(timeout=3)
        except subprocess.TimeoutExpired:
            watcher.terminate()


def main():
    opts = argparse.ArgumentParser()
    opts.add_argument("--root", type=Path)
    opts.add_argument("--check", action="store_true")
    args = opts.parse_args()
    root = args.root or Path(sys.executable if getattr(sys, "frozen", False) else __file__).resolve().parent
    if args.check:
        print(json.dumps(manifest(root), ensure_ascii=False))
        print("connected Watchman HID interfaces:", len(hid.enumerate(0x28DE, 0)))
        return
    name = datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
    folder = Path(os.environ["LOCALAPPDATA"]) / "xjbhouse" / "logs" / "wired-pair" / name
    folder.mkdir(parents=True)
    try:
        run(root, folder)
    except (KeyboardInterrupt, EOFError):
        event(folder, "operator.interrupted")
    except Exception as exc:
        event(folder, "capture.error", error=str(exc))
        print("采集提示：", exc)
    print("本次日志保存在", folder)
    if sys.stdin.isatty():
        input("按回车关闭采集窗口。")


if __name__ == "__main__":
    main()
