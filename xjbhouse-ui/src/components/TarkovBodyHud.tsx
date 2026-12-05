import React from 'react';
import { loadSharedHudSkin, saveSharedHudSkin } from '../bodyMap';
import { CAT_HUD_ANCHORS, CAT_LIMB_PATHS } from './TarkovCatSkin';
import { GIRL_HUD_ANCHORS, GIRL_LIMB_PATHS } from './TarkovGirlSkin';

export type TarkovHudSkin = 'tarkov' | 'girl' | 'cat';

const TARKOV_SKIN_ORDER: readonly TarkovHudSkin[] = ['tarkov', 'girl', 'cat'];
const TARKOV_SKIN_STORAGE_KEY = 'xjb-tarkov-skin-v1';
const TARKOV_SKIN_EVENT = 'xjb-tarkov-skin-change';

function parseTarkovSkin(raw: string | null | undefined): TarkovHudSkin {
  if (raw === 'girl' || raw === 'cat') return raw;
  return 'tarkov';
}

export function loadTarkovHudSkin(): TarkovHudSkin {
  try {
    return parseTarkovSkin(window.localStorage.getItem(TARKOV_SKIN_STORAGE_KEY));
  } catch {
    return 'tarkov';
  }
}

/** 仅同步到本地 WebView 状态（不回写共享磁盘文件），用于接收跨进程皮肤更新 */
export function applyTarkovHudSkinLocal(skin: TarkovHudSkin): void {
  try {
    if (window.localStorage.getItem(TARKOV_SKIN_STORAGE_KEY) !== skin) {
      window.localStorage.setItem(TARKOV_SKIN_STORAGE_KEY, skin);
    }
  } catch {
    // ignore storage errors
  }
  try {
    window.dispatchEvent(new CustomEvent<TarkovHudSkin>(TARKOV_SKIN_EVENT, { detail: skin }));
  } catch {
    // ignore
  }
}

export async function saveTarkovHudSkin(skin: TarkovHudSkin): Promise<void> {
  await saveSharedHudSkin(skin);
  applyTarkovHudSkinLocal(skin);
}

