import { tr, msg } from '../i18n';
import React, { useLayoutEffect, useRef, useState } from 'react';
import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import { MagnifyingGlassPlusIcon, XMarkIcon } from '@heroicons/react/20/solid';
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
    <svg viewBox="0 0 280 154" className={`${heightClass} w-full select-none`} role="img" aria-label={tr('Holyiot 21017 磁铁进 DFU 图示')}>
      {/* Tapered horizontal antenna extending left from bottom hinge */}
      <polygon
        points="20,104 94,99 94,121 20,116"
        fill="#27272a"
        stroke="#71717a"
        strokeWidth="1.2"
      />
      <circle cx="20" cy="110" r="6" fill="#27272a" />
      <line x1="25" y1="107" x2="88" y2="104" stroke="rgba(255,255,255,0.2)" strokeWidth="1.4" />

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
        fill="#27272a"
        stroke="#71717a"
        strokeWidth="1.4"
      />
      <line x1="102" y1="43" x2="102" y2="102" stroke="rgba(255,255,255,0.18)" strokeWidth="1.6" />

      {/* Bottom circular hinge */}
      <circle
        cx="116"
        cy="112"
        r="18"
        fill="#27272a"
        stroke="#71717a"
        strokeWidth="1.4"
      />
      <circle cx="116" cy="112" r="7" fill="#09090b" />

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
        {tr('磁铁靠近 LED 窗口')}
      </text>
      <text x="216" y="95" textAnchor="middle" fill="#cbd5e1" fontSize="9.5">
        {tr('触发内部磁簧开关进 DFU')}
      </text>
    </svg>
  );
}

/* ---- 2. Nordic PCA10059 Dongle: Press Square RESET Button ---- */
function NordicSvg({ heightClass = 'h-36' }: { heightClass?: string }) {
  return (
    <svg viewBox="0 0 280 154" className={`${heightClass} w-full select-none`} role="img" aria-label={tr('Nordic PCA10059 按 RESET 进 DFU 图示')}>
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
        {tr('按下侧边方形 RESET 键')}
      </text>
    </svg>
  );
}

/* ---- 3. ProMicro nRF52840: Double-tap GND + RST & Optional 31.2mm Wire ---- */
function ProMicroSvg({ heightClass = 'h-36' }: { heightClass?: string }) {
  const leftPins = Array.from({ length: 12 }, (_, i) => 22 + i * 8.2);
  return (
    <svg viewBox="0 0 280 162" className={`${heightClass} w-full select-none`} role="img" aria-label={tr('ProMicro nRF52840 短接 GND 与 RST 及天线焊点图示')}>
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
        {tr('连续短接两次')}
      </text>
      <text x="181" y="52" fill="#fbbf24" fontSize="9.5">
        {tr('进入 UF2 刷机盘')}
      </text>

      {/* Ceramic chip antenna + optional 31.2mm wire */}
      <rect x="89" y="119" width="39" height="6" rx="1.2" fill="#e2968c" stroke="#b96e66" strokeWidth="0.9" />
      <circle cx="128" cy="122" r="3" fill="#fbbf24" />
      <polyline points="128,122 128,140 18,140" fill="none" stroke="#d97745" strokeWidth="2.4" strokeLinejoin="round" />

      {/* Solder callout */}
      <line x1="133" y1="122" x2="174" y2="122" stroke="#fbbf24" strokeWidth="1.4" />
      <text x="178" y="120" fill="#fbbf24" fontSize="9.5" fontWeight="700">
        {tr('选焊 31.2mm 天线')}
      </text>
      <text x="178" y="133" fill="#cbd5e1" fontSize="8.5">
        {tr('陶瓷天线右端焊盘')}
      </text>

      {/* 31.2 mm dimension bar */}
      <line x1="18" y1="148" x2="128" y2="148" stroke="#94a3b8" strokeWidth="1" />
      <line x1="18" y1="145" x2="18" y2="151" stroke="#94a3b8" strokeWidth="1" />
      <line x1="128" y1="145" x2="128" y2="151" stroke="#94a3b8" strokeWidth="1" />
      <text x="73" y="159" textAnchor="middle" fill="#e2e8f0" fontSize="9" fontFamily="monospace">
        31.2 mm
      </text>
    </svg>
  );
}

