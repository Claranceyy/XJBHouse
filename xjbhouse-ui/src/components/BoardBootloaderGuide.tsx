import React, { useLayoutEffect, useRef } from 'react';
import {
  EASE_SHIFT,
  STAGGER_MS,
  getMotionDuration,
  prefersReducedMotion,
} from '../lib/motion';
import { HBadge } from './ui';

export interface BoardGuideInfo {
  id: number;
  display: string;
  soc: string;
  bootloader: string;
  dfuByPads?: boolean;
}

/* ---- 1. Holyiot 21017: Magnetic Reed Switch near LED Window ---- */
function HolyiotSvg({ heightClass = 'h-36' }: { heightClass?: string }) {
  return (
    <svg viewBox="0 0 280 154" className={`${heightClass} w-full select-none`} role="img" aria-label="Holyiot 21017 磁铁进 DFU 图示">
      {/* Tapered horizontal antenna extending left from bottom hinge */}
      <polygon
        points="20,104 94,99 94,121 20,116"
        className="fill-zinc-800 stroke-zinc-600 dark:fill-zinc-900 dark:stroke-zinc-600"
        strokeWidth="1.2"
      />
      <circle cx="20" cy="110" r="6" className="fill-zinc-800 dark:fill-zinc-900" />
      <line x1="25" y1="107" x2="88" y2="104" stroke="rgba(255,255,255,0.16)" strokeWidth="1.4" />

      {/* USB-A Metal Plug on top */}
      <rect
        x="102"
        y="12"
        width="28"
        height="26"
        rx="2.5"
        fill="#cfd4dc"
        stroke="#71717a"
        strokeWidth="1.2"
      />
      <line x1="106" y1="15" x2="106" y2="35" stroke="#f4f4f5" strokeWidth="1.5" />
      <rect x="108" y="19" width="5.5" height="6.5" rx="1" fill="#52525b" />
      <rect x="118.5" y="19" width="5.5" height="6.5" rx="1" fill="#52525b" />

      {/* Main black vertical body */}
      <rect
        x="96"
        y="36"
        width="40"
        height="82"
        rx="7"
        className="fill-zinc-800 stroke-zinc-500 dark:fill-zinc-900 dark:stroke-zinc-600"
        strokeWidth="1.4"
      />
      <line x1="102" y1="43" x2="102" y2="102" stroke="rgba(255,255,255,0.14)" strokeWidth="1.6" />

      {/* Bottom circular hinge */}
      <circle
        cx="116"
        cy="112"
        r="18"
        className="fill-zinc-800 stroke-zinc-500 dark:fill-zinc-900 dark:stroke-zinc-600"
        strokeWidth="1.4"
      />
      <circle cx="116" cy="112" r="7" className="fill-zinc-950/70" />

      {/* Glowing Ice-Blue LED Window near USB plug (reed switch location) */}
      <rect x="107" y="47" width="18" height="10" rx="3" fill="rgba(56,189,248,0.28)" />
      <rect x="109" y="50" width="14" height="4" rx="1.5" fill="#7dd3fc" />

      {/* Amber arrow pointing from Magnet to LED window */}
      <line x1="186" y1="52" x2="147" y2="52" stroke="#fbbf24" strokeWidth="2.2" strokeLinecap="round" />
      <polygon points="141,52 150,46.5 150,57.5" fill="#fbbf24" />

      {/* Bar Magnet N | S */}
      <path d="M192,40 h24 v24 h-24 a4,4 0 0 1 -4,-4 v-16 a4,4 0 0 1 4,-4 z" fill="#e11d48" />
      <path d="M216,40 h24 a4,4 0 0 1 4,4 v16 a4,4 0 0 1 -4,4 h-24 z" fill="#cbd5e1" />
      <text x="202" y="56" textAnchor="middle" fill="#ffffff" fontSize="11" fontWeight="700" fontFamily="monospace">
        N
      </text>
      <text x="230" y="56" textAnchor="middle" fill="#18181b" fontSize="11" fontWeight="700" fontFamily="monospace">
        S
      </text>

      <text x="216" y="80" textAnchor="middle" fill="#fbbf24" fontSize="10.5" fontWeight="700">
        磁铁靠近 LED 窗口
      </text>
      <text x="216" y="95" textAnchor="middle" className="fill-zinc-500 dark:fill-zinc-400" fontSize="9.5">
        触发内部磁簧开关进 DFU
      </text>
    </svg>
  );
}

