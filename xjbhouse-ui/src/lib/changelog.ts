import type { ChangelogEntry, OtaCheckResult } from '../types';

const RELEASE_TAG_BASE_URL = 'https://github.com/Claranceyy/XJBHouse/releases/tag/';

export interface ResolvedChangelogEntry extends ChangelogEntry {
  normalizedTag: string;
  isCurrent: boolean;
  isNewUpdate: boolean;
  origin: 'online' | 'local';
}

export type ChangelogBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'bullet'; text: string }
  | { kind: 'paragraph'; text: string };

export type InlineRun =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'code'; text: string };

/**
 * Built-in release history for instant first-paint & offline fallback,
 * plus unreleased local build notes.
 */
export const BUILTIN_CHANGELOG_ENTRIES: ReadonlyArray<ChangelogEntry> = [
  {
    tag: 'v1.3.8',
    releaseName: 'v1.3.8',
    publishedAt: '2026-12-31',
    releasePageUrl: `${RELEASE_TAG_BASE_URL}v1.3.8`,
    notes: [
      '### 本次更新亮点',
      '- **按头显自动切换档案**。每台头显独立保存各房间的基站布局、单次校准和连续校准。升级后请先连接原来的头显，首个档案会继承旧数据。串流身份重复时可按编号选档。',
      '- **基站移位只提醒，继续当前追踪**。桌面和 VR 均可查看提示。收起后不会自动重置，只有手动确认才会备份并重学当前房间，无需重启 SteamVR。',
      '- **房间布局支持备份和恢复**。重置前可选择仅重学当前房间或清除全部房间。默认仅重学当前房间，并保留一份重置前的布局备份。',
      '- **批量升级和关机支持按设备重试**。升级重试前重新核对设备身份、在线状态和版本，跳过已完成、待重新开机及已离线的设备。一键关机后会核对结果，可以只重试仍在线的设备。',
      '- **新增覆盖热力图和追踪健康评分**。在「房间定位」中带着设备走动，查看光学覆盖较弱的位置。在「设备」中查看最近 60 秒的光学可见率、丢包、断流与电量。',
      '- **新增追踪参数方案**。支持保存、切换、导入和导出三项追踪参数，可应用到全局或单台追踪器。',
      '- **基站与报告状态更清楚**。区分近期光学可见、本次已发现和蓝牙状态。驱动报告保存后可打开所在文件夹，失败时显示原因。',
      '',
      '### 使用提示',
      '- 已移除 1.0 与 2.0 基站混用功能。同一空间请统一使用 1.0 或 2.0 基站。',
      '- 升级后请在「驱动」页更新驱动并重启 SteamVR，以启用按房间重置等新功能。',
    ].join('\n'),
  },
  {
    tag: 'v1.3.7.01',
    releaseName: 'v1.3.7.01',
    publishedAt: '2026-12-26',
    releasePageUrl: `${RELEASE_TAG_BASE_URL}v1.3.7.01`,
    notes: [
      '### 本次更新亮点',
      '- **设备列表支持一键关机**。可同时向在线手柄和追踪器发送关机指令，支持原装接收器和 Doorman。列表会显示目标数量，操作后提示未确认的设备。',
      '- **无线升级期间保护设备**。设备列表通过接收器和槽位识别正在升级的设备。驱动在接收和发送普通关机请求时再次检查升级状态，保留固件升级所需的重启和关机流程。',
      '- **降低多设备追踪开销**。减少姿态更新、基站可见性统计和遥测空闲轮询的重复工作。',
      '- **改善 PICO Space Pro 眼动追踪**。保留眼睑的连续开合幅度，改善眼动数据的稳定性。',
      '',
      '### 使用提示',
      '- 升级后请先在「驱动」页更新驱动，使驱动端的关机保护生效。刷写过程中请保持设备供电和连接，等待升级完成。',
    ].join('\n'),
  },
  {
    tag: 'v1.3.7',
    releaseName: 'v1.3.7',
    publishedAt: '2026-12-14',
    releasePageUrl: `${RELEASE_TAG_BASE_URL}v1.3.7`,
    notes: [
      '### 本次更新亮点',
      '- **有线无线电刷写与 SPI 通信根因修复（无线电固件 `0x6A00002F` / `0x0A000020`）**：移除 `lighthouse_watchman_update.exe` 对已签名 `.fw` 的 `--force-update` 二次尾注附加，彻底解决有线刷入 Doorman 或恢复 SteamVR 原厂固件时校验失败的问题；对齐 Watchman v3 主控连续低片选 SPI 握手时序，消除 `0x6A00002E` 中的 `SPIS1` / `ATTN` 卡死，并新增有线刷写后双次连续 USB 版本号回读确认。',
      '- **定位参数重构与单台追踪器独立调参**：定位调参升级为「过冲抑制 / 位姿平滑 / 追踪异常保护」三个独立滑条，支持在「房间定位」页、「设备」页及 VR 面板中为单台追踪器独立覆盖参数（支持一键恢复跟随全局）；头显、手柄和校准基准追踪器自动豁免过冲抑制及位姿平滑，连续空间校准增加有效运动门槛保护。',
      '- **双 USB 接收器有线中继、连续配对与原厂配对控制**：支持两根 Doorman 接收器（扩展固件 v3+）由电脑协调交替轮询与绑定管理；支持 30 秒配对窗口内连续配对多台追踪器，补齐 SteamVR 原厂接收器配对入口，以及未启动 SteamVR 时接收器槽位与 HUD 的无线电实时电量直读。',
      '- **批量固件升级与跨进程刷写安全加固**：按追踪器、无线中继器、接收器顺序执行可升级设备队列并校验实际绑定、板型及双分区状态；新增驱动级刷写互斥锁（`LH_FLASH_INTERLOCK`）、基站子进程 `STARTUPINFOEXW` 句柄白名单隔离与套接字防继承保护。',
      '- **日志分析、一键诊断与眼追面捕稳定性**：新增 XJBHouse / SteamVR 历史日志浏览和外部日志导入，支持按会话诊断光学、无线、基站、失光滑行及合成器帧时并导出脱敏报告；整合 PICO Space Pro 原生 3D 眼追、MinGW 调用与 Windows SEH 边界修复，加固本地 `:5353` mDNS 与 Steam Link 共存。',
      '',
      '### 使用提示',
      '- 若此前曾安装过已下架的 `v1.3.6.02`～`v1.3.6.05`，升级至 `v1.3.7` 后请先在「驱动」页更新驱动，再对 `0x6A00002E` / `0x0A00001F` 追踪器执行有线或无线无线电固件升级（`0x6A00002F` / `0x0A000020`）。',
    ].join('\n'),
  },
  {
    tag: 'v1.3.6.01',
    releaseName: 'v1.3.6.01',
    publishedAt: '2026-12-08',
    releasePageUrl: `${RELEASE_TAG_BASE_URL}v1.3.6.01`,
    notes: [
      '### 本次更新亮点',
      '- **补齐 1.0 基站与 1.0 仙女棒刷机图文指引与防呆**：在「向导」与「管理设备 → USB 添加新设备」新增可折叠的 1.0 基站 `CRP DISABLD` 背面按键图解、1.0 仙女棒单支连接与自动重连 Bootloader 指引、多台同插前置防呆，并将无线电架构直观标注为 `nRF51` / `nRF52`。',
    ].join('\n'),
  },
  {
    tag: 'v1.3.6',
    releaseName: 'v1.3.6',
    publishedAt: '2026-12-08',
    releasePageUrl: `${RELEASE_TAG_BASE_URL}v1.3.6`,
    notes: [
      '### 本次更新亮点',
      '- **定位手感重构与追踪主链路低延迟减负**：定位参数升级为「预测 / 防抖 / 防飞」三维正交滑条（含原厂直出 / 均衡默认预设，头显与校准基准追踪器自动豁免防抖延迟）；位姿线程改为事件唤醒优先提交，房间写盘、增量遥测广播与窗口隐藏态全面解耦减负。',
      '- **VR 头显内面板升级与单屏无滚动排布**：右侧重构为「空间校准（含手动微调）| 定位参数 | 眼追面捕」三大独立页，支持头显内直接调参、双滑块行程限幅与防粘连拖拽，全分页适配 `1280 × 800` 单屏一页完整显示。',
      '- **全舞台空间校准、双端提示音与外部冲突彻底停用**：桌面与 VR 统一接入校准舞台（准备倒计时、多轴引导与质量结算），提示音自动同步路由至头显串流声卡；一键停用外部 SpaceCalibrator 时同步修改 `vrserver` 内存配置、关闭 `vrappconfig` 自启并结束后台进程。',
      '- **眼追面捕行程限幅与 VRCFT v2 本地镜子修复**：新增 13 项眼/面形态 Min/Max 输出行程限幅与折叠调校面板；修复开启二进制编码后 VRChat 本地照镜子无表情及超长 OSC 包截断丢参问题，升级 PICO Connect v10.6+ 兼容配置与一键还原。',
      '- **射频链路趋势统计与刷机 / 设备管理加固**：「信道」页新增 90 秒丢包与信号双轴实时曲线、1–16 信道拉黑直方条及运行期写保护锁；根治 SteamVR 运行时 USB 句柄争抢导致的设备列表消失与主收/中继状态异常；新增双分区刷写前向量表硬件校验、软件 OTA 失败自动回滚及统一「管理设备」弹窗（移除 Index 头显内置无线电刷写）。',
      '- **全局收敛通知条、丝滑折叠动效与窗口还原修复**：顶栏下方新增可伸缩全局通知条（统一收纳外部冲突、驱动状态、刷机进度与版本更新），全应用展开区接入丝滑折叠动画，「驱动」页新增内嵌更新日志，精简 3D 房间基站地面扇形视野，并修复窗口最小化还原后偶发无法点击的问题。',
    ].join('\n'),
  },
  {
    tag: 'v1.3.5.02',
    releaseName: 'XJBHouse v1.3.5.02',
    publishedAt: '2026-12-05',
    releasePageUrl: `${RELEASE_TAG_BASE_URL}v1.3.5.02`,
    notes: [
      '### 本次更新亮点',
      '- **修复「设备」页 Doorman 接收器升级匹配**：统一 `OHDG-` 前缀与原始 USB 序列号归一化匹配，强关 SteamVR 后自动瞬态重试枚举。',
      '- **「设备」页统一固件更新弹窗**：接收器、无线电、中继器与有线/Bootloader/UF2/DFU 设备均直接在「设备」页徽章呈现，点击弹出实时进度与日志弹窗。',
      '- **跨进程排他刷机锁 & 稳定性加固**：引入 `FirmwareFlashLock` 防止并发抢写，刷机期间拦截误关窗口并强化有线刷机、多线程 `hidapi` 与面捕运行期安全。',
      '- **Radio 固件升级至 `0x6A00002D` / `0x0A00001E`**：修复有线指虎刷写假成功与中文路径固件异常，支持一键退出 `28de:2301` Bootloader 及同版本重刷恢复。',
      '- **面捕多源输入增强**：支持 VD / Steam Link / PICO Connect（含一键配置）/ 手机 / ETVR + Babble 混搭与自定义 OSC 路由。',
    ].join('\n'),
  },
  {
    tag: 'v1.3.2',
    releaseName: 'XJBHouse v1.3.2',
    publishedAt: '2026-12-05',
    releasePageUrl: `${RELEASE_TAG_BASE_URL}v1.3.2`,
    notes: [
      '### 本次更新亮点',
      '- **全新像素化三棱镜图标与 Neon Aurora 主题**。',
      '- **首次配置向导体验升级**，引导流程更直观。',
      '- **Mini 悬浮躯体小人窗口与多皮肤**（塔科夫 / 二次元 / 猫咪主题）。',
      '- **空间校准多轴质量诊断与基站自定义命名**。',
    ].join('\n'),
  },
  {
    tag: 'v1.3.0',
    releaseName: 'XJBHouse v1.3.0',
    publishedAt: '2026-12-04',
    releasePageUrl: `${RELEASE_TAG_BASE_URL}v1.3.0`,
    notes: [
      '### 本次更新亮点',
      '- **《逃离塔科夫》风格躯体穿戴电量 HUD 与拖拽自动命名**。',
      '- **连续空间校准与远距离光学追踪深度优化**。',
      '- **Doorman `0x0035` 固件跳频参数与信道掩码断电固化**。',
      '- **VR 头显内面板、无边框内置标题栏与关于/固件恢复工作台**。',
    ].join('\n'),
  },
  {
    tag: 'v1.2.0',
    releaseName: 'XJBHouse v1.2.0',
    publishedAt: '2026-12-04',
    releasePageUrl: `${RELEASE_TAG_BASE_URL}v1.2.0`,
    notes: [
      '### 本次更新亮点',
      '- **新增「头显校准 (Beta)」工作台与全量头显遥测**。',
      '- **原生内置 SpaceCalibrator 混搭空间校准（零虚表 Hook）**。',
      '- **桌面端 GPU / CPU 大幅减负优化**与信道显示细节打磨。',
    ].join('\n'),
  },
  {
    tag: 'v1.0.0',
    releaseName: 'XJBHouse v1.0.0',
    publishedAt: '2026-12-03',
    releasePageUrl: `${RELEASE_TAG_BASE_URL}v1.0.0`,
    notes: [
      '### 核心亮点',
      '- **一站式定位与射频工作台**：整合房间定位、2.4GHz 频谱瀑布、设备中继、基站 BLE 管理、驱动固件与 VR 面板。',
      '- **内置离线固件 & 国内友好 OTA**：注驱、刷机与配对无需联网，支持国内镜像自动优选在线热更新。',
      '- **新手 PCB 首刷图文引导**：覆盖 Holyiot 21017、Nordic PCA10059、ProMicro 与 1.0 基站。',
    ].join('\n'),
  },
];

