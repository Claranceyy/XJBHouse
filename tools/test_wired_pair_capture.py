"""Offline capture tests. No desktop or USB access."""

import json
import tempfile
import unittest
import zipfile
from pathlib import Path

import wired_pair_capture as cap

TARGET = 0x6A00002E
OLD = 0x6A00002D
BEFORE = {
    "serial": "LHR-A",
    "hwid": 1,
    "pid": 0x2300,
    "family": "newer",
    "known": True,
    "packagedRadioVersion": TARGET,
    "radioVersion": OLD,
}
AFTER = dict(BEFORE, radioVersion=TARGET)
START = {"method": cap.FLASH, "params": {"serials": ["LHR-A"], "restore": False}}
FINISHED = {"jobId": 5, "running": False, "finished": True, "ok": True}


def row(t, kind, data):
    return {"time_ms": t, "event": kind, "data": data}


def scan(t, *devices, **flags):
    return row(t, "usb.scan", {"wiredDevices": list(devices), **flags})


def begin(terminal=FINISHED, request=START):
    s = cap.Session({"newer": TARGET})
    s.observe(scan(10, BEFORE))
    s.observe(row(20, "request", request))
    s.observe(
        row(21, "reply", {"method": cap.FLASH, "state": {"jobId": 5, "running": True}})
    )
    s.observe(row(22, "job.state", terminal))
    return s