/* ---- 2. Nordic PCA10059 Dongle: Press Square RESET Button ---- */
function NordicSvg({ heightClass = 'h-36' }: { heightClass?: string }) {
  return (
    <svg viewBox="0 0 280 154" className={`${heightClass} w-full select-none`} role="img" aria-label="Nordic PCA10059 按 RESET 进 DFU 图示">
      {/* Narrower USB PCB tongue on left */}
      <rect x="20" y="38" width="52" height="58" rx="4" fill="#1d68ae" stroke="#60a5fa" strokeWidth="1.2" />
      {/* 4 Gold USB contact fingers */}
      <rect x="25" y="45" width="38" height="6.5" rx="1.2" fill="#eab308" />
      <rect x="25" y="56.5" width="31" height="6.5" rx="1.2" fill="#eab308" />
      <rect x="25" y="68" width="31" height="6.5" rx="1.2" fill="#eab308" />
      <rect x="25" y="79.5" width="38" height="6.5" rx="1.2" fill="#eab308" />

      {/* Main Blue PCB */}
      <rect x="68" y="28" width="184" height="78" rx="6" fill="#1e69b0" stroke="#60a5fa" strokeWidth="1.5" />

      {/* Top & bottom gold castellations */}
      {Array.from({ length: 9 }, (_, i) => {
        const x = 80 + i * 18.5;
        return (
          <g key={i}>
            <rect x={x} y="28" width="8" height="6.5" rx="1" fill="#eab308" />
            <rect x={x} y="99.5" width="8" height="6.5" rx="1" fill="#eab308" />
          </g>
        );
      })}

      {/* Center nRF52840 SoC */}
      <rect x="116" y="46" width="44" height="42" rx="3" fill="#18181b" stroke="#52525b" strokeWidth="1.2" />
      <text x="138" y="70" textAnchor="middle" fill="#a1a1aa" fontSize="8.5" fontFamily="monospace" fontWeight="700">
        nRF52840
      </text>

      {/* Round white SW1 button (NOT reset) */}
      <rect x="176" y="64" width="18" height="18" rx="2.5" fill="#cbd5e1" />
      <circle cx="185" cy="73" r="6" fill="#f8fafc" stroke="#94a3b8" strokeWidth="1" />
      <text x="185" y="58" textAnchor="middle" fill="#bfdbfe" fontSize="8" fontFamily="monospace">
        SW1
      </text>

      {/* Square RESET button (target!) */}
      <rect x="208" y="61" width="18" height="22" rx="2.5" fill="#cbd5e1" />
      <rect x="212.5" y="66" width="9" height="12" rx="1.5" fill="#71717a" />
      <text x="217" y="51" textAnchor="middle" fill="#fef08a" fontSize="8.5" fontFamily="monospace" fontWeight="700">
        RESET
      </text>

      {/* Highlight ring + callout */}
      <circle cx="217" cy="72" r="18" fill="none" stroke="#fbbf24" strokeWidth="2.2" />
      <line x1="217" y1="90" x2="217" y2="122" stroke="#fbbf24" strokeWidth="1.8" />
      <text x="217" y="138" textAnchor="middle" fill="#fbbf24" fontSize="11" fontWeight="700">
        按下侧边方形 RESET 键
      </text>
    </svg>
  );
}