export function normalizeReleaseTag(raw: string | undefined | null): string {
  const cleaned = (raw ?? '').trim().split('-')[0].replace(/^v/i, '');
  return cleaned ? `v${cleaned}` : '';
}

function parseVersionTuple(raw: string): [number, number, number, number, number] {
  const cleaned = raw.trim().replace(/^v/i, '');
  const [basePart, ...restTokens] = cleaned.split('-');
  const nums = basePart.split('.').map((p) => {
    const n = Number.parseInt(p, 10);
    return Number.isFinite(n) ? n : 0;
  });
  const out: [number, number, number, number, number] = [
    nums[0] ?? 0,
    nums[1] ?? 0,
    nums[2] ?? 0,
    Number.MAX_SAFE_INTEGER,
    nums[3] ?? 0,
  ];
  for (const tok of restTokens) {
    const lower = tok.toLowerCase();
    const rc = /^rc\.?(\d+)$/.exec(lower);
    if (rc) {
      out[3] = Number.parseInt(rc[1], 10);
      continue;
    }
    const rev = /^(?:zh|cn|r)\.?(\d+)$/.exec(lower);
    if (rev) {
      out[4] = Number.parseInt(rev[1], 10);
    }
  }
  return out;
}

export function compareReleaseTagsDesc(a: string, b: string): number {
  const va = parseVersionTuple(a);
  const vb = parseVersionTuple(b);
  for (let i = 0; i < va.length; i += 1) {
    if (va[i] !== vb[i]) return vb[i] - va[i];
  }
  return b.localeCompare(a);
}

