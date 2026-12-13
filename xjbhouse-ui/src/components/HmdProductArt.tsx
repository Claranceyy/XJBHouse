import { tr } from '../i18n';
import React from 'react';
import type { TelemetryHmd } from '../types';

export type HmdArtId =
  | 'quest_3'
  | 'quest_pro'
  | 'quest_2'
  | 'pico_space_pro'
  | 'pico4'
  | 'apple_vision_pro'
  | 'valve_index'
  | 'vive_pro'
  | 'bigscreen_beyond'
  | 'pimax_crystal'
  | 'psvr2'
  | 'reverb_g2'
  | 'varjo_aero'
  | 'varjo_xr4'
  | 'galaxy_xr'
  | 'unknown';

export interface HmdModeColors {
  accent: string;
  accentHover: string;
  accentFg: string;
  accentBar: string;
}

export interface HmdThemeSpec {
  id: HmdArtId;
  themeName: string;
  rgb: [number, number, number] | null;
  dark: HmdModeColors;
  light: HmdModeColors;
}

const HMD_COMPANION_AURORA: Record<
  HmdArtId,
  { accent2: string; rgb2: [number, number, number] }
> = {
  quest_3: { accent2: '#38BDF8', rgb2: [56, 189, 248] },
  quest_2: { accent2: '#60A5FA', rgb2: [96, 165, 250] },
  quest_pro: { accent2: '#C084FC', rgb2: [192, 132, 252] },
  pico_space_pro: { accent2: '#818CF8', rgb2: [129, 140, 248] },
  pico4: { accent2: '#F59E0B', rgb2: [217, 119, 6] },
  apple_vision_pro: { accent2: '#94A3B8', rgb2: [148, 163, 184] },
  valve_index: { accent2: '#FB923C', rgb2: [234, 88, 12] },
  vive_pro: { accent2: '#38BDF8', rgb2: [14, 165, 233] },
  bigscreen_beyond: { accent2: '#FB7185', rgb2: [225, 29, 72] },
  pimax_crystal: { accent2: '#2DD4BF', rgb2: [16, 185, 129] },
  psvr2: { accent2: '#6366F1', rgb2: [99, 102, 241] },
  varjo_aero: { accent2: '#818CF8', rgb2: [129, 140, 248] },
  varjo_xr4: { accent2: '#818CF8', rgb2: [129, 140, 248] },
  galaxy_xr: { accent2: '#EC4899', rgb2: [219, 39, 119] },
  reverb_g2: { accent2: '#38BDF8', rgb2: [56, 189, 248] },
  unknown: { accent2: '#A855F7', rgb2: [147, 51, 234] },
};

const LAST_HMD_ART_STORAGE_KEY = 'xjb-last-hmd-art-v1';

const HMD_ART_URLS: Record<HmdArtId, string> = {
  quest_3: new URL('../assets/hmds/quest_3.webp', import.meta.url).href,
  quest_pro: new URL('../assets/hmds/quest_pro.webp', import.meta.url).href,
  quest_2: new URL('../assets/hmds/quest_2.webp', import.meta.url).href,
  pico_space_pro: new URL('../assets/hmds/pico_space_pro.webp', import.meta.url).href,
  pico4: new URL('../assets/hmds/pico4.webp', import.meta.url).href,
  apple_vision_pro: new URL('../assets/hmds/apple_vision_pro.webp', import.meta.url).href,
  valve_index: new URL('../assets/hmds/valve_index.webp', import.meta.url).href,
  vive_pro: new URL('../assets/hmds/vive_pro.webp', import.meta.url).href,
  bigscreen_beyond: new URL('../assets/hmds/bigscreen_beyond.webp', import.meta.url).href,
  pimax_crystal: new URL('../assets/hmds/pimax_crystal.webp', import.meta.url).href,
  psvr2: new URL('../assets/hmds/psvr2.webp', import.meta.url).href,
  reverb_g2: new URL('../assets/hmds/reverb_g2.webp', import.meta.url).href,
  varjo_aero: new URL('../assets/hmds/varjo_aero.webp', import.meta.url).href,
  varjo_xr4: new URL('../assets/hmds/varjo_xr4.webp', import.meta.url).href,
  galaxy_xr: new URL('../assets/hmds/galaxy_xr.webp', import.meta.url).href,
  unknown: new URL('../assets/hmds/unknown.webp', import.meta.url).href,
};