/* ---- 3. ProMicro nRF52840: Double-tap GND + RST & Optional 31.2mm Wire ---- */
function ProMicroSvg({ heightClass = 'h-36' }: { heightClass?: string }) {
  const leftPins = Array.from({ length: 12 }, (_, i) => 22 + i * 8.2);
  return (
    <svg viewBox="0 0 280 162" className={`${heightClass} w-full select-none`} role="img" aria-label="ProMicro nRF52840 短接 GND 与 RST 及天线焊点图示">
      {/* Main Charcoal PCB */}
      <rect x="74" y="14" width="68" height="114" rx="5" fill="#181a20" stroke="#71717a" strokeWidth="1.4" />

      {/* USB-C Port centered at top */}
      <rect x="94" y="6" width="28" height="18" rx="3.5" fill="#cbd5e1" stroke="#64748b" strokeWidth="1.1" />
      <rect x="99" y="10" width="18" height="5" rx="2" fill="#71717a" />
      <text x="108" y="21" textAnchor="middle" fill="#18181b" fontSize="7" fontFamily="monospace" fontWeight="700">
        USB-C
      </text>

      {/* Side castellated pins */}
      {leftPins.map((y, idx) => (
        <g key={idx}>
          <circle cx="80" cy={y} r="2.7" fill="#eab308" />
          <circle cx="80" cy={y} r="1.1" fill="#181a20" />
          <circle cx="136" cy={y} r="2.7" fill="#eab308" />
          <circle cx="136" cy={y} r="1.1" fill="#181a20" />
        </g>
      ))}
      {/* Bottom 3 pins */}
      {[94, 108, 122].map((x) => (
        <g key={x}>
          <circle cx={x} cy="112" r="2.7" fill="#eab308" />
          <circle cx={x} cy="112" r="1.1" fill="#181a20" />
        </g>
      ))}

      {/* Rotated 45deg nRF52840 chip */}
      <g transform="translate(108 66) rotate(45)">
        <rect x="-15" y="-15" width="30" height="30" rx="2" fill="#0f1116" stroke="#71717a" strokeWidth="1.1" />
      </g>
      <text x="108" y="68.5" textAnchor="middle" fill="#a1a1aa" fontSize="7.2" fontFamily="monospace" fontWeight="700">
        nRF52840
      </text>

      {/* GND (3rd) & RST (4th) highlighted on right edge */}
      <circle cx="136" cy={leftPins[2]} r="4.4" fill="none" stroke="#fbbf24" strokeWidth="1.9" />
      <circle cx="136" cy={leftPins[3]} r="4.4" fill="none" stroke="#fbbf24" strokeWidth="1.9" />
      <text x="129" y={leftPins[2] + 2.5} textAnchor="end" fill="#e4e4e7" fontSize="7.5" fontFamily="monospace">
        GND
      </text>
      <text x="129" y={leftPins[3] + 2.5} textAnchor="end" fill="#e4e4e7" fontSize="7.5" fontFamily="monospace">
        RST
      </text>

      {/* Arrow & Label for DFU double-tap */}
      <line x1="176" y1="42.5" x2="149" y2="42.5" stroke="#fbbf24" strokeWidth="2" />
      <polygon points="143,42.5 151,38 151,47" fill="#fbbf24" />
      <text x="181" y="39" fill="#fbbf24" fontSize="10" fontWeight="700">
        连续短接两次
      </text>
      <text x="181" y="52" fill="#fbbf24" fontSize="9.5">
        进入 UF2 刷机盘
      </text>

      {/* Ceramic chip antenna + optional 31.2mm wire */}
      <rect x="89" y="119" width="39" height="6" rx="1.2" fill="#e2968c" stroke="#b96e66" strokeWidth="0.9" />
      <circle cx="128" cy="122" r="3" fill="#fbbf24" />
      <polyline points="128,122 128,140 18,140" fill="none" stroke="#d97745" strokeWidth="2.4" strokeLinejoin="round" />

      {/* Solder callout */}
      <line x1="133" y1="122" x2="174" y2="122" stroke="#fbbf24" strokeWidth="1.4" />
      <text x="178" y="120" fill="#fbbf24" fontSize="9.5" fontWeight="700">
        选焊 31.2mm 天线
      </text>
      <text x="178" y="133" className="fill-zinc-500 dark:fill-zinc-400" fontSize="8.5">
        陶瓷天线右端焊盘
      </text>

      {/* 31.2 mm dimension bar */}
      <line x1="18" y1="148" x2="128" y2="148" stroke="#94a3b8" strokeWidth="1" />
      <line x1="18" y1="145" x2="18" y2="151" stroke="#94a3b8" strokeWidth="1" />
      <line x1="128" y1="145" x2="128" y2="151" stroke="#94a3b8" strokeWidth="1" />
      <text x="73" y="159" textAnchor="middle" className="fill-zinc-600 dark:fill-zinc-300" fontSize="9" fontFamily="monospace">
        31.2 mm
      </text>
    </svg>
  );
}