export function isTagNewerThan(candidate: string, current: string): boolean {
  if (!candidate || !current) return false;
  return compareReleaseTagsDesc(candidate, current) < 0;
}

export function mergeChangelogEntries({
  currentVersion,
  otaInfo,
  remoteEntries,
}: {
  currentVersion: string;
  otaInfo?: OtaCheckResult | null;
  remoteEntries?: ReadonlyArray<ChangelogEntry>;
}): ResolvedChangelogEntry[] {
  const curTag = normalizeReleaseTag(currentVersion);
  const map = new Map<string, ResolvedChangelogEntry>();

  const upsert = (entry: ChangelogEntry, origin: 'online' | 'local', forceUpdateBadge = false) => {
    const norm = normalizeReleaseTag(entry.tag);
    if (!norm) return;
    const key = norm.toLowerCase();
    const prev = map.get(key);
    const notesTrimmed = (entry.notes ?? '').trim();

    // Online entry wins over local fallback unless online notes are empty and local has richer text.
    if (prev && prev.origin === 'online' && origin === 'local') {
      return;
    }
    const resolvedNotes = notesTrimmed || prev?.notes || '';
    const isCurrent = Boolean(curTag && key === curTag.toLowerCase());
    const isNewUpdate = forceUpdateBadge || (!isCurrent && isTagNewerThan(norm, curTag));

    map.set(key, {
      tag: entry.tag || norm,
      normalizedTag: norm,
      releaseName: (entry.releaseName || norm).trim(),
      notes: resolvedNotes,
      publishedAt: entry.publishedAt || prev?.publishedAt || '',
      releasePageUrl: entry.releasePageUrl || prev?.releasePageUrl || `${RELEASE_TAG_BASE_URL}${norm}`,
      isCurrent,
      isNewUpdate,
      origin: origin === 'online' ? 'online' : prev?.origin ?? 'local',
    });
  };

  for (const local of BUILTIN_CHANGELOG_ENTRIES) {
    upsert(local, 'local');
  }

  if (remoteEntries) {
    for (const remote of remoteEntries) {
      upsert(remote, 'online');
    }
  }

  if (otaInfo && !otaInfo.error && otaInfo.latestVersion) {
    const latestNorm = normalizeReleaseTag(otaInfo.latestVersion);
    const hasNotes = Boolean((otaInfo.notes ?? '').trim());
    if (latestNorm && (otaInfo.hasUpdate || hasNotes)) {
      const existing = map.get(latestNorm.toLowerCase());
      if (existing && existing.origin === 'online') {
        map.set(latestNorm.toLowerCase(), {
          ...existing,
          notes: existing.notes || otaInfo.notes || '',
          publishedAt: existing.publishedAt || otaInfo.publishedAt || '',
          releasePageUrl: existing.releasePageUrl || otaInfo.releasePageUrl || `${RELEASE_TAG_BASE_URL}${latestNorm}`,
          isNewUpdate: existing.isNewUpdate || Boolean(otaInfo.hasUpdate),
        });
      } else if (!existing || otaInfo.hasUpdate || (existing.origin === 'local' && hasNotes)) {
        upsert(
          {
            tag: latestNorm,
            releaseName: otaInfo.releaseName || `XJBHouse ${latestNorm}`,
            notes: otaInfo.notes || existing?.notes || '',
            publishedAt: otaInfo.publishedAt || existing?.publishedAt || '',
            releasePageUrl: otaInfo.releasePageUrl || `${RELEASE_TAG_BASE_URL}${latestNorm}`,
          },
          'online',
          Boolean(otaInfo.hasUpdate),
        );
      }
    }
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.isNewUpdate !== b.isNewUpdate) return a.isNewUpdate ? -1 : 1;
    return compareReleaseTagsDesc(a.normalizedTag, b.normalizedTag);
  });
}