export const HMD_THEME_SPECS: Record<HmdArtId, HmdThemeSpec> = {
  quest_3: {
    id: 'quest_3',
    themeName: 'Meta 电光蓝',
    rgb: [0, 129, 251],
    dark: {
      accent: '#0081FB',
      accentHover: '#1E92FF',
      accentFg: '#FFFFFF',
      accentBar: '#1E92FF',
    },
    light: {
      accent: '#0073E6',
      accentHover: '#0060C2',
      accentFg: '#FFFFFF',
      accentBar: '#0073E6',
    },
  },
  quest_2: {
    id: 'quest_2',
    themeName: 'Meta 经典蓝',
    rgb: [24, 119, 242],
    dark: {
      accent: '#1877F2',
      accentHover: '#3287F5',
      accentFg: '#FFFFFF',
      accentBar: '#3287F5',
    },
    light: {
      accent: '#1567D6',
      accentHover: '#1055B3',
      accentFg: '#FFFFFF',
      accentBar: '#1567D6',
    },
  },
  quest_pro: {
    id: 'quest_pro',
    themeName: 'Cambria 星云紫',
    rgb: [124, 92, 255],
    dark: {
      accent: '#7C5CFF',
      accentHover: '#9075FF',
      accentFg: '#FFFFFF',
      accentBar: '#8B6EFF',
    },
    light: {
      accent: '#6844F8',
      accentHover: '#5530E5',
      accentFg: '#FFFFFF',
      accentBar: '#6844F8',
    },
  },
  pico_space_pro: {
    id: 'pico_space_pro',
    themeName: 'Space 星曜钛蓝',
    rgb: [96, 142, 198],
    dark: {
      accent: '#6492C8',
      accentHover: '#7AA4D6',
      accentFg: '#070D14',
      accentBar: '#6492C8',
    },
    light: {
      accent: '#3B699E',
      accentHover: '#2E5685',
      accentFg: '#FFFFFF',
      accentBar: '#3B699E',
    },
  },
  pico4: {
    id: 'pico4',
    themeName: 'PICO 流光香槟金',
    rgb: [224, 164, 88],
    dark: {
      accent: '#E0A458',
      accentHover: '#EBB46E',
      accentFg: '#09090B',
      accentBar: '#E0A458',
    },
    light: {
      accent: '#B5762A',
      accentHover: '#9A6220',
      accentFg: '#FFFFFF',
      accentBar: '#B5762A',
    },
  },
  apple_vision_pro: {
    id: 'apple_vision_pro',
    themeName: 'visionOS 银钛白金',
    rgb: [194, 204, 220],
    dark: {
      accent: '#D8DFE9',
      accentHover: '#EAEEF5',
      accentFg: '#09090B',
      accentBar: '#CBD5E1',
    },
    light: {
      accent: '#475569',
      accentHover: '#334155',
      accentFg: '#FFFFFF',
      accentBar: '#475569',
    },
  },
  valve_index: {
    id: 'valve_index',
    themeName: 'Valve 信号橙',
    rgb: [249, 115, 22],
    dark: {
      accent: '#F97316',
      accentHover: '#FB8533',
      accentFg: '#09090B',
      accentBar: '#F97316',
    },
    light: {
      accent: '#DC5609',
      accentHover: '#BF4906',
      accentFg: '#FFFFFF',
      accentBar: '#DC5609',
    },
  },
  vive_pro: {
    id: 'vive_pro',
    themeName: 'VIVE 科技青蓝',
    rgb: [0, 181, 226],
    dark: {
      accent: '#00B5E2',
      accentHover: '#22C5EE',
      accentFg: '#071118',
      accentBar: '#00B5E2',
    },
    light: {
      accent: '#0085AC',
      accentHover: '#006E8F',
      accentFg: '#FFFFFF',
      accentBar: '#0085AC',
    },
  },
  bigscreen_beyond: {
    id: 'bigscreen_beyond',
    themeName: 'Beyond 霓虹橙',
    rgb: [255, 85, 0],
    dark: {
      accent: '#FF5500',
      accentHover: '#FF6D24',
      accentFg: '#FFFFFF',
      accentBar: '#FF6214',
    },
    light: {
      accent: '#DE4700',
      accentHover: '#BF3C00',
      accentFg: '#FFFFFF',
      accentBar: '#DE4700',
    },
  },
  pimax_crystal: {
    id: 'pimax_crystal',
    themeName: 'Pimax 赛博翠绿',
    rgb: [0, 212, 146],
    dark: {
      accent: '#00D492',
      accentHover: '#1FE2A6',
      accentFg: '#06140F',
      accentBar: '#00D492',
    },
    light: {
      accent: '#059669',
      accentHover: '#047857',
      accentFg: '#FFFFFF',
      accentBar: '#059669',
    },
  },
  psvr2: {
    id: 'psvr2',
    themeName: 'PlayStation 信仰蓝',
    rgb: [0, 112, 209],
    dark: {
      accent: '#0070D1',
      accentHover: '#1783E0',
      accentFg: '#FFFFFF',
      accentBar: '#1986E6',
    },
    light: {
      accent: '#0060B5',
      accentHover: '#004E94',
      accentFg: '#FFFFFF',
      accentBar: '#0060B5',
    },
  },
  varjo_aero: {
    id: 'varjo_aero',
    themeName: 'Varjo 冰川钢蓝',
    rgb: [56, 189, 248],
    dark: {
      accent: '#38BDF8',
      accentHover: '#58C9FA',
      accentFg: '#08131C',
      accentBar: '#38BDF8',
    },
    light: {
      accent: '#0284C7',
      accentHover: '#0369A1',
      accentFg: '#FFFFFF',
      accentBar: '#0284C7',
    },
  },
  varjo_xr4: {
    id: 'varjo_xr4',
    themeName: 'Varjo 冰川钢蓝',
    rgb: [56, 189, 248],
    dark: {
      accent: '#38BDF8',
      accentHover: '#58C9FA',
      accentFg: '#08131C',
      accentBar: '#38BDF8',
    },
    light: {
      accent: '#0284C7',
      accentHover: '#0369A1',
      accentFg: '#FFFFFF',
      accentBar: '#0284C7',
    },
  },
  galaxy_xr: {
    id: 'galaxy_xr',
    themeName: '星际钛紫',
    rgb: [168, 85, 247],
    dark: {
      accent: '#A855F7',
      accentHover: '#B970FA',
      accentFg: '#FFFFFF',
      accentBar: '#A855F7',
    },
    light: {
      accent: '#8938EB',
      accentHover: '#7326D1',
      accentFg: '#FFFFFF',
      accentBar: '#8938EB',
    },
  },
  reverb_g2: {
    id: 'reverb_g2',
    themeName: 'HP 科技青',
    rgb: [0, 150, 214],
    dark: {
      accent: '#0096D6',
      accentHover: '#19A9E6',
      accentFg: '#FFFFFF',
      accentBar: '#0096D6',
    },
    light: {
      accent: '#007CB5',
      accentHover: '#006696',
      accentFg: '#FFFFFF',
      accentBar: '#007CB5',
    },
  },
  unknown: {
    id: 'unknown',
    themeName: '极简石墨',
    rgb: null,
    dark: {
      accent: '#F4F4F5',
      accentHover: '#FFFFFF',
      accentFg: '#09090B',
      accentBar: '#E4E4E7',
    },
    light: {
      accent: '#18181B',
      accentHover: '#27272A',
      accentFg: '#FFFFFF',
      accentBar: '#27272A',
    },
  },
};

