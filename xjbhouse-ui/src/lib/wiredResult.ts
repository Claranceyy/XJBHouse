import type { FirmwareWiredDevice, JobStatus } from '../types';

type Target = Pick<FirmwareWiredDevice, 'serial' | 'pid' | 'hwid' | 'packagedRadioVersion'>;

export function wiredSelection(devices: Target[]) {
  const expectedDevices = devices.map(({ serial, pid, hwid, packagedRadioVersion }) =>
    ({ serial, pid, hwid, packagedRadioVersion }));
  return { serials: expectedDevices.map(d => d.serial), expectedDevices };
}

// An older bridge can report OK solely from Watchman's output. Never run success
// callbacks (including auto-unpair) without the results for this exact selection.
export function wiredResult(job: JobStatus, params: Record<string, unknown>): JobStatus {
  if (job.running || !job.finished) return job;
  const targets = params.expectedDevices as Target[] | undefined;
  const checks = job.wiredChecks;
  const restore = params.restore === true;
  const matched = Array.isArray(targets) && targets.length > 0 && Array.isArray(checks) &&
    checks.length > 0 && checks.length <= targets.length &&
    new Set(targets.map(t => t.serial)).size === targets.length && checks.every((c, i) => {
      const t = targets[i];
      return c && c.serial === t.serial && c.pid === t.pid && c.hwid === t.hwid && c.restore === restore &&
        !!c.serial && !c.serial.startsWith('(') && !!c.pid && !!c.hwid &&
        Number.isInteger(c.expected) && c.expected > 0 && c.expected < 0xffffffff &&
        (restore ? ![0x6a, 0x0a].includes(c.expected >>> 24) : c.expected === t.packagedRadioVersion);
    });
  const problem = matched ? checks.find(c => c.state !== 'verified' || c.observed !== c.expected) : undefined;
  if (job.ok && !job.error && matched && checks.length === targets.length && !problem) {
    return { ...job, wiredOutcome: 'verified', statusText: restore
      ? '已确认原厂版本。请拔线开机，检查原装接收器连接。'
      : '已确认 Doorman 版本。请拔线开机，检查无线连接。' };
  }
  // Preserve actual launch/tool errors, including errors on later batch items.
  if (!job.ok && job.error && !problem) return job;
  const mismatch = problem?.state === 'mismatch' && Number.isInteger(problem.observed) &&
    problem.observed > 0 && problem.observed < 0xffffffff && problem.observed !== problem.expected;
  const label = problem ? problem.serial + ' · ' : '';
  const message = label + (mismatch ? '固件未生效。请重新开机后核对版本。' : '版本待确认。请重新连接 USB 并检查设备版本。');
  return { ...job, ok: false, wiredOutcome: mismatch ? 'mismatch' : 'pending', statusText: message, error: message };
}