const BOILERPLATE_HEADING_RE = /^(?:新手快速使用|快速开始|安装说明|下载说明|校验说明)/i;
const REDUNDANT_TITLE_RE = /^XJBHouse\s+v?\d/i;

/**
 * Strips repeated installation boilerplate sections from GitHub Release bodies
 * and turns the remaining markdown into compact renderable blocks.
 */
export function parseChangelogBlocks(rawNotes: string): ChangelogBlock[] {
  const lines = rawNotes.replace(/\r\n/g, '\n').split('\n');
  const blocks: ChangelogBlock[] = [];
  let skipSection = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const headingMatch = /^#{1,4}\s+(.+)$/.exec(line);
    if (headingMatch) {
      const title = headingMatch[1].replace(/\*\*/g, '').trim();
      if (BOILERPLATE_HEADING_RE.test(title)) {
        skipSection = true;
        continue;
      }
      skipSection = false;
      if (REDUNDANT_TITLE_RE.test(title)) {
        continue;
      }
      blocks.push({ kind: 'heading', text: title });
      continue;
    }

    if (skipSection) continue;

    // Bare bold heading line like **本次更新内容：** or **已知问题：**
    const boldHeadingMatch = /^\*\*([^*]+?)[：:]?\*\*$/.exec(line);
    if (boldHeadingMatch) {
      const title = boldHeadingMatch[1].trim();
      if (BOILERPLATE_HEADING_RE.test(title)) {
        skipSection = true;
        continue;
      }
      blocks.push({ kind: 'heading', text: title });
      continue;
    }

    const bulletMatch = /^(?:[-*•]|\d+\.)\s+(.+)$/.exec(line);
    if (bulletMatch) {
      const text = bulletMatch[1].trim();
      if (text) {
        blocks.push({ kind: 'bullet', text });
      }
      continue;
    }

    // Skip stray empty bullet like "-"
    if (/^[-*•]$/.test(line)) continue;

    blocks.push({ kind: 'paragraph', text: line });
  }

  // If the only heading in the entire note is a generic top banner like "本次更新亮点",
  // drop it so the bullet points start immediately with maximum visible content.
  const headings = blocks.filter((b) => b.kind === 'heading');
  if (
    headings.length === 1 &&
    blocks[0]?.kind === 'heading' &&
    /^(?:本次更新亮点|本次更新内容|核心亮点|更新内容|更新亮点)$/i.test(blocks[0].text)
  ) {
    blocks.shift();
  }

  return blocks;
}

export function parseInlineRuns(text: string): InlineRun[] {
  const runs: InlineRun[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > cursor) {
      runs.push({ kind: 'text', text: text.slice(cursor, match.index) });
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      runs.push({ kind: 'bold', text: token.slice(2, -2) });
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      runs.push({ kind: 'code', text: token.slice(1, -1) });
    } else {
      runs.push({ kind: 'text', text: token });
    }
    cursor = match.index + token.length;
  }

  if (cursor < text.length) {
    runs.push({ kind: 'text', text: text.slice(cursor) });
  }
  return runs.map((run) =>
    run.kind === 'text' ? { ...run, text: run.text.replace(/^\*\*\s*/, '') } : run,
  );
}