export function loadRememberedHmdArtId(): HmdArtId {
  try {
    const raw = window.localStorage.getItem(LAST_HMD_ART_STORAGE_KEY);
    if (raw && raw in HMD_THEME_SPECS) {
      return raw as HmdArtId;
    }
  } catch {
    // ignore storage errors
  }
  return 'unknown';
}

export function saveRememberedHmdArtId(id: HmdArtId): void {
  if (id === 'unknown') return;
  try {
    window.localStorage.setItem(LAST_HMD_ART_STORAGE_KEY, id);
  } catch {
    // ignore storage errors
  }
}

function contrastTextOnAccent(hex: string): string {
  const [red, green, blue] = [1, 3, 5].map((offset) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  const contrastWithBlack = (luminance + 0.05) / 0.05;
  const contrastWithWhite = 1.05 / (luminance + 0.05);
  return contrastWithBlack >= contrastWithWhite ? '#000000' : '#FFFFFF';
}

export function applyHmdThemeVariables(id: HmdArtId, isDark: boolean): HmdThemeSpec {
  const spec = HMD_THEME_SPECS[id] ?? HMD_THEME_SPECS.unknown;

  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    const companion = HMD_COMPANION_AURORA[spec.id] ?? HMD_COMPANION_AURORA.unknown;

    // When no specific HMD is connected yet, use Neon Cobalt -> Violet in dark mode
    // and switch automatically to the detected headset's brand hue once connected.
    const useNeonDefault = isDark && spec.rgb === null;
    const mode = useNeonDefault
      ? {
          accent: '#5294FF',
          accentHover: '#6BA6FF',
          accentFg: '#FFFFFF',
          accentBar: '#5294FF',
        }
      : isDark
        ? spec.dark
        : spec.light;

    const rgbTriplet = spec.rgb
      ? `${spec.rgb[0]}, ${spec.rgb[1]}, ${spec.rgb[2]}`
      : isDark
        ? '66, 133, 244'
        : '24, 24, 27';
    const rgb2Triplet = isDark
      ? `${companion.rgb2[0]}, ${companion.rgb2[1]}, ${companion.rgb2[2]}`
      : '71, 85, 105';
    const accent2 = isDark ? companion.accent2 : mode.accentHover;

    root.style.setProperty('--xjb-accent', mode.accent);
    root.style.setProperty('--xjb-accent-hover', mode.accentHover);
    root.style.setProperty('--xjb-accent-fg', mode.accentFg);
    root.style.setProperty('--xjb-accent-button-fg', contrastTextOnAccent(mode.accent));
    root.style.setProperty('--xjb-accent-button-hover-fg', contrastTextOnAccent(mode.accentHover));
    root.style.setProperty('--xjb-accent-bar', mode.accentBar);
    root.style.setProperty('--xjb-accent-rgb', rgbTriplet);
    root.style.setProperty('--xjb-accent-2', accent2);
    root.style.setProperty('--xjb-accent-rgb-2', rgb2Triplet);
    root.dataset.hmdTheme = spec.id;
  }
  return spec;
}