class TestCapture(unittest.TestCase):
    def test_restore_uses_stock_version_from_same_native_job(self):
        stock = 0x5D27B2A9
        for outcome in ("verified", "mismatch", "pending", "other", "missing"):
            s = cap.Session({"newer": TARGET}, restore=True)
            s.observe(scan(1, AFTER))
            self.assertIsNone(s.target)
            s.observe(row(2, "request", {"method": cap.FLASH, "params": {
                "serials": ["LHR-A"], "restore": True,
            }}))
            check = dict(
                serial="LHR-B" if outcome == "other" else "LHR-A",
                pid=0x2300, hwid=1, expected=stock, restore=True,
                observed=stock if outcome == "verified" else TARGET,
                state=outcome,
            )
            finished = dict(FINISHED, ok=outcome in ("verified", "missing"),
                            wiredChecks=[] if outcome == "missing" else [check])
            s.observe(row(3, "reply", {"method": cap.FLASH, "state": finished}))
            if outcome in ("other", "missing"):
                self.assertTrue(s.problem)
                continue
            self.assertFalse(s.problem)
            self.assertEqual(s.target, stock)
            self.assertEqual(s.terminal, "completed" if outcome == "verified" else outcome)
            s.observe(scan(100, dict(AFTER, radioVersion=stock)))
            self.assertIsNone(s.readback())
            s.observe(scan(1500, dict(AFTER, radioVersion=stock)))
            self.assertEqual(s.readback(), stock)

    def test_same_or_newer_readback(self):
        for d in (BEFORE, AFTER):
            s = begin()
            s.observe(scan(23, d))
            s.observe(scan(24, d))
            self.assertIsNone(s.readback())
            s.observe(scan(1600, d))
            self.assertEqual(s.readback(), d["radioVersion"])

    def test_reboot_transient(self):
        s = begin()
        for t, d in [(50, BEFORE), (600, dict(AFTER, radioVersion=0)), (1800, AFTER)]:
            s.observe(scan(t, d))
            self.assertIsNone(s.readback())
        s.observe(scan(4000, AFTER))
        self.assertEqual(s.readback(), TARGET)

    def test_different_device_unknown_and_partial_scans(self):
        for observation in (
            scan(3000),
            scan(3000, AFTER, BEFORE),
            scan(3000, AFTER, busy=True),
            scan(3000, AFTER, activeWiredSkipped=True),
            *[
                scan(3000, dict(AFTER, **change))
                for change in [
                    {"serial": "LHR-B"},
                    {"hwid": 2},
                    {"pid": 0x2301},
                    {"family": "tracker10"},
                    {"known": False},
                    {"bootloader": True},
                    {"radioVersion": 0},
                    {"packagedRadioVersion": OLD},
                ]
            ],
        ):
            s = begin()
            s.observe(scan(30, AFTER))
            s.observe(observation)
            self.assertIsNone(s.readback(), observation)

    def test_wrong_job_and_failed_job(self):
        for job in [
            dict(FINISHED, jobId=4),
            dict(FINISHED, jobId=6),
            dict(FINISHED, ok=False),
            dict(FINISHED, running=True),
        ]:
            s = begin(job)
            s.observe(scan(100, AFTER))
            s.observe(scan(2100, AFTER))
            self.assertIsNone(s.readback())

    def test_no_status_race_and_guide(self):
        s = cap.Session({"newer": TARGET})
        s.observe(scan(1, BEFORE))
        s.observe(
            row(
                2,
                "request",
                {
                    "method": cap.FLASH,
                    "params": {"expectedDevices": [{"serial": "LHR-A"}]},
                },
            )
        )
        s.observe(row(3, "job.state", dict(FINISHED, jobId=99)))
        self.assertIsNone(s.terminal)
        s.observe(row(4, "reply", {"method": cap.FLASH, "state": FINISHED}))
        self.assertEqual(s.terminal, "completed")
        s.observe(scan(4, AFTER))
        s.observe(scan(3000, AFTER))
        self.assertIsNone(s.readback())
        s.observe(scan(5000, AFTER))
        self.assertEqual(s.readback(), TARGET)

    def test_restore_repeat_and_rejected(self):
        for p in (
            {"serials": ["LHR-A"], "restore": True},
            {"serials": ["LHR-B"]},
            {"serials": ["LHR-A", "LHR-B"]},
        ):
            self.assertTrue(begin(request={"method": cap.FLASH, "params": p}).problem)
        s = begin()
        s.observe(row(100, "request", START))
        self.assertTrue(s.problem)
        s = cap.Session({"newer": TARGET})
        s.observe(scan(1, BEFORE))
        s.observe(row(2, "request", START))
        s.observe(row(3, "bridge.error", {"method": cap.FLASH, "error": "busy"}))
        self.assertTrue(s.problem)

    def test_receiver_cannot_substitute_for_readback(self):
        s = begin()
        s.observe(row(200, "request", {"method": "dongles.pair"}))
        s.observe(
            row(
                400,
                "receiver.snapshot",
                {
                    "dongles": [
                        {
                            "serial": "D",
                            "pairing": True,
                            "joinsHeard": 3,
                            "slots": [
                                {
                                    "active": False,
                                    "storedRadio": TARGET,
                                    "radio": 0,
                                    "serial": "LHR-A",
                                }
                            ],
                        }
                    ]
                },
            )
        )
        self.assertTrue(s.window_seen)
        self.assertEqual(s.pair_requests, 1)
        self.assertIsNone(s.readback())

    def test_incomplete_record_and_export(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "run"
            folder.mkdir()
            s = cap.Session({"newer": TARGET})
            r = cap.Reader(folder, 11, s)
            other = folder / "bridge-99-1.jsonl"
            other.write_text(json.dumps(scan(1, AFTER)) + "\n", encoding="utf-8")
            path = folder / "bridge-11-1.jsonl"
            path.write_text(json.dumps(scan(1, BEFORE)), encoding="utf-8")
            r.poll()
            self.assertIsNone(s.base)
            with path.open("ab") as f:
                f.write(b"\n")
            r.poll()
            self.assertEqual(s.base, BEFORE)
            cap.event(folder, "operator.result", observation="蓝闪")
            (folder / "finished.marker").touch()
            with zipfile.ZipFile(cap.export(folder)) as report:
                self.assertEqual(
                    set(report.namelist()), {path.name, other.name, "capture.jsonl"}
                )
                self.assertIn("蓝闪", report.read("capture.jsonl").decode("utf-8"))
                self.assertIsNone(report.testzip())


if __name__ == "__main__":
    unittest.main()
