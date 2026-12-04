import React from 'react';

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

export interface BodySlotMeta {
  id: TarkovBodySlotId;
  /** 自动写入接收器槽位与界面的标准部位短名 */
  shortName: string;
  /** 面板方框显示的部位标题 */
  hudTitle: string;
}

export const TARKOV_BODY_SLOTS: ReadonlyArray<BodySlotMeta> = [
  { id: 'head_tk', shortName: '头', hudTitle: '头 · TK' },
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
  if (trimmed === '头追' || trimmed === '头部') return 'head_tk';
  if (trimmed === '胸部') return 'chest';
  if (trimmed === '腰部' || trimmed === '胯' || trimmed === '胯部') return 'waist';
  if (trimmed === '左脚') return 'left_foot';
  if (trimmed === '右脚') return 'right_foot';
  return null;
}

export interface TarkovSlotStatus {
  bound: boolean;
  online: boolean;
  battery: number | null; // 0..100, null if online device reports no battery
  charging: boolean;
  badgeText: string; // e.g. "S0" or "原装" or "HMD"
  subText?: string;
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
  slotId: TarkovBodySlotId | 'hmd';
  title: string;
  x: number;
  y: number;
  leaderPoints: string;
  anchorDot: [number, number];
}

const BOX_W = 122;
const BOX_H = 38;

/**
 * 严格对齐参考图 3/4 微侧身站姿各关节坐标的左右对称引线布局 (viewBox 536 x 418)
 */