/* ---- 4. Kuroshin: Open Case & Briefly Short Pads 1 and 5 ---- */
function KuroshinSvg({ heightClass = 'h-36' }: { heightClass?: string }) {
  const padXs = [99, 108, 117, 126, 135];
  return (
    <svg viewBox="0 0 280 158" className={`${heightClass} w-full select-none`} role="img" aria-label="Kuroshin 短接 1 号与 5 号焊盘进 DFU 图示">
      {/* USB-A metal plug at bottom */}
      <rect x="86" y="128" width="38" height="22" rx="2.5" fill="#cbd5e1" stroke="#64748b" strokeWidth="1.2" />

      {/* Rounded-top PCB */}
      <path
        d="M72,32 a12,12 0 0 1 12,-12 h42 a12,12 0 0 1 12,12 v98 h-66 z"
        fill="#323846"
        stroke="#788091"
        strokeWidth="1.5"
      />

      {/* nRF52840 chip */}
      <rect x="87" y="64" width="36" height="36" rx="2.5" fill="#16181e" stroke="#64748b" strokeWidth="1.1" />
      <text x="105" y="84.5" textAnchor="middle" fill="#a1a1aa" fontSize="7.2" fontFamily="monospace" fontWeight="700">
        nRF52840
      </text>

      {/* 4 holes below chip */}
      {[81, 91, 101, 111].map((x) => (
        <g key={x}>
          <circle cx={x} cy="112" r="3.4" fill="#cbd5e1" />
          <circle cx={x} cy="112" r="1.5" fill="#323846" />
        </g>
      ))}

      {/* Jumper arc bridging Pad 1 and Pad 5 */}
      <path
        d={`M${padXs[0]},44 C${padXs[0]},14 ${padXs[4]},14 ${padXs[4]},44`}
        fill="none"
        stroke="#fbbf24"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <text x="117" y="13" textAnchor="middle" fill="#fbbf24" fontSize="10" fontWeight="700">
        短接 1 与 5
      </text>

      {/* Row of 5 pads at top-right */}
      {padXs.map((x, idx) => {
        const hot = idx === 0 || idx === 4;
        return (
          <g key={idx}>
            <circle cx={x} cy="47" r="3.2" fill={hot ? '#fbbf24' : '#94a3b8'} />
            <circle cx={x} cy="47" r="1.2" fill="#323846" />
            <text
              x={x}
              y="58.5"
              textAnchor="middle"
              fill={hot ? '#fbbf24' : '#94a3b8'}
              fontSize="8.5"
              fontFamily="monospace"
              fontWeight={hot ? '700' : '400'}
            >
              {idx + 1}
            </text>
          </g>
        );
      })}

      {/* Callout notes on right */}
      <text x="154" y="52" fill="#fbbf24" fontSize="10.5" fontWeight="700">
        拆开外壳 · 短接焊盘 1 &amp; 5
      </text>
      <text x="154" y="69" className="fill-zinc-600 dark:fill-zinc-300" fontSize="9.5">
        芯片面朝上，USB 插头朝下
      </text>
      <text x="154" y="85" className="fill-zinc-600 dark:fill-zinc-300" fontSize="9.5">
        镊子轻触芯片上方 1、5 号孔
      </text>
      <text x="154" y="106" fill="#f59e0b" fontSize="9">
        仅二次元图案 PCB 版本经实测
      </text>
    </svg>
  );
}

/* ---- 5. Generic nRF52840 / nRF52833 Dongle ---- */
function GenericBoardSvg({
  isUf2,
  soc,
  heightClass = 'h-36',
}: {
  isUf2: boolean;
  soc: string;
  heightClass?: string;
}) {
  return (
    <svg viewBox="0 0 280 144" className={`${heightClass} w-full select-none`} role="img" aria-label="通用 nRF52840/833 进入刷机模式图示">
      {/* USB connector */}
      <rect x="26" y="44" width="38" height="44" rx="3" fill="#cbd5e1" stroke="#64748b" strokeWidth="1.2" />
      <rect x="33" y="52" width="8" height="8" rx="1" fill="#52525b" />
      <rect x="33" y="72" width="8" height="8" rx="1" fill="#52525b" />

      {/* Generic PCB */}
      <rect x="62" y="30" width="144" height="72" rx="7" fill="#1f2937" stroke="#64748b" strokeWidth="1.5" />
      <rect x="86" y="46" width="44" height="40" rx="3" fill="#111827" stroke="#52525b" strokeWidth="1.1" />
      <text x="108" y="69" textAnchor="middle" fill="#a1a1aa" fontSize="8.5" fontFamily="monospace" fontWeight="700">
        {soc.toUpperCase()}
      </text>

      {/* RESET / BOOT Button */}
      <rect x="156" y="54" width="24" height="24" rx="4" fill="#cbd5e1" />
      <circle cx="168" cy="66" r="6.5" fill="#71717a" />
      <circle cx="168" cy="66" r="17" fill="none" stroke="#fbbf24" strokeWidth="2.2" />
      <line x1="185" y1="66" x2="212" y2="66" stroke="#fbbf24" strokeWidth="1.8" />
      <text x="216" y="62" fill="#fbbf24" fontSize="10.5" fontWeight="700">
        {isUf2 ? '双击 RESET' : '单击 RESET'}
      </text>
      <text x="216" y="77" className="fill-zinc-500 dark:fill-zinc-400" fontSize="9.2">
        {isUf2 ? '弹出 UF2 磁盘' : '进入 DFU 串口'}
      </text>
    </svg>
  );
}