export interface ResolvedHmdArt {
  id: HmdArtId;
  imageUrl: string;
  friendlyModel?: string;
  theme: HmdThemeSpec;
}

/**
 * 根据 SteamVR / OpenVR 遥测中的 model、manufacturer、trackingSystem（含串流内部代号）
 * 匹配对应头显的全视角透明底产品图与专属主题色板。
 */
export function resolveHmdProductArt(
  hmd: Pick<TelemetryHmd, 'model' | 'manufacturer' | 'trackingSystem' | 'serial'> | null | undefined,
): ResolvedHmdArt {
  const make = (id: HmdArtId, friendlyModel?: string): ResolvedHmdArt => ({
    id,
    imageUrl: HMD_ART_URLS[id],
    friendlyModel,
    theme: HMD_THEME_SPECS[id],
  });

  if (!hmd) {
    return make('unknown');
  }

  const model = (hmd.model || '').toLowerCase();
  const mfg = (hmd.manufacturer || '').toLowerCase();
  const sys = (hmd.trackingSystem || '').toLowerCase();
  const combined = `${mfg} ${model} ${sys}`;

  // Meta Quest Pro (Seacliff / Cambria)
  if (
    combined.includes('quest pro') ||
    combined.includes('questpro') ||
    combined.includes('seacliff') ||
    combined.includes('cambria')
  ) {
    return make('quest_pro', 'Meta Quest Pro');
  }

  // Meta Quest 3 / 3S (Eureka / Panther)
  if (
    combined.includes('quest 3s') ||
    combined.includes('quest3s') ||
    combined.includes('panther')
  ) {
    return make('quest_3', 'Meta Quest 3S');
  }
  if (
    combined.includes('quest 3') ||
    combined.includes('quest3') ||
    combined.includes('eureka')
  ) {
    return make('quest_3', 'Meta Quest 3');
  }

  // Meta Quest 2 / Quest / Rift (Miramar / Hollywood / Monterey)
  if (
    combined.includes('quest 2') ||
    combined.includes('quest2') ||
    combined.includes('miramar') ||
    combined.includes('hollywood') ||
    combined.includes('monterey') ||
    combined.includes('quest') ||
    combined.includes('rift') ||
    mfg.includes('oculus') ||
    mfg.includes('meta')
  ) {
    return make('quest_2');
  }

  // PICO Space Pro (2026 分体式旗舰 / Project Swan) — 优先于常规 PICO 匹配
  if (
    combined.includes('space pro') ||
    combined.includes('spacepro') ||
    combined.includes('pico space') ||
    combined.includes('swan')
  ) {
    return make('pico_space_pro', 'PICO Space Pro');
  }

  // PICO 4 / 4 Pro / 4 Ultra / Neo 系列
  if (
    combined.includes('pico') ||
    combined.includes('phoenix') ||
    mfg.includes('bytedance')
  ) {
    return make('pico4');
  }

  // Apple Vision Pro
  if (
    combined.includes('vision pro') ||
    combined.includes('visionpro') ||
    mfg.includes('apple')
  ) {
    return make('apple_vision_pro', 'Apple Vision Pro');
  }

  // Bigscreen Beyond
  if (combined.includes('beyond') || mfg.includes('bigscreen')) {
    return make('bigscreen_beyond', 'Bigscreen Beyond');
  }

  // Valve Index
  if (combined.includes('index') || (mfg.includes('valve') && !combined.includes('vive'))) {
    return make('valve_index', 'Valve Index');
  }

  // Pimax 系列 (Crystal / Crystal Light / Super / 8KX / 5K)
  if (
    combined.includes('pimax') ||
    combined.includes('crystal') ||
    combined.includes('8kx') ||
    combined.includes('artisan') ||
    sys.includes('aapvr')
  ) {
    return make('pimax_crystal');
  }

  // Varjo 系列
  if (
    combined.includes('xr-4') ||
    combined.includes('xr4') ||
    combined.includes('xr-3') ||
    combined.includes('xr3')
  ) {
    return make('varjo_xr4');
  }
  if (combined.includes('varjo') || combined.includes('aero') || combined.includes('vr-3')) {
    return make('varjo_aero');
  }

  // PlayStation VR2
  if (
    combined.includes('psvr2') ||
    combined.includes('ps vr2') ||
    combined.includes('playstation vr')
  ) {
    return make('psvr2', 'PlayStation VR2');
  }

  // HP Reverb G2 / WMR
  if (
    combined.includes('reverb') ||
    combined.includes('omnicept') ||
    combined.includes('holographic')
  ) {
    return make('reverb_g2');
  }

  // Samsung Galaxy XR (Project Moohan) / Play For Dream MR / Android XR
  if (
    combined.includes('galaxy xr') ||
    combined.includes('galaxyxr') ||
    combined.includes('moohan') ||
    mfg.includes('samsung') ||
    combined.includes('sm-i130') ||
    combined.includes('play for dream') ||
    combined.includes('pfd') ||
    combined.includes('yvr')
  ) {
    return make('galaxy_xr', 'Samsung Galaxy XR');
  }

  // HTC VIVE 系列 (VIVE / VIVE Pro / Pro Eye / Pro 2 / Focus / XR Elite)
  if (
    combined.includes('vive') ||
    mfg.includes('htc') ||
    combined.includes('focus') ||
    combined.includes('xr elite')
  ) {
    return make('vive_pro');
  }

  return make('unknown');
}

