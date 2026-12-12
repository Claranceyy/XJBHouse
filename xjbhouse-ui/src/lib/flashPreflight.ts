import { flashDriverBlock, type InstallerStatus } from '../types.ts';

const changed = '驱动或正在运行的程序有变化，操作已取消。请重新确认。';
const unknown = '无法确认 Steam 和 SteamVR 已退出，已中止刷写。';

export function driverMatches(st: InstallerStatus, version?: string): boolean {
  const release = (v: string) => v.split('-')[0].replace(/^v/i, '');
  return Boolean(st?.installed && !st.replaced && !st.driverRepairRequired && !st.driverOutdated &&
    st.installedVersion && release(st.installedVersion) === release(version || st.version));
}

// The UI must use the same installation throughout confirmation, shutdown and
// driver sync. The native offline permit still decides whether writing is safe.
export function flashPreflightBlock(
  before: InstallerStatus | null,
  current: InstallerStatus | null,
  approvedRuntimes: readonly string[] = [],
): string {
  if (!current || !Array.isArray(current.runningRuntimes)) return unknown;
  const block = flashDriverBlock(current);
  if (block) return block;
  const names = current.runningRuntimes;
  const ids = current.runtimeIds ?? names;
  if (!Array.isArray(ids) || Boolean(names.length) !== Boolean(ids.length) ||
      [...names, ...ids].some(s => typeof s !== 'string' || !s.trim())) return unknown;
  if (ids.some(id => !approvedRuntimes.includes(id))) return changed;
  if (typeof current.installed !== 'boolean' || typeof current.steamvrRoot !== 'string') return changed;
  if (before && (current.steamvrRoot !== before.steamvrRoot ||
      current.installed !== before.installed || current.steamvrValid !== before.steamvrValid ||
      current.driverFound !== before.driverFound || current.hasStockBackup !== before.hasStockBackup)) return changed;
  if (current.installed && (!current.steamvrRoot.trim() || !current.steamvrValid || !current.driverFound ||
      !current.hasStockBackup)) return '无法核对定位驱动或原厂备份，请先在「驱动」页修复后再更新';
  return '';
}

export function flashAfterUpdateBlock(
  before: InstallerStatus,
  current: InstallerStatus | null,
  version: string,
): string {
  const block = flashPreflightBlock(before, current);
  if (block) return block;
  return current && driverMatches(current, version) ? '' : changed;
}