export function BoardBootloaderGuide({
  board,
  transitionDir = 1,
  compact = false,
}: {
  board: BoardGuideInfo | null;
  transitionDir?: number;
  compact?: boolean;
}) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const prevBoardIdRef = useRef<number | null>(board?.id ?? null);
  const animsRef = useRef<Animation[]>([]);

  useLayoutEffect(() => {
    const nextId = board?.id ?? null;
    if (nextId === null) {
      prevBoardIdRef.current = null;
      return;
    }
    if (prevBoardIdRef.current === null || prevBoardIdRef.current === nextId) {
      prevBoardIdRef.current = nextId;
      return;
    }
    prevBoardIdRef.current = nextId;

    animsRef.current.forEach((a) => a.cancel());
    animsRef.current = [];

    const contentEl = contentRef.current;
    if (!contentEl) return;

    const reduced = prefersReducedMotion();
    const duration = getMotionDuration(240, 175);
    const dir = transitionDir < 0 ? -1 : 1;

    const mainAnim = contentEl.animate(
      reduced
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: `translate3d(${dir * 20}px, 0, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
          ],
      {
        duration,
        easing: reduced ? 'ease-out' : EASE_SHIFT,
      },
    );
    animsRef.current.push(mainAnim);

    if (!reduced) {
      const stepItems = contentEl.querySelectorAll<HTMLLIElement>('li[data-guide-step]');
      const stepDuration = Math.max(140, duration - 40);
      stepItems.forEach((li, idx) => {
        const stepAnim = li.animate(
          [
            { opacity: 0, transform: `translate3d(${dir * 10}px, 0, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
          ],
          {
            duration: stepDuration,
            delay: (idx + 1) * STAGGER_MS,
            easing: EASE_SHIFT,
            fill: 'backwards',
          },
        );
        animsRef.current.push(stepAnim);
      });
    }

    return () => {
      animsRef.current.forEach((a) => a.cancel());
      animsRef.current = [];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [board?.id]);

  if (!board) return null;

  const isUf2 = board.bootloader === 'uf2';

  let badgeText = isUf2 ? 'Adafruit UF2 刷机盘' : 'Nordic Open DFU 串口';
  let highlightTag: string | null = null;
  let steps: string[] = [];
  let tip: string | null = null;

  if (board.id === 1) {
    highlightTag = '推荐型号';
    steps = [
      '将 Holyiot 21017 插入电脑 USB 接口（建议关闭 SteamVR）。',
      '若未自动识别 DFU 串口，取任意磁铁靠近 USB 插头下方的透明 LED 窗口触发内部磁簧开关。',
      '指示灯进入呼吸/常亮状态后，点击右上角「扫描硬件」，对出现的串口点击刷入。',
    ];
    tip = '无需拆壳或短接，任意冰箱贴、耳机仓或手柄磁铁靠近透明窗口即可触发。';
  } else if (board.id === 2) {
    steps = [
      '将 Nordic PCA10059 开发棒直接插入电脑 USB 接口。',
      '若未自动识别，轻按板尾白色圆钮 (SW1) 旁边的方形 RESET 键。',
      '红色 LED 开始呼吸闪烁即进入 Nordic DFU 模式，点击「扫描硬件」并执行串口刷入。',
    ];
    tip = '注意区分：方形侧按/尾按键才是 RESET，旁边的白色圆钮是用户键 SW1。';
  } else if (board.id === 0) {
    highlightTag = '需短接进 UF2';
    steps = [
      '使用带数据传输功能的 Type-C 线将 ProMicro nRF52840 连接电脑。',
      '用镊子或导线将板子右侧第 3、4 脚（GND 与 RST）连续快速短接两次。',
      '系统弹出 UF2 可移动磁盘后，点击「扫描硬件」并点击「写入 UF2」。',
    ];
    tip = '强烈建议在底部陶瓷天线右端焊盘焊接一根 31.2 mm 铜线，可大幅提升抗干扰与追踪距离。';
  } else if (board.id === 3 || board.dfuByPads) {
    highlightTag = '需拆壳短接';
    steps = [
      '小心拆开 Kuroshin 外壳，芯片面朝上、USB 插头朝下插入电脑。',
      '找到芯片右上方横向排列的 5 个金属焊盘（从左到右编号 1 ~ 5）。',
      '用镊子或导线短暂短接第 1 号与第 5 号焊盘进入 DFU 串口模式，再点击「扫描硬件」刷入。',
    ];
    tip = '注意：仅带二次元图案 PCB 的 Kuroshin 接收器经过验证，刷机时切勿误触其他元件。';
  } else if (isUf2) {
    steps = [
      `将 ${board.display} 通过 USB 连接电脑。`,
      '若未弹出 UF2 刷机盘，快速连续按两次 RESET 按钮（或连续短接 RST 与 GND 两次）。',
      '等待系统出现可移动磁盘后，点击「扫描硬件」并执行「写入 UF2」。',
    ];
    tip = '刷写完成后接收器会自动重启并重新枚举为 Doorman Dongle。';
  } else {
    badgeText = 'Nordic Open DFU 串口';
    steps = [
      `将 ${board.display} 插入电脑 USB 接口。`,
      '若未自动识别出 DFU 串口，单击板上的 RESET 按钮进入 Nordic DFU 模式。',
      '点击「扫描硬件」，对检测到的串口点击「串口 DFU 刷入」。',
    ];
    tip = '如刷新失败，请确认 SteamVR 已关闭并重新插拔接收器。';
  }

  const svgHeightClass = compact ? 'h-32' : 'h-36';

  return (
    <div
      className={`overflow-hidden bg-zinc-900/[0.04] ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-black/25 dark:ring-white/10 ${
        compact ? 'rounded-xl p-3' : 'rounded-2xl p-3.5'
      }`}
    >
      <div ref={contentRef}>
        <div
          className={`flex flex-wrap items-center justify-between gap-2 ${
            compact ? 'mb-2 min-h-[24px]' : 'mb-2.5 min-h-[26px]'
          }`}
        >
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold text-zinc-900 dark:text-white">
              {compact ? board.display : `${board.display} · 进入刷机模式指南`}
            </span>
            <HBadge tone={isUf2 ? 'sky' : 'indigo'}>{badgeText}</HBadge>
            {!compact && highlightTag && <HBadge tone="amber">{highlightTag}</HBadge>}
          </div>
          {!compact && (
            <span className="font-mono text-[11px] uppercase text-zinc-500 dark:text-zinc-400">
              {board.soc}
            </span>
          )}
        </div>

        <div
          className={`grid grid-cols-12 items-center ${
            compact ? 'min-h-[144px] gap-3' : 'min-h-[184px] gap-3.5'
          }`}
        >
          {/* Vector Hardware Schematic */}
          <div
            className={`col-span-5 flex items-center justify-center rounded-xl bg-zinc-950/[0.05] p-2 ring-1 ring-inset ring-zinc-900/[0.06] dark:bg-black/45 dark:ring-white/[0.07] ${
              compact ? 'h-36' : 'h-40'
            }`}
          >
            {board.id === 1 ? (
              <HolyiotSvg heightClass={svgHeightClass} />
            ) : board.id === 2 ? (
              <NordicSvg heightClass={svgHeightClass} />
            ) : board.id === 0 ? (
              <ProMicroSvg heightClass={svgHeightClass} />
            ) : board.id === 3 || board.dfuByPads ? (
              <KuroshinSvg heightClass={svgHeightClass} />
            ) : (
              <GenericBoardSvg isUf2={isUf2} soc={board.soc} heightClass={svgHeightClass} />
            )}
          </div>

          {/* Step-by-Step Instructions */}
          <div className="col-span-7 space-y-2">
            <ol className="space-y-1.5 text-xs leading-relaxed text-zinc-700 dark:text-zinc-300">
              {steps.map((text, idx) => (
                <li key={idx} data-guide-step={idx} className="flex items-start gap-2">
                  <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-md bg-zinc-900/[0.08] font-mono text-[10px] font-semibold text-zinc-800 ring-1 ring-inset ring-zinc-900/12 dark:bg-white/[0.08] dark:text-zinc-200 dark:ring-white/12">
                    {idx + 1}
                  </span>
                  <span>{text}</span>
                </li>
              ))}
            </ol>

            {!compact && tip && (
              <div className="rounded-xl bg-zinc-900/[0.04] px-2.5 py-1.5 text-[11px] leading-snug text-zinc-600 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.035] dark:text-zinc-300 dark:ring-white/8">
                {tip}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---- Bonus: HTC Vive 1.0 Base Station CRP DISABLD Entry Guide ---- */
export function BaseStationCrpGuide() {
  return (
    <div className="rounded-2xl bg-zinc-900/[0.04] p-3.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-black/25 dark:ring-white/10">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="text-xs font-bold text-zinc-900 dark:text-white">
          HTC Vive 1.0 基站 · 进入 CRP DISABLD 刷机盘步骤
        </span>
        <HBadge tone="rose">仅限 1.0 平前面板 · 严禁 2.0 曲面基站</HBadge>
      </div>

      <div className="grid grid-cols-12 items-center gap-3.5">
        <div className="col-span-4 flex items-center justify-center rounded-xl bg-zinc-950/[0.05] p-2 ring-1 ring-inset ring-zinc-900/[0.06] dark:bg-black/45 dark:ring-white/[0.07]">
          <svg viewBox="0 0 220 124" className="h-28 w-full select-none" role="img" aria-label="1.0 基站背面进入 CRP 模式图示">
            {/* Base station back housing */}
            <rect x="16" y="10" width="188" height="104" rx="14" fill="#18181b" stroke="#52525b" strokeWidth="1.5" />
            <text x="110" y="29" textAnchor="middle" fill="#a1a1aa" fontSize="9" fontFamily="monospace">
              BACK PANEL (1.0)
            </text>
            {/* Mode button (hold) */}
            <circle cx="52" cy="64" r="9" fill="#3f3f46" stroke="#fbbf24" strokeWidth="2.2" />
            <circle cx="52" cy="64" r="14" fill="none" stroke="rgba(251,191,36,0.45)" strokeWidth="1.2" strokeDasharray="3 2" />
            <text x="52" y="96" textAnchor="middle" fill="#fbbf24" fontSize="9" fontWeight="700">
              按住模式键
            </text>
            {/* Micro-USB port */}
            <rect x="100" y="59" width="20" height="10" rx="2" fill="#94a3b8" />
            <text x="110" y="96" textAnchor="middle" fill="#7dd3fc" fontSize="8.5" fontFamily="monospace">
              Micro-USB
            </text>
            {/* DC Power jack */}
            <circle cx="168" cy="64" r="8" fill="#27272a" stroke="#94a3b8" strokeWidth="1.6" />
            <circle cx="168" cy="64" r="2.4" fill="#e4e4e7" />
            <text x="168" y="96" textAnchor="middle" fill="#d4d4d8" fontSize="8.5">
              12V 电源
            </text>
          </svg>
        </div>

        <ol className="col-span-8 space-y-1.5 text-xs leading-relaxed text-zinc-700 dark:text-zinc-200">
          {[
            '先拔掉 1.0 基站的 12V 电源线。',
            '用手指按住基站背面的「频道/模式」按键不要松开。',
            '先插入连接电脑的 Micro-USB 数据线，再插回电源线，随后松开按键；电脑出现 CRP DISABLD 磁盘后点击「扫描硬件」刷写。',
          ].map((text, idx) => (
            <li key={idx} className="flex items-start gap-2">
              <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-md bg-zinc-900/[0.08] font-mono text-[10px] font-semibold text-zinc-800 ring-1 ring-inset ring-zinc-900/12 dark:bg-white/[0.08] dark:text-zinc-200 dark:ring-white/12">
                {idx + 1}
              </span>
              <span>{text}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