export function HmdProductStage({
  hmd,
  alt,
  online = true,
  compact = false,
  hero = false,
}: {
  hmd: Pick<TelemetryHmd, 'model' | 'manufacturer' | 'trackingSystem' | 'serial'> | null | undefined;
  alt: string;
  online?: boolean;
  compact?: boolean;
  hero?: boolean;
}) {
  const art = resolveHmdProductArt(hmd);
  const rgb = art.theme.rgb;

  if (hero) {
    return (
      <div className="relative flex w-full items-center justify-center py-2 select-none">
        {/* 居中宽幅品牌聚光晕 */}
        <div
          aria-hidden="true"
          style={
            online && rgb
              ? {
                  backgroundColor: `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.24)`,
                }
              : undefined
          }
          className={`pointer-events-none absolute h-40 w-80 rounded-full blur-3xl transition-colors duration-500 ${
            !online || !rgb ? 'bg-zinc-400/14 dark:bg-white/[0.05]' : ''
          }`}
        />
        {/* 底部柔和投影椭斑 */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute bottom-1.5 h-3.5 w-52 rounded-full bg-black/18 blur-md dark:bg-black/65"
        />
        {/* 底部细光带 */}
        <div
          aria-hidden="true"
          style={
            online && rgb
              ? {
                  backgroundImage: `linear-gradient(90deg, transparent, rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.42), transparent)`,
                }
              : undefined
          }
          className={`pointer-events-none absolute bottom-0 h-px w-72 max-w-[75%] ${
            !online || !rgb
              ? 'bg-gradient-to-r from-transparent via-zinc-900/12 to-transparent dark:via-white/14'
              : ''
          }`}
        />
        <img
          src={art.imageUrl}
          alt={tr(alt)}
          draggable={false}
          className={`relative z-[1] h-[196px] w-auto max-w-[420px] object-contain transition duration-300 sm:h-[218px] ${
            online
              ? 'drop-shadow-[0_14px_26px_rgba(0,0,0,0.22)] dark:drop-shadow-[0_18px_32px_rgba(0,0,0,0.68)]'
              : 'opacity-45 grayscale-[30%] drop-shadow-[0_8px_16px_rgba(0,0,0,0.2)]'
          }`}
        />
      </div>
    );
  }

  return (
    <div
      style={
        online && rgb
          ? {
              borderColor: `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.22)`,
            }
          : undefined
      }
      className={`glass-well relative flex shrink-0 items-center justify-center overflow-hidden rounded-2xl transition-colors duration-400 select-none ${
        compact
          ? 'h-[76px] w-[128px] px-3 py-1.5'
          : 'h-[120px] w-full px-4 py-1.5 sm:h-auto sm:min-h-[106px] sm:w-[224px] lg:w-[244px]'
      }`}
    >
      <div
        aria-hidden="true"
        style={
          online && rgb
            ? {
                backgroundColor: `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.22)`,
              }
            : undefined
        }
        className={`pointer-events-none absolute h-24 w-40 rounded-full blur-2xl transition-colors duration-400 ${
          !online || !rgb ? 'bg-zinc-400/12 dark:bg-white/[0.05]' : ''
        }`}
      />
      <div
        aria-hidden="true"
        style={
          online && rgb
            ? {
                backgroundImage: `linear-gradient(90deg, transparent, rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.48), transparent)`,
              }
            : undefined
        }
        className={`pointer-events-none absolute inset-x-7 bottom-2 h-px ${
          !online || !rgb
            ? 'bg-gradient-to-r from-transparent via-zinc-900/12 to-transparent dark:via-white/14'
            : ''
        }`}
      />
      <img
        src={art.imageUrl}
        alt={tr(alt)}
        draggable={false}
        className={`relative z-[1] w-auto object-contain transition duration-300 ${
          compact ? 'h-[64px] max-w-[108px]' : 'h-[106px] max-w-[208px]'
        } ${
          online
            ? 'drop-shadow-[0_10px_18px_rgba(0,0,0,0.22)] dark:drop-shadow-[0_12px_22px_rgba(0,0,0,0.62)]'
            : 'opacity-55 grayscale-[25%] drop-shadow-[0_6px_12px_rgba(0,0,0,0.2)]'
        }`}
      />
    </div>
  );
}