export function useTarkovHudSkin(): [TarkovHudSkin, (next: TarkovHudSkin) => void] {
  const [skin, setSkinState] = React.useState<TarkovHudSkin>(() => loadTarkovHudSkin());

  React.useEffect(() => {
    let disposed = false;
    const pullSharedSkin = () => {
      void loadSharedHudSkin().then((shared) => {
        if (disposed || !shared) return;
        applyTarkovHudSkinLocal(shared);
      }).catch((e) => console.warn('读取共享皮肤失败', e));
    };

    const onCustom = (e: Event) => {
      const detail = (e as CustomEvent<TarkovHudSkin>).detail;
      if (detail === 'girl' || detail === 'cat' || detail === 'tarkov') {
        setSkinState(detail);
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === TARKOV_SKIN_STORAGE_KEY) {
        setSkinState(parseTarkovSkin(e.newValue));
      }
    };
    const onFocusOrVisible = () => {
      if (!document.hidden) pullSharedSkin();
    };

    pullSharedSkin();
    window.addEventListener(TARKOV_SKIN_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      disposed = true;
      window.removeEventListener(TARKOV_SKIN_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, []);

  const setSkin = React.useCallback((next: TarkovHudSkin) => {
    void saveTarkovHudSkin(next).catch((e) => console.warn('保存共享皮肤失败', e));
  }, []);

  return [skin, setSkin];
}

export type TarkovBodySlotId =
  | 'head_tk'
  | 'chest'
  | 'waist'
  | 'left_elbow'
  | 'right_elbow'
  | 'left_hand'
  | 'right_hand'
  | 'left_knee'
  | 'right_knee'
  | 'left_foot'
  | 'right_foot';

export type TarkovHudSlotKey = TarkovBodySlotId | 'hmd';

export interface BodySlotMeta {
  id: TarkovBodySlotId;
  /** 自动写入接收器槽位与界面的标准部位短名 */
  shortName: string;
  /** 面板方框显示的部位标题 */
  hudTitle: string;
}

export const TARKOV_BODY_SLOTS: ReadonlyArray<BodySlotMeta> = [
  { id: 'head_tk', shortName: '头', hudTitle: '头部追踪器' },
  { id: 'chest', shortName: '胸', hudTitle: '胸' },
  { id: 'waist', shortName: '腰', hudTitle: '腰' },
  { id: 'left_elbow', shortName: '左肘', hudTitle: '左肘' },
  { id: 'right_elbow', shortName: '右肘', hudTitle: '右肘' },
  { id: 'left_hand', shortName: '左手', hudTitle: '左手' },
  { id: 'right_hand', shortName: '右手', hudTitle: '右手' },
  { id: 'left_knee', shortName: '左膝', hudTitle: '左膝' },
  { id: 'right_knee', shortName: '右膝', hudTitle: '右膝' },
  { id: 'left_foot', shortName: '左足', hudTitle: '左足' },
  { id: 'right_foot', shortName: '右足', hudTitle: '右足' },
];

export const TARKOV_SLOT_BY_ID: Record<TarkovBodySlotId, BodySlotMeta> = Object.fromEntries(
  TARKOV_BODY_SLOTS.map((m) => [m.id, m]),
) as Record<TarkovBodySlotId, BodySlotMeta>;

export function matchSlotByNickname(nickname: string | undefined): TarkovBodySlotId | null {
  const trimmed = (nickname ?? '').trim();
  if (!trimmed) return null;
  const exact = TARKOV_BODY_SLOTS.find(
    (s) => s.shortName === trimmed || s.hudTitle === trimmed,
  );
  if (exact) return exact.id;
  if (trimmed === '头追' || trimmed === '头部' || trimmed === '头顶') return 'head_tk';
  if (trimmed === '胸部') return 'chest';
  if (trimmed === '腰部' || trimmed === '胯' || trimmed === '胯部') return 'waist';
  if (trimmed === '左脚') return 'left_foot';
  if (trimmed === '右脚') return 'right_foot';

  const lower = trimmed.toLowerCase();
  if (trimmed.includes('头追') || trimmed.includes('头部') || trimmed.includes('头顶') || lower.includes('head')) return 'head_tk';
  if (trimmed.includes('左肘') || lower.includes('left_elbow') || lower.includes('left elbow')) return 'left_elbow';
  if (trimmed.includes('右肘') || lower.includes('right_elbow') || lower.includes('right elbow')) return 'right_elbow';
  if (trimmed.includes('左手') || lower.includes('left_hand') || lower.includes('left hand')) return 'left_hand';
  if (trimmed.includes('右手') || lower.includes('right_hand') || lower.includes('right hand')) return 'right_hand';
  if (trimmed.includes('左膝') || lower.includes('left_knee') || lower.includes('left knee')) return 'left_knee';
  if (trimmed.includes('右膝') || lower.includes('right_knee') || lower.includes('right knee')) return 'right_knee';
  if (trimmed.includes('左脚') || trimmed.includes('左足') || lower.includes('left_foot') || lower.includes('left foot')) return 'left_foot';
  if (trimmed.includes('右脚') || trimmed.includes('右足') || lower.includes('right_foot') || lower.includes('right foot')) return 'right_foot';
  if (trimmed.includes('胸') || lower.includes('chest')) return 'chest';
  if (trimmed.includes('腰') || trimmed.includes('胯') || lower.includes('waist') || lower.includes('hip')) return 'waist';
  return null;
}

export interface TarkovSlotStatus {
  bound: boolean;
  online: boolean;
  battery: number | null; // 0..100, null if online device reports no battery (e.g. wired HMD)
  charging: boolean;
  badgeText: string; // e.g. "S0" or "原装" or "串流" or "HMD"
  subText?: string;
  /** 无线丢包率 (%)，仅 Doorman 等有链路统计设备提供 */
  lossPercent?: number | null;
  /** 接收端 RSSI 信号强度 (dBm，负值) */
  rssiDbm?: number | null;
  /** 实时帧率 (FPS) */
  fps?: number | null;
  /** 光学定位状态（用于头显/追踪器/手柄在 VR 状态面板显示点亮/遮挡/丢光） */
  opticalState?: 'ok' | 'coasting' | 'lost' | 'standby';
  /** 当前点亮的基站数量 */
  seeingBases?: number | null;
  /** 无丢包/RSSI 时的自定义左侧状态文案（如“120Hz · IPD 63.5”或“串流手柄”） */
  detailLeft?: string;
  /** 无丢包/RSSI 时的自定义右侧状态文案 */
  detailRight?: string;
  /** 有线供电文案覆盖（如头显无电池时显示“有线”而非“在线”） */
  wiredLabel?: string;
  /** 为 false 时隐藏右上角取下按钮（如自动映射的串流手柄） */
  allowUnbind?: boolean;
}

interface Palette {
  limbFill: string;
  limbStroke: string;
  glowColor: string;
  glowOpacity: number;
  barFill: string;
  textAccent: string;
  boxBorder: string;
  boxBg: string;
  dashed?: boolean;
}

/**
 * 1:1 复刻《逃离塔科夫》左上角战术荧光小人配色与辉光强度：
 *  - 高电量 (75..100%)：经典塔科夫荧光绿 (#1ee63b + 浓绿半透内腔 + 外扩荧光晕)
 *  - 中高电量 (45..74%)：黄绿荧光
 *  - 中低电量 (20..44%)：琥珀橙荧光
 *  - 危急低电 (1..19%)：重伤鲜红荧光
 *  - 已绑定但离线：塔科夫“黑肢 (Blacked Out)”深黑内腔 + 暗红描边
 *  - 未装备部位：保持塔科夫暗绿底色轮廓（整体依然是完整绿色小人剪影，绑上设备后高亮发光）
 */
export function resolveTarkovPalette(
  st: TarkovSlotStatus | undefined,
  isDark: boolean,
  isDropHover = false,
): Palette {
  if (isDropHover) {
    return {
      limbFill: isDark ? 'rgba(30, 230, 59, 0.42)' : 'rgba(22, 163, 74, 0.34)',
      limbStroke: '#4ade80',
      glowColor: '#22c55e',
      glowOpacity: 0.95,
      barFill: '#22c55e',
      textAccent: isDark ? '#bbf7d0' : '#14532d',
      boxBorder: isDark ? 'rgba(74, 222, 128, 0.90)' : 'rgba(22, 163, 74, 0.80)',
      boxBg: isDark ? 'rgba(18, 40, 24, 0.94)' : 'rgba(220, 252, 231, 0.96)',
    };
  }

  if (!st || !st.bound) {
    return {
      limbFill: isDark ? 'rgba(24, 98, 34, 0.36)' : 'rgba(22, 163, 74, 0.16)',
      limbStroke: isDark ? 'rgba(32, 218, 62, 0.74)' : 'rgba(22, 163, 74, 0.62)',
      glowColor: '#1ee63b',
      glowOpacity: isDark ? 0.55 : 0.24,
      barFill: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(15, 23, 42, 0.12)',
      textAccent: isDark ? 'rgba(161, 161, 170, 0.68)' : 'rgba(113, 113, 122, 0.82)',
      boxBorder: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.11)',
      boxBg: isDark ? 'rgba(14, 16, 19, 0.78)' : 'rgba(248, 250, 252, 0.88)',
    };
  }

  if (!st.online) {
    // 塔科夫经典“黑肢 (Blacked Out)”断联状态：纯黑内腔 + 暗红实线轮廓
    return {
      limbFill: isDark ? 'rgba(6, 7, 9, 0.94)' : 'rgba(39, 39, 42, 0.28)',
      limbStroke: isDark ? 'rgba(220, 38, 38, 0.76)' : 'rgba(185, 28, 28, 0.65)',
      glowColor: '#dc2626',
      glowOpacity: 0.32,
      barFill: isDark ? 'rgba(113, 113, 122, 0.40)' : 'rgba(161, 161, 170, 0.55)',
      textAccent: isDark ? '#a1a1aa' : '#52525b',
      boxBorder: isDark ? 'rgba(239, 68, 68, 0.38)' : 'rgba(185, 28, 28, 0.32)',
      boxBg: isDark ? 'rgba(16, 14, 16, 0.90)' : 'rgba(244, 244, 245, 0.92)',
    };
  }

  const pct = st.battery !== null ? Math.max(0, Math.min(100, st.battery)) : 100;

  if (pct >= 75) {
    return {
      limbFill: isDark ? 'rgba(28, 138, 44, 0.52)' : 'rgba(34, 197, 94, 0.28)',
      limbStroke: isDark ? '#26ff47' : '#16a34a',
      glowColor: '#22ff44',
      glowOpacity: isDark ? 0.92 : 0.48,
      barFill: isDark ? '#22c55e' : '#16a34a',
      textAccent: isDark ? '#86efac' : '#15803d',
      boxBorder: isDark ? 'rgba(34, 197, 94, 0.46)' : 'rgba(22, 163, 74, 0.36)',
      boxBg: isDark ? 'rgba(14, 23, 17, 0.90)' : 'rgba(240, 253, 244, 0.94)',
    };
  }
  if (pct >= 45) {
    return {
      limbFill: isDark ? 'rgba(101, 145, 20, 0.44)' : 'rgba(132, 204, 22, 0.25)',
      limbStroke: isDark ? '#a3e635' : '#65a30d',
      glowColor: '#84cc16',
      glowOpacity: isDark ? 0.76 : 0.4,
      barFill: isDark ? '#a3e635' : '#65a30d',
      textAccent: isDark ? '#d9f99d' : '#3f6212',
      boxBorder: isDark ? 'rgba(163, 230, 53, 0.42)' : 'rgba(101, 163, 13, 0.35)',
      boxBg: isDark ? 'rgba(20, 24, 14, 0.90)' : 'rgba(247, 254, 231, 0.94)',
    };
  }
  if (pct >= 20) {
    return {
      limbFill: isDark ? 'rgba(168, 85, 12, 0.45)' : 'rgba(234, 88, 12, 0.24)',
      limbStroke: isDark ? '#fb923c' : '#ea580c',
      glowColor: '#f97316',
      glowOpacity: isDark ? 0.78 : 0.42,
      barFill: isDark ? '#f59e0b' : '#ea580c',
      textAccent: isDark ? '#fed7aa' : '#9a3412',
      boxBorder: isDark ? 'rgba(249, 115, 22, 0.45)' : 'rgba(234, 88, 12, 0.36)',
      boxBg: isDark ? 'rgba(26, 18, 12, 0.90)' : 'rgba(255, 247, 237, 0.95)',
    };
  }
  return {
    limbFill: isDark ? 'rgba(153, 20, 20, 0.48)' : 'rgba(220, 38, 38, 0.26)',
    limbStroke: isDark ? '#ff3b3b' : '#dc2626',
    glowColor: '#ef4444',
    glowOpacity: isDark ? 0.85 : 0.48,
    barFill: isDark ? '#ef4444' : '#dc2626',
    textAccent: isDark ? '#fca5a5' : '#991b1b',
    boxBorder: isDark ? 'rgba(239, 68, 68, 0.52)' : 'rgba(220, 38, 38, 0.44)',
    boxBg: isDark ? 'rgba(28, 13, 14, 0.92)' : 'rgba(254, 242, 242, 0.95)',
  };
}

interface BoxLayout {
  slotId: TarkovHudSlotKey;
  title: string;
  x: number;
  y: number;
  leaderPoints: string;
  anchorDot: [number, number];
}

const VIEW_W = 600;
const VIEW_H = 416;
const BODY_OFFSET_X = 32;
const BODY_OFFSET_Y = 10;
const BOX_W = 142;
const BOX_H = 43;

/**
 * 严格对齐参考图 3/4 微侧身站姿各关节坐标的左右对称引线布局 (viewBox 600 x 416)
 * 紧凑精致型战术状态框（142 x 43），留出充裕呼吸感突出中心荧光小人剪影
 */
const HUD_BOXES: ReadonlyArray<BoxLayout> = [
  // 左侧 6 栏 (x = 12..154，垂直间距 21px)
  {
    slotId: 'hmd',
    title: '头显',
    x: 12,
    y: 18,
    leaderPoints: '154,39.5 234,39.5 279,55',
    anchorDot: [279, 55],
  },
  {
    slotId: 'chest',
    title: '胸',
    x: 12,
    y: 82,
    leaderPoints: '154,103.5 232,103.5 276,114',
    anchorDot: [276, 114],
  },
  {
    slotId: 'left_elbow',
    title: '左肘',
    x: 12,
    y: 146,
    leaderPoints: '154,167.5 212,167.5 242,136',
    anchorDot: [242, 136],
  },
  {
    slotId: 'left_hand',
    title: '左手',
    x: 12,
    y: 210,
    leaderPoints: '154,231.5 198,231.5 224,212',
    anchorDot: [224, 212],
  },
  {
    slotId: 'left_knee',
    title: '左膝',
    x: 12,
    y: 274,
    leaderPoints: '154,295.5 218,295.5 258,254',
    anchorDot: [258, 254],
  },
  {
    slotId: 'left_foot',
    title: '左足',
    x: 12,
    y: 338,
    leaderPoints: '154,359.5 216,359.5 244,362',
    anchorDot: [244, 362],
  },

  // 右侧 6 栏 (x = 446..588，垂直间距 21px)
  {
    slotId: 'head_tk',
    title: '头部追踪器',
    x: 446,
    y: 18,
    leaderPoints: '446,39.5 368,39.5 316,52',
    anchorDot: [316, 52],
  },
  {
    slotId: 'right_elbow',
    title: '右肘',
    x: 446,
    y: 82,
    leaderPoints: '446,103.5 390,103.5 358,130',
    anchorDot: [358, 130],
  },
  {
    slotId: 'right_hand',
    title: '右手',
    x: 446,
    y: 146,
    leaderPoints: '446,167.5 404,167.5 373,206',
    anchorDot: [373, 206],
  },
  {
    slotId: 'waist',
    title: '腰',
    x: 446,
    y: 210,
    leaderPoints: '446,231.5 392,240 318,174',
    anchorDot: [318, 174],
  },
  {
    slotId: 'right_knee',
    title: '右膝',
    x: 446,
    y: 274,
    leaderPoints: '446,295.5 384,295.5 334,258',
    anchorDot: [334, 258],
  },
  {
    slotId: 'right_foot',
    title: '右足',
    x: 446,
    y: 338,
    leaderPoints: '446,359.5 386,359.5 347,362',
    anchorDot: [347, 362],
  },
];

/**
 * 1:1 复刻参考图《逃离塔科夫》左上角绿色状态小人的紧凑厚实肌肉比例与有机 Bezier 剪影：
 *  - 饱满鹅蛋头紧贴双肩（紧凑颈缝）
 *  - 宽厚胸腔 + 右侧标志性三角肌内凹 S 窝 + 上拱横膈膜缝
 *  - 紧凑短腹部贴合胸腔，底部圆润 V 形腹股沟
 *  - 粗壮一体的双臂（肘部平齐切缝不收腰）+ 拳头自然内扣
 *  - 厚实大腿紧凑并拢（窄内侧腿缝）+ 左脚偏高外撇、右脚偏低踏地透视
 */
const LIMB_PATHS: Record<TarkovBodySlotId, string> = {
  // 饱满鹅蛋头部 (微向左倾，紧贴双肩)
  head_tk:
    'M 266 22 C 280 22, 286 33, 284 47 C 282 60, 274 68, 263 68 C 252 68, 246 59, 247 45 C 248 31, 254 22, 266 22 Z',

  // Thorax 宽厚胸腔 (右侧深三角肌窝 S 弧 + 底部上拱横膈膜弧)
  chest:
    'M 250 72 C 260 70, 274 70, 288 75 C 292 77, 291 81, 288 86 C 283 94, 284 108, 293 121 C 296 126, 296 132, 292 135 C 275 126, 251 126, 235 134 C 231 132, 232 122, 234 106 C 236 91, 241 76, 250 72 Z',

  // Stomach 紧凑腹部盆腔 (贴合胸腔拱弧 + 底部 V 形胯线)
  waist:
    'M 235 140 C 251 132, 275 132, 292 141 C 295 144, 295 162, 292 170 C 285 174, 273 181, 264 187 C 255 181, 242 173, 234 169 C 231 161, 232 143, 235 140 Z',

  // 画面左侧上臂 (厚实外弧，肘部切口平齐不收腰)
  left_elbow:
    'M 231 80 C 235 80, 236 86, 233 99 C 230 115, 226 132, 222 147 C 215 148, 207 146, 202 143 C 208 122, 217 97, 227 83 C 229 81, 230 80, 231 80 Z',

  // 画面左侧前臂 + 内扣握拳 (顶部平齐承接上臂，浑然一体)
  left_hand:
    'M 201 148 C 207 151, 214 153, 221 152 C 216 169, 212 187, 211 201 C 216 204, 218 212, 213 218 C 206 225, 193 222, 190 211 C 188 201, 191 185, 195 169 C 197 160, 199 153, 201 148 Z',

  // 画面右侧上臂 (饱满三角肌嵌入胸腔肩窝，肘部平齐切口)
  right_elbow:
    'M 295 82 C 304 78, 316 86, 325 104 C 333 120, 339 136, 342 151 C 335 154, 327 154, 320 151 C 316 137, 310 123, 301 111 C 292 99, 290 86, 295 82 Z',

  // 画面右侧前臂 + 内扣握拳 (顶部平齐承接上臂)
  right_hand:
    'M 321 156 C 328 159, 336 159, 343 156 C 346 173, 346 193, 343 210 C 340 222, 328 228, 319 221 C 314 216, 316 207, 323 204 C 326 191, 325 173, 321 156 Z',

  // 画面左侧厚实大腿 (紧贴盆腔左侧，内侧窄腿缝，膝部平齐切口)
  left_knee:
    'M 232 176 C 242 178, 253 185, 260 192 C 260 212, 254 244, 248 272 C 239 274, 229 273, 221 269 C 223 239, 225 204, 229 181 C 230 177, 231 176, 232 176 Z',

  // 画面左侧小腿 + 向左外撇脚掌 (平齐承接大腿)
  left_foot:
    'M 221 274 C 229 278, 239 279, 247 277 C 243 302, 237 328, 234 348 C 234 355, 226 361, 214 366 C 203 370, 195 366, 198 358 C 200 351, 210 347, 215 339 C 217 319, 219 295, 221 274 Z',

  // 画面右侧厚实前景大腿 (紧贴盆腔右侧，膝部平齐切口)
  right_knee:
    'M 268 192 C 276 185, 287 178, 295 177 C 299 181, 306 232, 312 276 C 304 280, 293 280, 285 277 C 278 248, 270 214, 268 196 C 268 194, 268 193, 268 192 Z',

  // 画面右侧前景小腿 + 偏低朝前踏地脚掌 (经典塔科夫前后脚透视差)
  right_foot:
    'M 286 282 C 294 285, 305 285, 313 281 C 320 308, 323 338, 322 364 C 323 376, 320 385, 311 386 C 302 386, 299 377, 302 365 C 301 340, 293 310, 286 282 Z',
};

function lossTextColor(loss: number, isDark: boolean): string {
  if (loss >= 5) return isDark ? '#fda4af' : '#be123c';
  if (loss >= 1) return isDark ? '#fcd34d' : '#b45309';
  return isDark ? '#a1a1aa' : '#52525b';
}

function rssiTextColor(rssi: number, isDark: boolean): string {
  if (rssi <= -78) return isDark ? '#fda4af' : '#be123c';
  if (rssi <= -70) return isDark ? '#fcd34d' : '#b45309';
  return isDark ? '#a1a1aa' : '#52525b';
}

function opticalDotColor(state: TarkovSlotStatus['opticalState']): string | null {
  if (state === 'ok') return '#34d399';
  if (state === 'coasting' || state === 'standby') return '#fbbf24';
  if (state === 'lost') return '#fb7185';
  return null;
}

export function TarkovBodyHud({
  isDark,
  hmdStatus,
  slotStatuses,
  draggingActive = false,
  hoverSlot = null,
  selectedSlot = null,
  silhouetteOnly = false,
  vrClean = false,
  skin,
  onSkinChange,
  showSkinToggle = false,
  onUnbindSlot,
  onSelectSlot,
  onSlotPointerDown,
  className = '',
  svgClassName = 'h-full max-h-[440px] w-full',
}: {
  isDark: boolean;
  hmdStatus: TarkovSlotStatus;
  slotStatuses: Partial<Record<TarkovBodySlotId, TarkovSlotStatus>>;
  draggingActive?: boolean;
  hoverSlot?: TarkovBodySlotId | null;
  selectedSlot?: TarkovHudSlotKey | null;
  /** 纯透明底塔科夫小人模式（仅保留发光剪影躯体，去除背景与状态框，适合 OBS 透明叠加） */
  silhouetteOnly?: boolean;
  /** VR 精简大字模式（放大部位名与电量并隐藏底部 7.6px 射频小字行，桌面端保持原样） */
  vrClean?: boolean;
  /** 指定皮肤（不传则自动跟随全局 localStorage 记忆的皮肤并跨窗口同步） */
  skin?: TarkovHudSkin;
  onSkinChange?: (next: TarkovHudSkin) => void;
  /** 在小人旁边显示极简方形皮肤缩略图切换按钮 */
  showSkinToggle?: boolean;
  onUnbindSlot?: (slotId: TarkovBodySlotId) => void;
  onSelectSlot?: (slotId: TarkovHudSlotKey) => void;
  onSlotPointerDown?: (slotId: TarkovBodySlotId, e: React.PointerEvent) => void;
  className?: string;
  svgClassName?: string;
}) {
  const uid = React.useId().replace(/:/g, '');
  const bgId = `eft-bg-${uid}`;
  const grainId = `eft-grain-${uid}`;
  const [storedSkin, setStoredSkin] = useTarkovHudSkin();
  const activeSkin: TarkovHudSkin = skin ?? storedSkin;
  const isGirl = activeSkin === 'girl';
  const isCat = activeSkin === 'cat';
  const nextSkin: TarkovHudSkin =
    TARKOV_SKIN_ORDER[(TARKOV_SKIN_ORDER.indexOf(activeSkin) + 1) % TARKOV_SKIN_ORDER.length];
  const activePaths = isGirl ? GIRL_LIMB_PATHS : isCat ? CAT_LIMB_PATHS : LIMB_PATHS;
  const previewPaths =
    nextSkin === 'girl' ? GIRL_LIMB_PATHS : nextSkin === 'cat' ? CAT_LIMB_PATHS : LIMB_PATHS;
  const nextSkinLabel =
    nextSkin === 'girl'
      ? '切换为美少女皮肤'
      : nextSkin === 'cat'
        ? '切换为走路小猫皮肤'
        : '切换为经典塔科夫皮肤';

  const handleToggleSkin = React.useCallback(() => {
    if (onSkinChange) {
      onSkinChange(nextSkin);
    } else {
      setStoredSkin(nextSkin);
    }
  }, [nextSkin, onSkinChange, setStoredSkin]);

  // 头部小人颜色：若绑定了独立头顶 TK，取头显与头追中较低电量状态预警显示；未绑头追则直接显示头显状态
  const headTkStatus = slotStatuses.head_tk;
  const effectiveHeadStatus: TarkovSlotStatus = (() => {
    if (headTkStatus?.bound && hmdStatus.bound) {
      if (!headTkStatus.online) return headTkStatus;
      if (!hmdStatus.online) return hmdStatus;
      const bTk = headTkStatus.battery ?? 100;
      const bHmd = hmdStatus.battery ?? 100;
      return bTk <= bHmd ? headTkStatus : hmdStatus;
    }
    if (headTkStatus?.bound) return headTkStatus;
    return hmdStatus;
  })();

  const interactiveSelect = Boolean(onSelectSlot);

  if (silhouetteOnly) {
    return (
      <div
        className={`relative flex h-full w-full items-center justify-center overflow-hidden bg-transparent select-none ${className}`}
      >
        <svg
          viewBox={isCat ? '130 78 276 244' : '172 -8 190 408'}
          className={svgClassName || 'h-full w-full'}
          role="img"
          aria-label={
            isGirl ? '美少女透明底状态小人' : isCat ? '走路小猫透明底状态剪影' : '塔科夫透明底状态小人'
          }
        >
          {TARKOV_BODY_SLOTS.map((meta) => {
            const status = meta.id === 'head_tk' ? effectiveHeadStatus : slotStatuses[meta.id];
            const pal = resolveTarkovPalette(status, true, false);
            const d = activePaths[meta.id];

            return (
              <g key={meta.id} data-body-slot={meta.id}>
                {pal.glowOpacity > 0.05 && (
                  <>
                    <path
                      d={d}
                      fill="none"
                      stroke={pal.glowColor}
                      strokeWidth={isGirl ? 6.6 : isCat ? 7.8 : 9.5}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      opacity={pal.glowOpacity * (isGirl ? 0.25 : 0.28)}
                      style={{ filter: isGirl ? 'blur(4px)' : isCat ? 'blur(4.5px)' : 'blur(5px)' }}
                      pointerEvents="none"
                    />
                    <path
                      d={d}
                      fill="none"
                      stroke={pal.glowColor}
                      strokeWidth={isGirl ? 3.5 : isCat ? 4.2 : 5.2}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      opacity={pal.glowOpacity * (isGirl ? 0.42 : 0.46)}
                      style={{ filter: isGirl ? 'blur(1.6px)' : isCat ? 'blur(1.8px)' : 'blur(2px)' }}
                      pointerEvents="none"
                    />
                  </>
                )}
                <path
                  d={d}
                  fill={pal.limbFill}
                  fillRule="evenodd"
                  stroke={pal.limbStroke}
                  strokeWidth={isGirl ? 1.85 : isCat ? 2.25 : 2.75}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              </g>
            );
          })}
        </svg>
      </div>
    );
  }

  return (
    <div
      className={`glass-well relative flex min-h-[360px] flex-1 items-center justify-center overflow-hidden rounded-2xl select-none ${className}`}
    >
      <svg
        viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
        className={svgClassName}
        role="img"
        aria-label="塔科夫战术躯体电量状态面板"
      >
        <defs>
          <radialGradient id={bgId} cx="50%" cy="48%" r="52%">
            <stop
              offset="0%"
              stopColor={isDark ? 'rgba(34, 197, 94, 0.07)' : 'rgba(22, 163, 74, 0.05)'}
            />
            <stop offset="100%" stopColor="rgba(0, 0, 0, 0)" />
          </radialGradient>
          <pattern id={grainId} width="24" height="24" patternUnits="userSpaceOnUse">
            <circle
              cx="4"
              cy="7"
              r="0.55"
              fill={isDark ? 'rgba(255,255,255,0.05)' : 'rgba(15,23,42,0.04)'}
            />
            <circle
              cx="17"
              cy="3"
              r="0.45"
              fill={isDark ? 'rgba(255,255,255,0.035)' : 'rgba(15,23,42,0.03)'}
            />
            <circle
              cx="11"
              cy="19"
              r="0.5"
              fill={isDark ? 'rgba(255,255,255,0.04)' : 'rgba(15,23,42,0.035)'}
            />
            <circle
              cx="21"
              cy="15"
              r="0.4"
              fill={isDark ? 'rgba(255,255,255,0.03)' : 'rgba(15,23,42,0.03)'}
            />
          </pattern>
        </defs>

        {/* 塔科夫暗灰磨砂底纹 + 中心微弱荧光氛围晕 */}
        <rect x="0" y="0" width={VIEW_W} height={VIEW_H} fill={`url(#${grainId})`} />
        <rect x="146" y="0" width="308" height={VIEW_H} fill={`url(#${bgId})`} />

        {/* 1. 塔科夫同款双层外扩霓虹荧光剪影层（底层宽高斯辉光 + 顶层圆润实心描边与半透内腔） */}
        <g transform={`translate(${BODY_OFFSET_X}, ${BODY_OFFSET_Y})`}>
          {TARKOV_BODY_SLOTS.map((meta) => {
            const isHover = hoverSlot === meta.id;
            const isSelected =
              selectedSlot === meta.id || (meta.id === 'head_tk' && selectedSlot === 'hmd');
            const status = meta.id === 'head_tk' ? effectiveHeadStatus : slotStatuses[meta.id];
            const pal = resolveTarkovPalette(status, isDark, isHover);
            const d = activePaths[meta.id];

            return (
              <g
                key={meta.id}
                data-body-slot={meta.id}
                data-vr-action={interactiveSelect ? 'true' : undefined}
                onPointerDown={
                  onSlotPointerDown && slotStatuses[meta.id]?.bound
                    ? (e) => onSlotPointerDown(meta.id, e)
                    : undefined
                }
                onClick={
                  interactiveSelect
                    ? () => {
                        if (meta.id === 'head_tk' && !headTkStatus?.bound && hmdStatus.bound) {
                          onSelectSlot?.('hmd');
                        } else {
                          onSelectSlot?.(meta.id);
                        }
                      }
                    : undefined
                }
                className={
                  draggingActive
                    ? 'cursor-copy'
                    : interactiveSelect
                      ? 'cursor-pointer'
                      : undefined
                }
              >
                {/* 外层柔和磷光扩散晕 (模拟参考图浓郁绿色霓虹边缘光晕) */}
                {pal.glowOpacity > 0.05 && (
                  <>
                    <path
                      d={d}
                      fill="none"
                      stroke={isSelected ? '#22d3ee' : pal.glowColor}
                      strokeWidth={
                        isGirl
                          ? isHover || isSelected
                            ? 8.2
                            : 6.4
                          : isCat
                            ? isHover || isSelected
                              ? 9.8
                              : 7.8
                            : isHover || isSelected
                              ? 12
                              : 9.5
                      }
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      opacity={pal.glowOpacity * (isSelected ? 0.34 : isGirl ? 0.22 : 0.24)}
                      style={{ filter: isGirl ? 'blur(4px)' : isCat ? 'blur(4.5px)' : 'blur(5px)' }}
                      pointerEvents="none"
                    />
                    <path
                      d={d}
                      fill="none"
                      stroke={isSelected ? '#22d3ee' : pal.glowColor}
                      strokeWidth={
                        isGirl
                          ? isHover || isSelected
                            ? 4.4
                            : 3.4
                          : isCat
                            ? isHover || isSelected
                              ? 5.2
                              : 4.2
                            : isHover || isSelected
                              ? 6.5
                              : 5.2
                      }
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      opacity={pal.glowOpacity * (isSelected ? 0.52 : isGirl ? 0.38 : 0.42)}
                      style={{ filter: isGirl ? 'blur(1.6px)' : isCat ? 'blur(1.8px)' : 'blur(2px)' }}
                      pointerEvents="none"
                    />
                  </>
                )}

                {/* 主解剖块内腔与圆润荧光外轮廓 */}
                <path
                  d={d}
                  fill={pal.limbFill}
                  fillRule="evenodd"
                  stroke={isSelected ? '#67e8f9' : pal.limbStroke}
                  strokeWidth={
                    isGirl
                      ? isHover || isSelected
                        ? 2.4
                        : 1.75
                      : isCat
                        ? isHover || isSelected
                          ? 2.8
                          : 2.25
                        : isHover || isSelected
                          ? 3.4
                          : 2.75
                  }
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  strokeDasharray={pal.dashed && !isHover ? '4 3' : undefined}
                />
              </g>
            );
          })}
        </g>

        {/* 2. 折线引线 + 塔科夫同款小方框 HP 血量（电量）与遥测详情（丢包/信号/FPS）组件 */}
        {HUD_BOXES.map((box) => {
          const isHmd = box.slotId === 'hmd';
          const dropSlotId: TarkovBodySlotId | null = box.slotId === 'hmd' ? null : box.slotId;
          const isHover = dropSlotId !== null && hoverSlot === dropSlotId;
          const isSelected = selectedSlot === box.slotId;
          const st = dropSlotId === null ? hmdStatus : slotStatuses[dropSlotId];
          const pal = resolveTarkovPalette(st, isDark, isHover);
          const customAnchor = isGirl
            ? GIRL_HUD_ANCHORS[box.slotId]
            : isCat
              ? CAT_HUD_ANCHORS[box.slotId]
              : null;
          const leaderPoints = customAnchor ? customAnchor.leaderPoints : box.leaderPoints;
          const anchorDot = customAnchor ? customAnchor.anchorDot : box.anchorDot;

          const pct =
            st?.bound && st.online
              ? st.battery !== null
                ? Math.max(0, Math.min(100, Math.round(st.battery)))
                : 100
              : 0;
          const barMaxW = BOX_W - 12;
          const barFillW = Math.round((barMaxW * pct) / 100);
          const showUnbind = Boolean(
            onUnbindSlot && dropSlotId && st?.bound && st.allowUnbind !== false,
          );

          const hpRightLabel = !st?.bound
            ? draggingActive && !isHmd
              ? '拖入装备'
              : '未装备'
            : !st.online
              ? vrClean
                ? '离线'
                : '0/100'
              : st.battery !== null
                ? vrClean
                  ? `${pct}%${st.charging ? '⚡' : ''}`
                  : `${pct}/100${st.charging ? '⚡' : ''}`
                : st.wiredLabel || '在线';

          const optDot = st?.bound && st.online ? opticalDotColor(st.opticalState) : null;
          const hasLoss =
            st?.bound && st.online && typeof st.lossPercent === 'number' && Number.isFinite(st.lossPercent);
          const hasRssi =
            st?.bound && st.online && typeof st.rssiDbm === 'number' && Number.isFinite(st.rssiDbm) && st.rssiDbm < 0;
          const hasFps =
            st?.bound && st.online && typeof st.fps === 'number' && Number.isFinite(st.fps) && st.fps >= 0;
          const hasRfTriplet = Boolean(hasLoss || hasRssi);

          const lossVal = hasLoss ? Math.max(0, st!.lossPercent!) : null;
          const rssiVal = hasRssi ? Math.round(st!.rssiDbm!) : null;
          const fpsVal = hasFps ? Math.round(st!.fps!) : null;

          const isLongTitle = box.title.length >= 4;
          const badgeOffsetX = isLongTitle ? 57 : box.title.length >= 3 ? 44 : box.title.length === 2 ? 30 : 20;

          // 非 Doorman 在线设备的底部遥测降级展示（光学点亮站数 / 刷新率 / 串流 / 离线）
          const fallbackLeft = (() => {
            if (!st?.bound) return draggingActive && !isHmd ? '松手自动命名' : '';
            if (!st.online) return '离线';
            if (st.detailLeft) return st.detailLeft;
            if (st.opticalState === 'ok') {
              return typeof st.seeingBases === 'number' && st.seeingBases > 0
                ? `点亮 · ${st.seeingBases} 站`
                : '定位正常';
            }
            if (st.opticalState === 'coasting') return '遮挡惯性';
            if (st.opticalState === 'lost') return '丢光 / 休眠';
            if (st.opticalState === 'standby') return '待机 / 丢步';
            return '在线';
          })();

          const fallbackRight = (() => {
            if (!st?.bound) return '';
            if (!st.online) {
              return st.subText && st.subText.length > 4 ? `…${st.subText.slice(-4)}` : st.subText || '';
            }
            if (st.detailRight) return st.detailRight;
            if (fpsVal !== null) return `${fpsVal} fps`;
            return '原装无线';
          })();

          const fallbackLeftColor = (() => {
            if (!st?.bound) return isDark ? 'rgba(161,161,170,0.45)' : 'rgba(113,113,122,0.55)';
            if (!st.online) return isDark ? 'rgba(248,113,113,0.78)' : 'rgba(185,28,28,0.75)';
            if (st.opticalState === 'ok') return isDark ? '#86efac' : '#15803d';
            if (st.opticalState === 'coasting' || st.opticalState === 'standby') {
              return isDark ? '#fcd34d' : '#b45309';
            }
            if (st.opticalState === 'lost') return isDark ? '#fda4af' : '#be123c';
            return isDark ? '#a1a1aa' : '#52525b';
          })();

          const selectedAccent = vrClean ? '#f4f4f5' : '#22d3ee';
          const vrTitleFontSize = isLongTitle ? 11 : 12;
          const vrTitleEndX =
            box.x +
            8 +
            (isLongTitle ? box.title.length * 11 : box.title.length === 2 ? 27 : 15);

          return (
            <g
              key={box.slotId}
              data-body-slot={dropSlotId ?? undefined}
              data-vr-action={interactiveSelect ? 'true' : undefined}
              onPointerDown={
                onSlotPointerDown && dropSlotId && st?.bound
                  ? (e) => onSlotPointerDown(dropSlotId, e)
                  : undefined
              }
              onClick={interactiveSelect ? () => onSelectSlot?.(box.slotId) : undefined}
              className={`group ${interactiveSelect ? 'cursor-pointer' : ''}`}
            >
              {/* 折线引线与锚点圆点 */}
              <polyline
                points={leaderPoints}
                fill="none"
                stroke={
                  isSelected
                    ? selectedAccent
                    : isHover
                      ? pal.limbStroke
                      : st?.bound
                        ? pal.boxBorder
                        : isDark
                          ? 'rgba(255,255,255,0.10)'
                          : 'rgba(15,23,42,0.13)'
                }
                strokeWidth={isSelected || isHover ? 1.75 : 1}
                strokeDasharray={st?.bound || isHover || isSelected ? undefined : '2.5 2.5'}
                pointerEvents="none"
              />
              <circle
                cx={anchorDot[0]}
                cy={anchorDot[1]}
                r={isSelected || isHover ? 3.2 : 2.1}
                fill={isSelected ? selectedAccent : pal.limbStroke}
                pointerEvents="none"
              />

              {/* 塔科夫矩形战术血量框底板 */}
              <rect
                x={box.x}
                y={box.y}
                width={BOX_W}
                height={BOX_H}
                rx={vrClean ? '5' : '4'}
                fill={pal.boxBg}
                stroke={isSelected ? selectedAccent : pal.boxBorder}
                strokeWidth={isSelected ? 1.9 : isHover ? 1.7 : 1}
              />

              {vrClean ? (
                <>
                  {/* VR 精简模式第 1 行：大字部位名 + 清晰状态点 + 大字电量 */}
                  <text
                    x={box.x + 8}
                    y={box.y + 18}
                    fontSize={vrTitleFontSize}
                    fontWeight="700"
                    fill={
                      st?.bound
                        ? isDark
                          ? '#fafafa'
                          : '#18181b'
                        : isDark
                          ? 'rgba(161,161,170,0.65)'
                          : 'rgba(113,113,122,0.75)'
                    }
                    pointerEvents="none"
                  >
                    {box.title}
                  </text>

                  {optDot && (
                    <circle
                      cx={vrTitleEndX + 6}
                      cy={box.y + 13.8}
                      r="2.7"
                      fill={optDot}
                      pointerEvents="none"
                    />
                  )}

                  <text
                    x={box.x + BOX_W - 8}
                    y={box.y + 18}
                    textAnchor="end"
                    fontSize="12"
                    fontFamily="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
                    fontWeight="700"
                    fill={pal.textAccent}
                    pointerEvents="none"
                  >
                    {hpRightLabel}
                  </text>

                  {/* VR 精简模式第 2 行：加粗分段电量条（隐藏 7.6px 射频小字） */}
                  <rect
                    x={box.x + 8}
                    y={box.y + 26.5}
                    width={BOX_W - 16}
                    height="8.5"
                    rx="2"
                    fill={isDark ? 'rgba(0,0,0,0.58)' : 'rgba(15,23,42,0.09)'}
                    stroke={isDark ? 'rgba(255,255,255,0.07)' : 'rgba(15,23,42,0.08)'}
                    strokeWidth="0.7"
                    pointerEvents="none"
                  />
                  {barFillW > 0 && (
                    <rect
                      x={box.x + 8}
                      y={box.y + 26.5}
                      width={Math.round(((BOX_W - 16) * pct) / 100)}
                      height="8.5"
                      rx="2"
                      fill={pal.barFill}
                      pointerEvents="none"
                    />
                  )}
                  {[0.25, 0.5, 0.75].map((tick) => (
                    <line
                      key={tick}
                      x1={box.x + 8 + (BOX_W - 16) * tick}
                      y1={box.y + 26.5}
                      x2={box.x + 8 + (BOX_W - 16) * tick}
                      y2={box.y + 35}
                      stroke={isDark ? 'rgba(10,12,16,0.72)' : 'rgba(255,255,255,0.7)'}
                      strokeWidth="1"
                      pointerEvents="none"
                    />
                  ))}
                </>
              ) : (
                <>
              {/* 第 1 行：部位名称 + 槽位标识 + 光学状态珠 + HP 电量值 */}
              <text
                x={box.x + 6}
                y={box.y + 12.5}
                fontSize={isLongTitle ? '9.5' : '10'}
                fontWeight="700"
                fill={isDark ? '#f4f4f5' : '#18181b'}
                pointerEvents="none"
              >
                {box.title}
              </text>

              {st?.bound && st.badgeText && (
                <text
                  x={box.x + badgeOffsetX}
                  y={box.y + 12}
                  fontSize="8.2"
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
                  fontWeight="600"
                  fill={isDark ? 'rgba(212,212,216,0.74)' : 'rgba(82,82,91,0.84)'}
                  pointerEvents="none"
                >
                  {st.badgeText}
                </text>
              )}

              {optDot && (
                <circle
                  cx={
                    box.x +
                    badgeOffsetX +
                    (st?.badgeText
                      ? st.badgeText.length * (/[\u4e00-\u9fff]/.test(st.badgeText) ? 8.6 : 5.3) + 5
                      : 4)
                  }
                  cy={box.y + 9.2}
                  r="2.1"
                  fill={optDot}
                  pointerEvents="none"
                />
              )}

              <text
                x={box.x + BOX_W - (showUnbind ? 17 : 6)}
                y={box.y + 12.5}
                textAnchor="end"
                fontSize="9"
                fontFamily="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
                fontWeight="700"
                fill={pal.textAccent}
                pointerEvents="none"
              >
                {hpRightLabel}
              </text>

              {/* 已绑定追踪器槽位（仅桌面端）：右上角一键取下小按钮 */}
              {showUnbind && dropSlotId && (
                <g
                  role="button"
                  tabIndex={0}
                  data-vr-action="true"
                  aria-label={`取下${box.title}绑定的设备`}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    onUnbindSlot?.(dropSlotId);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onUnbindSlot?.(dropSlotId);
                    }
                  }}
                  className="cursor-pointer opacity-55 transition-opacity hover:opacity-100"
                >
                  <rect
                    x={box.x + BOX_W - 15}
                    y={box.y + 2.5}
                    width="12"
                    height="12"
                    rx="2.5"
                    fill="transparent"
                  />
                  <path
                    d={`M${box.x + BOX_W - 11.2} ${box.y + 6.3} l4.4 4.4 M${box.x + BOX_W - 6.8} ${box.y + 6.3} l-4.4 4.4`}
                    stroke={isDark ? '#fca5a5' : '#dc2626'}
                    strokeWidth="1.25"
                    strokeLinecap="round"
                  />
                </g>
              )}

              {/* 第 2 行：塔科夫双层分段式 HP 电量血条 */}
              <rect
                x={box.x + 6}
                y={box.y + 17.5}
                width={barMaxW}
                height="6.5"
                rx="1.5"
                fill={isDark ? 'rgba(0,0,0,0.55)' : 'rgba(15,23,42,0.09)'}
                stroke={isDark ? 'rgba(255,255,255,0.07)' : 'rgba(15,23,42,0.08)'}
                strokeWidth="0.7"
                pointerEvents="none"
              />
              {barFillW > 0 && (
                <rect
                  x={box.x + 6}
                  y={box.y + 17.5}
                  width={barFillW}
                  height="6.5"
                  rx="1.5"
                  fill={pal.barFill}
                  pointerEvents="none"
                />
              )}
              {[0.25, 0.5, 0.75].map((tick) => (
                <line
                  key={tick}
                  x1={box.x + 6 + barMaxW * tick}
                  y1={box.y + 17.5}
                  x2={box.x + 6 + barMaxW * tick}
                  y2={box.y + 24}
                  stroke={isDark ? 'rgba(10,12,16,0.65)' : 'rgba(255,255,255,0.7)'}
                  strokeWidth="0.9"
                  pointerEvents="none"
                />
              ))}

              {/* 第 3 行：设备遥测详情（与主界面格式对齐：丢包 X.X% · -XX dBm · XXX fps） */}
              {hasRfTriplet ? (
                <>
                  <text
                    x={box.x + 6}
                    y={box.y + 36.5}
                    fontSize="7.6"
                    fontFamily="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
                    fontWeight="600"
                    fill={
                      lossVal !== null
                        ? lossTextColor(lossVal, isDark)
                        : isDark
                          ? '#71717a'
                          : '#71717a'
                    }
                    pointerEvents="none"
                  >
                    {lossVal !== null ? `丢包 ${lossVal.toFixed(1)}%` : '丢包 --'}
                  </text>
                  <text
                    x={box.x + 76}
                    y={box.y + 36.5}
                    textAnchor="middle"
                    fontSize="7.6"
                    fontFamily="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
                    fontWeight="600"
                    fill={
                      rssiVal !== null
                        ? rssiTextColor(rssiVal, isDark)
                        : isDark
                          ? '#71717a'
                          : '#71717a'
                    }
                    pointerEvents="none"
                  >
                    {rssiVal !== null ? `${rssiVal} dBm` : '-- dBm'}
                  </text>
                  <text
                    x={box.x + BOX_W - 6}
                    y={box.y + 36.5}
                    textAnchor="end"
                    fontSize="7.6"
                    fontFamily="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
                    fontWeight="600"
                    fill={
                      fpsVal !== null && fpsVal === 0
                        ? isDark
                          ? '#fcd34d'
                          : '#b45309'
                        : isDark
                          ? '#d4d4d8'
                          : '#3f3f46'
                    }
                    pointerEvents="none"
                  >
                    {fpsVal !== null ? `${fpsVal} fps` : '-- fps'}
                  </text>
                </>
              ) : (
                <>
                  {fallbackLeft && (
                    <text
                      x={box.x + 6}
                      y={box.y + 36.5}
                      fontSize="7.6"
                      fontFamily="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
                      fontWeight="600"
                      fill={fallbackLeftColor}
                      pointerEvents="none"
                    >
                      {fallbackLeft}
                    </text>
                  )}
                  {fallbackRight && (
                    <text
                      x={box.x + BOX_W - 6}
                      y={box.y + 36.5}
                      textAnchor="end"
                      fontSize="7.6"
                      fontFamily="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
                      fontWeight="600"
                      fill={isDark ? '#d4d4d8' : '#3f3f46'}
                      pointerEvents="none"
                    >
                      {fallbackRight}
                    </text>
                  )}
                </>
              )}
                </>
              )}
            </g>
          );
        })}

        {/* 3. 小人旁极简方形缩略图皮肤切换按钮（点击在经典塔科夫 / 美少女 / 走路小猫之间循环切换） */}
        {showSkinToggle && (
          <g
            role="button"
            tabIndex={0}
            data-vr-action="true"
            data-skin-toggle="true"
            data-active-skin={activeSkin}
            aria-label={nextSkinLabel}
            onClick={(e) => {
              e.stopPropagation();
              handleToggleSkin();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                handleToggleSkin();
              }
            }}
            className="group cursor-pointer outline-none"
          >
            <title>{nextSkinLabel}</title>
            <rect
              x="396"
              y="370"
              width="36"
              height="36"
              rx="8"
              fill={isDark ? 'rgba(20, 24, 29, 0.88)' : 'rgba(255, 255, 255, 0.90)'}
              stroke={isDark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 23, 42, 0.14)'}
              strokeWidth="1.15"
              className="transition-all duration-200 group-hover:stroke-[var(--xjb-accent)]"
            />
            <rect
              x="397.5"
              y="371.5"
              width="33"
              height="33"
              rx="6.8"
              fill="var(--xjb-accent)"
              className="opacity-[0.06] transition-opacity duration-200 group-hover:opacity-[0.16]"
              pointerEvents="none"
            />
            <svg
              x="399"
              y="372"
              width="30"
              height="27"
              viewBox={nextSkin === 'cat' ? '134 86 268 228' : '172 6 190 390'}
              pointerEvents="none"
            >
              {TARKOV_BODY_SLOTS.map((meta) => (
                <path
                  key={meta.id}
                  d={previewPaths[meta.id]}
                  fill={isDark ? 'rgba(38, 255, 71, 0.34)' : 'rgba(22, 163, 74, 0.25)'}
                  fillRule="evenodd"
                  stroke={isDark ? '#4ade80' : '#16a34a'}
                  strokeWidth={nextSkin === 'girl' ? 5.5 : 7.5}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              ))}
            </svg>
            {/* 底部极细三皮肤进度圆点 */}
            {TARKOV_SKIN_ORDER.map((skinKey, idx) => {
              const active = skinKey === activeSkin;
              return (
                <circle
                  key={skinKey}
                  cx={409 + idx * 5}
                  cy="402.5"
                  r={active ? 1.35 : 0.95}
                  fill={
                    active
                      ? 'var(--xjb-accent)'
                      : isDark
                        ? 'rgba(255, 255, 255, 0.24)'
                        : 'rgba(15, 23, 42, 0.22)'
                  }
                  pointerEvents="none"
                />
              );
            })}
          </g>
        )}
      </svg>
    </div>
  );
}