/* ---- 4. Kuroshin: Open Case & Briefly Short Pads 1 and 5 ---- */
function KuroshinSvg({ heightClass = 'h-36' }: { heightClass?: string }) {
  const padXs = [99, 108, 117, 126, 135];
  return (
    <svg viewBox="0 0 280 158" className={`${heightClass} w-full select-none`} role="img" aria-label={tr('Kuroshin 短接 1 号与 5 号焊盘进 DFU 图示')}>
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
        {tr('短接 1 与 5')}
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
        {tr('拆开外壳 · 短接焊盘 1 &amp; 5')}
      </text>
      <text x="154" y="69" fill="#e2e8f0" fontSize="9.5">
        {tr('芯片面朝上，USB 插头朝下')}
      </text>
      <text x="154" y="85" fill="#e2e8f0" fontSize="9.5">
        {tr('镊子轻触芯片上方 1、5 号孔')}
      </text>
      <text x="154" y="106" fill="#fbbf24" fontSize="9">
        {tr('仅二次元图案 PCB 版本经实测')}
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
    <svg viewBox="0 0 280 144" className={`${heightClass} w-full select-none`} role="img" aria-label={tr('通用 nRF52840/833 进入刷机模式图示')}>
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
        {tr(isUf2 ? '双击 RESET' : '单击 RESET')}
      </text>
      <text x="216" y="77" fill="#cbd5e1" fontSize="9.2">
        {tr(isUf2 ? '弹出 UF2 磁盘' : '进入 DFU 串口')}
      </text>
    </svg>
  );
}

/* ---- 6. HTC Vive 1.0 Base Station Back Panel ---- */
function BaseStationSvg({ heightClass = 'h-28' }: { heightClass?: string }) {
  return (
    <svg viewBox="0 0 220 124" className={`${heightClass} w-full select-none`} role="img" aria-label={tr('1.0 基站背面进入 CRP 模式图示')}>
      {/* Base station back housing */}
      <rect x="16" y="10" width="188" height="104" rx="14" fill="#23252b" stroke="#71717a" strokeWidth="1.5" />
      <text x="110" y="29" textAnchor="middle" fill="#cbd5e1" fontSize="9" fontFamily="monospace">
        BACK PANEL (1.0)
      </text>
      {/* Mode button (hold) */}
      <circle cx="52" cy="64" r="9" fill="#3f3f46" stroke="#fbbf24" strokeWidth="2.2" />
      <circle cx="52" cy="64" r="14" fill="none" stroke="rgba(251,191,36,0.5)" strokeWidth="1.2" strokeDasharray="3 2" />
      <text x="52" y="96" textAnchor="middle" fill="#fbbf24" fontSize="9" fontWeight="700">
        {tr('按住模式键')}
      </text>
      {/* Micro-USB port */}
      <rect x="100" y="59" width="20" height="10" rx="2" fill="#94a3b8" />
      <text x="110" y="96" textAnchor="middle" fill="#7dd3fc" fontSize="8.5" fontFamily="monospace">
        Micro-USB
      </text>
      {/* DC Power jack */}
      <circle cx="168" cy="64" r="8" fill="#18181b" stroke="#94a3b8" strokeWidth="1.6" />
      <circle cx="168" cy="64" r="2.4" fill="#e4e4e7" />
      <text x="168" y="96" textAnchor="middle" fill="#e4e4e7" fontSize="8.5">
        {tr('12V 电源')}
      </text>
    </svg>
  );
}

