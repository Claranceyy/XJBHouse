import type { InstallerStatus } from '../types';

export type UpdateAction = 'desktop' | 'driver' | 'close';

export interface UpdateConfirmation {
  confirmed: true;
  version: string;
  driverRoot: string | null;
  replaced: boolean;
  approvedRuntimes: string[];
}

export type UpdatePlan = Omit<UpdateConfirmation, 'confirmed'> & { action: UpdateAction; names: string[] };

export function planUpdate(action: UpdateAction, version: string, st: InstallerStatus): UpdatePlan {
  if (!Array.isArray(st?.runningRuntimes) || st.runningRuntimes.some(p => !p)) {
    throw new Error('无法确认 Steam 和 SteamVR 的运行状态，请稍后重试');
  }
  const managed = st.installed || st.replaced || st.hasStockBackup || st.driverRepairRequired;
  const sync = action === 'driver' || (action === 'desktop' && managed);
  if (sync && (!st.steamvrValid || !st.steamvrRoot)) {
    throw new Error('找不到 SteamVR 安装目录，请先在「驱动」页选择目录');
  }
  if (action === 'desktop' && ((st.steamvrValid && !st.driverFound) ||
      (sync && (!st.hasStockBackup || st.installed === st.replaced)))) {
    throw new Error('无法核对定位驱动或原厂备份，请先在「驱动」页修复后再更新');
  }
  return {
    action, version,
    driverRoot: sync ? st.steamvrRoot : null,
    replaced: Boolean(sync && st.replaced),
    names: sync || action === 'close' ? [...st.runningRuntimes] : [],
    approvedRuntimes: sync || action === 'close' ? [...(st.runtimeIds ?? st.runningRuntimes)] : [],
  };
}

export function verifyUpdatePlan(plan: UpdatePlan, st: InstallerStatus): UpdateConfirmation {
  const next = planUpdate(plan.action, plan.version, st);
  if (next.driverRoot !== plan.driverRoot || next.replaced !== plan.replaced ||
      next.approvedRuntimes.some(p => !plan.approvedRuntimes.includes(p))) {
    throw new Error('驱动或正在运行的程序有变化，操作已取消。请重新确认。');
  }
  // Narrow the approval if the user closed some processes while reading the prompt.
  return {
    confirmed: true, version: plan.version, driverRoot: plan.driverRoot,
    replaced: plan.replaced, approvedRuntimes: next.approvedRuntimes,
  };
}

export function updatePrompt(plan: UpdatePlan) {
  const desktop = plan.action === 'desktop';
  const closeOnly = plan.action === 'close';
  const running = plan.approvedRuntimes.length > 0;
  const driver = plan.replaced ? '修复并更新 XJB 定位驱动' : '更新 XJB 定位驱动';
  const title = closeOnly ? '强制关闭 Steam 和 SteamVR' :
    desktop ? '更新 XJBHouse ' + plan.version : driver;
  const scope = closeOnly ? '' : desktop ?
    (plan.driverRoot
      ? '将同步更新桌面程序和 XJB 定位驱动，完成后重启 XJBHouse。'
      : '本次只更新并重启 XJBHouse，不会安装驱动或关闭 SteamVR。')
    : '将安装 XJBHouse 随附的定位驱动。安装完成后请重启 SteamVR。';
  const recovery = plan.replaced ? '检测到驱动已被覆盖。将先备份当前原厂驱动，再恢复 XJB 定位驱动。' : '';
  const detected = plan.names.some(p => /^vr/i.test(p)) ? 'SteamVR' :
    plan.names.some(p => /^steam/i.test(p)) ? 'Steam' : '相关进程';
  const warning = running
    ? '检测到 ' + detected + ' 正在运行。' +
      (desktop ? '下载并验证更新包后将' : '确认后将') +
      '强制关闭 Steam、SteamVR 和相关进程，当前 VR 游戏将退出，未保存的进度可能丢失。请先保存游戏。'
    : '';
  return {
    title, scope, recovery, warning,
    confirmLabel: closeOnly ? '强制关闭' : running ? '关闭并更新' : '立即更新',
    cancelLabel: closeOnly ? '取消' : '稍后更新',
  };
}
