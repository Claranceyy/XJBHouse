import { formatVersionTag, isInstalledDriverOutdated, type AppInfo, type InstallerStatus } from '../types.ts';

export const ONBOARDING_KEY = 'xjb-onboarding-v1';
export type GuideExit = 'later' | 'remind' | 'completed' | 'dismissed';

export function shouldOfferGuide(launch: AppInfo['launch'], urlTab: string | null, saved: string | null) {
  if (launch.overlay_mode || launch.post_ota || launch.ota_rollback_error || launch.deep_link_url) return false;
  if ([launch.initial_page, launch.open_tab, urlTab].some(page => page && page.toLowerCase() !== 'room')) return false;
  return saved !== 'completed' && saved !== 'dismissed';
}

export function guidePreference(): string | null {
  try {
    return localStorage.getItem(ONBOARDING_KEY);
  } catch {
    return null;
  }
}

export function rememberGuideExit(reason: GuideExit) {
  // Closing a manually reopened guide must also preserve an existing explicit choice.
  if (reason === 'later') return true;
  try {
    if (reason === 'remind') localStorage.removeItem(ONBOARDING_KEY);
    else localStorage.setItem(ONBOARDING_KEY, reason);
    return true;
  } catch {
    return false;
  }
}

export function driverUpdateTitle(st: InstallerStatus | null, appVersion: string): string {
  if (st?.driverRepairRequired) return '当前 XJB 定位驱动缺少刷写保护，请更新驱动';
  const installed = st?.installedVersion?.trim();
  if (!installed) return '无法确认 XJB 定位驱动的版本，请更新驱动';
  const current = formatVersionTag(installed);
  const next = formatVersionTag(appVersion);
  return current === next ? '请重新安装 XJB 定位驱动' : `XJB 定位驱动需要更新（${current} → ${next}）`;
}

export function driverSetup(st: InstallerStatus | null, version?: string) {
  if (!st) return { label: '待确认', action: '安装驱动', ready: false, hint: '点「重新检测」获取当前驱动状态。' };
  if (!st.steamvrValid) {
    return { label: '目录无效', action: '安装驱动', ready: false,
      hint: '找不到 SteamVR。请点「浏览」选择 SteamVR 文件夹，通常在 steamapps/common 下。如果还没安装，请先在 Steam 中安装。' };
  }
  if (st.replaced || (!st.installed && (st.driverRepairRequired || st.hasStockBackup))) {
    return { label: st.replaced ? '已被覆盖' : '需修复', action: '修复驱动', ready: false,
      hint: '请点「修复驱动」后再刷写固件。若 SteamVR 正在更新，请先等它更新完。' };
  }
  if (!st.installed) {
    return { label: '待安装', action: '安装驱动', ready: false,
      hint: '要用 XJB 定位，请点「安装驱动」。软件会先备份 SteamVR 原厂驱动，再换成 XJB 驱动。' };
  }
  if (!st.hasStockBackup) {
    return { label: '缺少原厂备份', action: '重装驱动', ready: false,
      hint: '缺少原厂备份。请在 Steam 中验证 SteamVR 文件完整性，恢复原厂驱动后再安装 XJB 驱动。' };
  }
  if (st.driverRepairRequired || isInstalledDriverOutdated(st, version)) {
    return { label: '需更新', action: '更新驱动', ready: false,
      hint: st.driverRepairRequired
        ? '当前驱动无法防止 SteamVR 与 XJBHouse 同时刷写设备。请先点「更新驱动」。'
        : '请点「更新驱动」，然后重启 SteamVR 让新驱动生效。' };
  }
  return { label: '已就绪', action: '重装驱动', ready: true, hint: '驱动已就绪，直接点「下一步」即可。无需关闭 SteamVR 或重装驱动。' };
}