/* ---- Dark-Canvas Zoom Lightbox Dialog ---- */
function SchematicZoomDialog({
  open,
  onClose,
  title,
  badgeText,
  steps,
  tip,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  badgeText: string;
  steps: string[];
  tip?: string | null;
  children: React.ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      className={`fixed inset-0 z-[80] ${open ? '' : 'pointer-events-none'}`}
    >
      <DialogBackdrop
        className={`fixed inset-0 bg-black/75 backdrop-blur-sm ${
          open ? '' : 'pointer-events-none'
        }`}
      />
      <div
        className={`fixed inset-0 z-[80] flex items-center justify-center p-4 sm:p-6 ${
          open ? '' : 'pointer-events-none'
        }`}
      >
        <DialogPanel className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-[#0e1015] text-zinc-100 ring-1 ring-white/15 shadow-[0_28px_80px_rgba(0,0,0,0.9)]">
          {/* Header */}
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/10 px-5 py-3.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2.5">
              <DialogTitle className="text-sm font-bold tracking-tight text-white">
                {tr(title)}
              </DialogTitle>
              <span className="rounded-md bg-amber-400/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-amber-300 ring-1 ring-inset ring-amber-400/30">
                {tr(badgeText)}
              </span>
            </div>
            <button
              type="button"
              aria-label={tr('关闭大图预览')}
              onClick={onClose}
              className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-white/10 hover:text-white"
            >
              <XMarkIcon className="size-4" />
            </button>
          </div>

          {/* Forced Pure-Dark High-Contrast Vector Stage */}
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
            <div className="flex items-center justify-center rounded-xl bg-[#14171f] px-4 py-6 ring-1 ring-inset ring-white/10">
              {tr(children)}
            </div>

            <div className="space-y-2.5 rounded-xl bg-white/[0.04] p-4 ring-1 ring-inset ring-white/[0.08]">
              <ol className="space-y-1.5 text-xs leading-relaxed text-zinc-200">
                {steps.map((text, idx) => (
                  <li key={idx} className="flex items-start gap-2.5">
                    <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-md bg-amber-400/20 font-mono text-[10px] font-bold text-amber-300 ring-1 ring-inset ring-amber-400/35">
                      {idx + 1}
                    </span>
                    <span>{tr(text)}</span>
                  </li>
                ))}
              </ol>
              {tip && (
                <div className="border-t border-white/10 pt-2 text-[11.5px] text-amber-300/95">
                  {tr(tip)}
                </div>
              )}
            </div>
          </div>

          {/* Footer */}
          <div className="flex shrink-0 items-center justify-end border-t border-white/10 px-5 py-2.5">
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-lg bg-white/10 px-3 py-1 text-xs font-medium text-white transition-colors hover:bg-white/15"
            >
              {tr('关闭预览')}
            </button>
          </div>
        </DialogPanel>
      </div>
    </Dialog>
  );
}

export function BoardBootloaderGuide({
  board,
  transitionDir = 1,
  compact = false,
  frameless = false,
}: {
  board: BoardGuideInfo | null;
  transitionDir?: number;
  compact?: boolean;
  frameless?: boolean;
}) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const prevBoardIdRef = useRef<number | null>(board?.id ?? null);
  const animsRef = useRef<Animation[]>([]);
  const [zoomOpen, setZoomOpen] = useState(false);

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

  let badgeText = isUf2 ? 'UF2 磁盘' : 'DFU 串口';
  let highlightTag: string | null = null;
  let steps: string[] = [];
  let tip: string | null = null;

  if (board.id === 1) {
    highlightTag = '推荐型号';
    steps = [
      '插入电脑 USB 接口',
      '磁铁靠近透明 LED 窗触发磁簧开关',
      '指示灯缓慢明灭时，核对电脑识别到的 DFU 串口',
    ];
    tip = '无需拆壳。若未出现 DFU 串口，请先核对接收器型号。';
  } else if (board.id === 2) {
    steps = [
      '插入电脑 USB 接口',
      '按下侧边方形 RESET 键（勿按白色圆钮 SW1）',
      '红灯闪烁后，核对电脑识别到的 DFU 串口',
    ];
    tip = '注意区分：方形侧按键为 RESET，白色圆钮为用户键 SW1。';
  } else if (board.id === 0) {
    highlightTag = '短接进 UF2';
    steps = [
      '用带数据功能的 Type-C 线连接电脑',
      '镊子连续短接两次右侧 GND 与 RST 脚',
      '电脑出现 UF2 磁盘后，核对接收器型号和盘符',
    ];
    tip = '电脑出现 UF2 磁盘代表已进入刷机模式。请核对型号后再刷写。';
  } else if (board.id === 3 || board.dfuByPads) {
    highlightTag = '拆壳短接';
    steps = [
      '拆开外壳，芯片面朝上插入电脑 USB',
      '短暂短接芯片右上方第 1 与第 5 号焊盘',
      '进入 DFU 刷机模式后，核对电脑识别到的串口',
    ];
    tip = '仅二次元图案 PCB 版本经验证，短接时切勿误触其他元件。';
  } else if (isUf2) {
    steps = [
      `将 ${board.display} 连接电脑 USB`,
      '连续双击 RESET 键（或短接两次 RST 与 GND）',
      '电脑出现 UF2 磁盘后，核对接收器型号和盘符',
    ];
    tip = '刷入完成后接收器会自动重启为 Doorman 接收器。';
  } else {
    badgeText = 'DFU 串口';
    steps = [
      `将 ${board.display} 插入电脑 USB`,
      '单击板上 RESET 键进入 DFU 模式',
      '核对电脑识别到的 DFU 串口和接收器型号',
    ];
    tip = '若未识别串口，请先确认已退出 SteamVR，并检查 USB 连接。刷写时请勿拔线。';
  }

  const svgHeightClass = compact ? 'h-32' : 'h-36';
  const renderBoardSvg = (hCls: string) =>
    board.id === 1 ? (
      <HolyiotSvg heightClass={hCls} />
    ) : board.id === 2 ? (
      <NordicSvg heightClass={hCls} />
    ) : board.id === 0 ? (
      <ProMicroSvg heightClass={hCls} />
    ) : board.id === 3 || board.dfuByPads ? (
      <KuroshinSvg heightClass={hCls} />
    ) : (
      <GenericBoardSvg isUf2={isUf2} soc={board.soc} heightClass={hCls} />
    );

  return (
    <div
      className={
        frameless
          ? 'overflow-hidden'
          : `overflow-hidden bg-zinc-900/[0.04] ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-black/25 dark:ring-white/10 ${
              compact ? 'rounded-xl p-3' : 'rounded-2xl p-3.5'
            }`
      }
    >
      <div ref={contentRef}>
        <div
          className={`flex flex-wrap items-center justify-between gap-2 ${
            compact ? 'mb-2.5 min-h-[22px]' : 'mb-2.5 min-h-[26px]'
          }`}
        >
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-zinc-900 dark:text-white">
              {tr(compact ? board.display : `${board.display} · 刷机引导`)}
            </span>
            <HBadge tone="zinc">{tr(badgeText)}</HBadge>
            {!compact && highlightTag && <HBadge tone="amber">{tr(highlightTag)}</HBadge>}
          </div>
          <span className="font-mono text-[11px] uppercase text-zinc-400 dark:text-zinc-500">
            {board.soc}
          </span>
        </div>

        <div
          className={`grid grid-cols-12 items-center ${
            compact ? 'min-h-[136px] gap-3.5' : 'min-h-[176px] gap-3.5'
          }`}
        >
          {/* Forced Dark-Canvas Vector Hardware Schematic (Click to Zoom) */}
          <button
            type="button"
            onClick={() => setZoomOpen(true)}
            title={tr('点击放大查看高清刷机接线图')}
            className={`group relative col-span-5 flex cursor-zoom-in items-center justify-center rounded-xl bg-[#13161d] p-2 ring-1 ring-inset ring-zinc-950/20 transition-all hover:bg-[#0e1015] hover:ring-amber-400/55 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 dark:bg-[#111319] dark:ring-white/12 ${
              compact ? 'h-34' : 'h-40'
            }`}
          >
            {renderBoardSvg(svgHeightClass)}
            <span className="pointer-events-none absolute top-2 right-2 inline-flex items-center gap-1 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] font-medium text-zinc-200 ring-1 ring-white/15 transition-colors group-hover:bg-amber-400/20 group-hover:text-amber-200 group-hover:ring-amber-400/45">
              <MagnifyingGlassPlusIcon className="size-3" />
              {tr('放大')}
            </span>
          </button>

          {/* Step-by-Step Instructions */}
          <div className="col-span-7 space-y-2">
            <ol className="space-y-2 text-xs leading-snug text-zinc-700 dark:text-zinc-300">
              {steps.map((text, idx) => (
                <li key={idx} data-guide-step={idx} className="flex items-start gap-2.5">
                  <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded bg-zinc-900/[0.06] font-mono text-[10px] font-semibold text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-200">
                    {idx + 1}
                  </span>
                  <span>{tr(text)}</span>
                </li>
              ))}
            </ol>

            {!compact && tip && (
              <div className="rounded-xl bg-zinc-900/[0.04] px-2.5 py-1.5 text-[11px] leading-snug text-zinc-600 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.035] dark:text-zinc-300 dark:ring-white/8">
                {tr(tip)}
              </div>
            )}
          </div>
        </div>
      </div>

      <SchematicZoomDialog
        open={zoomOpen}
        onClose={() => setZoomOpen(false)}
        title={msg('{0} · 刷机模式接线图', board.display)}
        badgeText={badgeText}
        steps={steps}
        tip={tip}
      >
        {renderBoardSvg('h-[260px] sm:h-[320px]')}
      </SchematicZoomDialog>
    </div>
  );
}