const HUD_BOXES: ReadonlyArray<BoxLayout> = [
  // 左侧 6 栏 (x = 10..132)
  {
    slotId: 'hmd',
    title: '头显',
    x: 10,
    y: 12,
    leaderPoints: '132,31 206,31 247,45',
    anchorDot: [247, 45],
  },
  {
    slotId: 'chest',
    title: '胸',
    x: 10,
    y: 75,
    leaderPoints: '132,94 202,94 244,104',
    anchorDot: [244, 104],
  },
  {
    slotId: 'left_elbow',
    title: '左肘',
    x: 10,
    y: 138,
    leaderPoints: '132,157 182,157 210,126',
    anchorDot: [210, 126],
  },
  {
    slotId: 'left_hand',
    title: '左手',
    x: 10,
    y: 201,
    leaderPoints: '132,220 192,202',
    anchorDot: [192, 202],
  },
  {
    slotId: 'left_knee',
    title: '左膝',
    x: 10,
    y: 264,
    leaderPoints: '132,283 188,283 226,244',
    anchorDot: [226, 244],
  },
  {
    slotId: 'left_foot',
    title: '左足',
    x: 10,
    y: 327,
    leaderPoints: '132,346 184,346 212,352',
    anchorDot: [212, 352],
  },

  // 右侧 6 栏 (x = 404..526)
  {
    slotId: 'head_tk',
    title: '头 · TK',
    x: 404,
    y: 12,
    leaderPoints: '404,31 332,31 284,42',
    anchorDot: [284, 42],
  },
  {
    slotId: 'right_elbow',
    title: '右肘',
    x: 404,
    y: 75,
    leaderPoints: '404,94 352,94 326,120',
    anchorDot: [326, 120],
  },
  {
    slotId: 'right_hand',
    title: '右手',
    x: 404,
    y: 138,
    leaderPoints: '404,157 368,157 341,196',
    anchorDot: [341, 196],
  },
  {
    slotId: 'waist',
    title: '腰',
    x: 404,
    y: 201,
    leaderPoints: '404,220 356,236 286,164',
    anchorDot: [286, 164],
  },
  {
    slotId: 'right_knee',
    title: '右膝',
    x: 404,
    y: 264,
    leaderPoints: '404,283 346,283 302,248',
    anchorDot: [302, 248],
  },
  {
    slotId: 'right_foot',
    title: '右足',
    x: 404,
    y: 327,
    leaderPoints: '404,346 352,346 315,352',
    anchorDot: [315, 352],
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

export function TarkovBodyHud({
  isDark,
  hmdStatus,
  slotStatuses,
  draggingActive,
  hoverSlot,
  onUnbindSlot,
}: {
  isDark: boolean;
  hmdStatus: TarkovSlotStatus;
  slotStatuses: Partial<Record<TarkovBodySlotId, TarkovSlotStatus>>;
  draggingActive: boolean;
  hoverSlot: TarkovBodySlotId | null;
  onUnbindSlot: (slotId: TarkovBodySlotId) => void;
}) {
  const uid = React.useId().replace(/:/g, '');
  const bgId = `eft-bg-${uid}`;
  const grainId = `eft-grain-${uid}`;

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

  return (
    <div
      className={`relative flex min-h-[360px] flex-1 items-center justify-center overflow-hidden rounded-2xl ring-1 ring-inset select-none ${
        isDark
          ? 'bg-[#171a1d] ring-white/[0.08]'
          : 'bg-zinc-100/90 ring-zinc-900/[0.08]'
      }`}
    >
      <svg
        viewBox="0 0 536 396"
        className="h-full max-h-[430px] w-full"
        role="img"
        aria-label="塔科夫战术躯体电量状态面板"
      >
        <defs>
          <radialGradient id={bgId} cx="50%" cy="48%" r="52%">
            <stop
              offset="0%"
              stopColor={isDark ? 'rgba(34, 197, 94, 0.065)' : 'rgba(22, 163, 74, 0.05)'}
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
        <rect x="0" y="0" width="536" height="396" fill={`url(#${grainId})`} />
        <rect x="120" y="0" width="296" height="396" fill={`url(#${bgId})`} />

        {/* 1. 塔科夫同款双层外扩霓虹荧光剪影层（底层宽高斯辉光 + 顶层圆润实心描边与半透内腔） */}
        {TARKOV_BODY_SLOTS.map((meta) => {
          const isHover = hoverSlot === meta.id;
          const status = meta.id === 'head_tk' ? effectiveHeadStatus : slotStatuses[meta.id];
          const pal = resolveTarkovPalette(status, isDark, isHover);
          const d = LIMB_PATHS[meta.id];

          return (
            <g
              key={meta.id}
              data-body-slot={meta.id}
              className={draggingActive ? 'cursor-copy' : undefined}
            >
              {/* 外层柔和磷光扩散晕 (模拟参考图浓郁绿色霓虹边缘光晕) */}
              {pal.glowOpacity > 0.05 && (
                <>
                  <path
                    d={d}
                    fill="none"
                    stroke={pal.glowColor}
                    strokeWidth={isHover ? 12 : 9.5}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    opacity={pal.glowOpacity * 0.24}
                    style={{ filter: 'blur(5px)' }}
                    pointerEvents="none"
                  />
                  <path
                    d={d}
                    fill="none"
                    stroke={pal.glowColor}
                    strokeWidth={isHover ? 6.5 : 5.2}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    opacity={pal.glowOpacity * 0.42}
                    style={{ filter: 'blur(2px)' }}
                    pointerEvents="none"
                  />
                </>
              )}

              {/* 主解剖块内腔与圆润荧光外轮廓 */}
              <path
                d={d}
                fill={pal.limbFill}
                stroke={pal.limbStroke}
                strokeWidth={isHover ? 3.4 : 2.75}
                strokeLinejoin="round"
                strokeLinecap="round"
                strokeDasharray={pal.dashed && !isHover ? '4 3' : undefined}
              />
            </g>
          );
        })}

        {/* 2. 折线引线 + 塔科夫同款小方框 HP 血量（电量）组件 */}
        {HUD_BOXES.map((box) => {
          const isHmd = box.slotId === 'hmd';
          const dropSlotId: TarkovBodySlotId | null = box.slotId === 'hmd' ? null : box.slotId;
          const isHover = dropSlotId !== null && hoverSlot === dropSlotId;
          const st = dropSlotId === null ? hmdStatus : slotStatuses[dropSlotId];
          const pal = resolveTarkovPalette(st, isDark, isHover);

          const pct =
            st?.bound && st.online
              ? st.battery !== null
                ? Math.max(0, Math.min(100, Math.round(st.battery)))
                : 100
              : 0;
          const barMaxW = BOX_W - 12;
          const barFillW = Math.round((barMaxW * pct) / 100);

          const hpRightLabel = !st?.bound
            ? draggingActive && !isHmd
              ? '拖入绑定'
              : '未装备'
            : !st.online
              ? '0/100'
              : st.battery !== null
                ? `${pct}/100${st.charging ? '⚡' : ''}`
                : '在线';

          return (
            <g key={box.slotId} data-body-slot={dropSlotId ?? undefined} className="group">
              {/* 折线引线与锚点圆点 */}
              <polyline
                points={box.leaderPoints}
                fill="none"
                stroke={
                  isHover
                    ? pal.limbStroke
                    : st?.bound
                      ? pal.boxBorder
                      : isDark
                        ? 'rgba(255,255,255,0.10)'
                        : 'rgba(15,23,42,0.13)'
                }
                strokeWidth={isHover ? 1.6 : 1}
                strokeDasharray={st?.bound || isHover ? undefined : '2.5 2.5'}
                pointerEvents="none"
              />
              <circle
                cx={box.anchorDot[0]}
                cy={box.anchorDot[1]}
                r={isHover ? 3 : 2}
                fill={pal.limbStroke}
                pointerEvents="none"
              />

              {/* 塔科夫矩形战术血量框底板 */}
              <rect
                x={box.x}
                y={box.y}
                width={BOX_W}
                height={BOX_H}
                rx="4"
                fill={pal.boxBg}
                stroke={pal.boxBorder}
                strokeWidth={isHover ? 1.8 : 1}
              />

              {/* 顶部信息行：部位名称 + 槽位标识 + HP 电量值 */}
              <text
                x={box.x + 6}
                y={box.y + 14.5}
                fontSize="11"
                fontWeight="700"
                fill={isDark ? '#f4f4f5' : '#18181b'}
                pointerEvents="none"
              >
                {box.title}
              </text>

              {st?.bound && st.badgeText && (
                <text
                  x={
                    box.x +
                    (box.title.length >= 3 ? 50 : box.title.length === 2 ? 34 : 22)
                  }
                  y={box.y + 14}
                  fontSize="9.5"
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
                  fontWeight="600"
                  fill={isDark ? 'rgba(212,212,216,0.72)' : 'rgba(82,82,91,0.82)'}
                  pointerEvents="none"
                >
                  {st.badgeText}
                </text>
              )}

              <text
                x={box.x + BOX_W - (dropSlotId && st?.bound ? 18 : 6)}
                y={box.y + 14.5}
                textAnchor="end"
                fontSize="10"
                fontFamily="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
                fontWeight="700"
                fill={pal.textAccent}
                pointerEvents="none"
              >
                {hpRightLabel}
              </text>

              {/* 已绑定追踪器槽位：右上角一键取下小按钮 */}
              {dropSlotId && st?.bound && (
                <g
                  role="button"
                  tabIndex={0}
                  aria-label={`取下${box.title}绑定的设备`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onUnbindSlot(dropSlotId);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onUnbindSlot(dropSlotId);
                    }
                  }}
                  className="cursor-pointer opacity-55 transition-opacity hover:opacity-100"
                >
                  <rect
                    x={box.x + BOX_W - 16}
                    y={box.y + 3}
                    width="13"
                    height="13"
                    rx="2.5"
                    fill="transparent"
                  />
                  <path
                    d={`M${box.x + BOX_W - 12} ${box.y + 7} l5 5 M${box.x + BOX_W - 7} ${box.y + 7} l-5 5`}
                    stroke={isDark ? '#fca5a5' : '#dc2626'}
                    strokeWidth="1.3"
                    strokeLinecap="round"
                  />
                </g>
              )}

              {/* 底部塔科夫双层分段式 HP 电量血条 */}
              <rect
                x={box.x + 6}
                y={box.y + 22}
                width={barMaxW}
                height="9"
                rx="1.5"
                fill={isDark ? 'rgba(0,0,0,0.55)' : 'rgba(15,23,42,0.09)'}
                stroke={isDark ? 'rgba(255,255,255,0.07)' : 'rgba(15,23,42,0.08)'}
                strokeWidth="0.75"
                pointerEvents="none"
              />
              {barFillW > 0 && (
                <rect
                  x={box.x + 6}
                  y={box.y + 22}
                  width={barFillW}
                  height="9"
                  rx="1.5"
                  fill={pal.barFill}
                  pointerEvents="none"
                />
              )}
              {[0.25, 0.5, 0.75].map((tick) => (
                <line
                  key={tick}
                  x1={box.x + 6 + barMaxW * tick}
                  y1={box.y + 22}
                  x2={box.x + 6 + barMaxW * tick}
                  y2={box.y + 31}
                  stroke={isDark ? 'rgba(10,12,16,0.65)' : 'rgba(255,255,255,0.7)'}
                  strokeWidth="1"
                  pointerEvents="none"
                />
              ))}
            </g>
          );
        })}

      </svg>
    </div>
  );
}