/* ---- Bonus: HTC Vive 1.0 Base Station CRP DISABLD Entry Guide ---- */
export function BaseStationCrpGuide({ frameless = false }: { frameless?: boolean } = {}) {
  const [zoomOpen, setZoomOpen] = useState(false);
  const steps = [
    '拔掉 1.0 基站的 12V 电源线，准备一根 Micro-USB 数据线。',
    '按住背面模式键（Channel），先用 USB 连接电脑，再插回 12V 电源。',
    '松开按键，电脑出现 CRP DISABLD 磁盘后核对基站型号。仅在刷写完成后拔下 USB 并重插 12V 电源。',
  ];
  const tip =
    '严禁刷写曲面 2.0 基站。刷入四基站固件后，用背面模式键给每台 1.0 基站设置不同的字母信道。';

  return (
    <div
      className={
        frameless
          ? ''
          : 'rounded-2xl bg-zinc-900/[0.04] p-3.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-black/25 dark:ring-white/10'
      }
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-zinc-900 dark:text-white">
          {tr('HTC Vive 1.0 基站 · 进入 CRP DISABLD 刷机盘')}
        </span>
        <HBadge tone="rose">{tr('仅限平面 1.0 基站')}</HBadge>
      </div>

      <div className="grid grid-cols-12 items-center gap-3.5">
        <button
          type="button"
          onClick={() => setZoomOpen(true)}
          title={tr('点击放大查看 1.0 基站背面按键与接口图')}
          className="group relative col-span-5 flex h-32 cursor-zoom-in items-center justify-center rounded-xl bg-[#13161d] p-2 ring-1 ring-inset ring-zinc-950/20 transition-all hover:bg-[#0e1015] hover:ring-amber-400/55 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 dark:bg-[#111319] dark:ring-white/12"
        >
          <BaseStationSvg heightClass="h-28" />
          <span className="pointer-events-none absolute top-2 right-2 inline-flex items-center gap-1 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] font-medium text-zinc-200 ring-1 ring-white/15 transition-colors group-hover:bg-amber-400/20 group-hover:text-amber-200 group-hover:ring-amber-400/45">
            <MagnifyingGlassPlusIcon className="size-3" />
            {tr('放大')}
          </span>
        </button>

        <div className="col-span-7 space-y-2">
          <ol className="space-y-2 text-xs leading-snug text-zinc-700 dark:text-zinc-300">
            {steps.map((text, idx) => (
              <li key={idx} className="flex items-start gap-2.5">
                <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded bg-zinc-900/[0.06] font-mono text-[10px] font-semibold text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-200">
                  {idx + 1}
                </span>
                <span>{tr(text)}</span>
              </li>
            ))}
          </ol>
          <div className="rounded-xl bg-zinc-900/[0.04] px-2.5 py-1.5 text-[11px] leading-snug text-zinc-600 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.035] dark:text-zinc-300 dark:ring-white/8">
            {tr(tip)}
          </div>
        </div>
      </div>

      <SchematicZoomDialog
        open={zoomOpen}
        onClose={() => setZoomOpen(false)}
        title={tr('HTC Vive 1.0 基站 · 进入刷机盘图解')}
        badgeText="仅限平面 1.0 基站"
        steps={steps}
        tip={tip}
      >
        <BaseStationSvg heightClass="h-[240px] sm:h-[300px]" />
      </SchematicZoomDialog>
    </div>
  );
}
