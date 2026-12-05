import type { TelemetryHmd, TelemetryState } from './types';

export interface RoomRenderOptions {
  showCones: boolean;
  showRays: boolean;
  showTrails: boolean;
  isDark: boolean;
  accentRgb?: [number, number, number] | null;
  baseNames?: Record<string, string>;
}

type V3 = [number, number, number];
type Quat = [number, number, number, number]; // [w, x, y, z]
type RGB = [number, number, number];

interface LabelRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

type PlaceLabelFn = (
  rawX: number,
  rawBaselineY: number,
  width: number,
  preferDir?: -1 | 1,
) => { x: number; y: number };

interface CameraFrame {
  ex: number;
  ey: number;
  ez: number;
  fx: number;
  fy: number;
  fz: number;
  rx: number;
  ry: number;
  rz: number;
  ux: number;
  uy: number;
  uz: number;
  w: number;
  h: number;
  focal: number;
}

const NEAR_Z = 0.08;
const DEG2RAD = Math.PI / 180;

function normalizeQuat(q: Quat | undefined): Quat {
  if (!q || q.length !== 4) return [1, 0, 0, 0];
  const n = Math.hypot(q[0], q[1], q[2], q[3]);
  if (n < 1e-6) return [1, 0, 0, 0];
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
}

function rotateByQuat(q: Quat, v: V3): V3 {
  const [w, x, y, z] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

function add3(a: V3, b: V3): V3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function rgba(rgb: RGB, alpha: number): string {
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha.toFixed(4)})`;
}

function rgbCss(rgb: RGB): string {
  return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
}

function wrapPi(angle: number): number {
  let a = angle;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

/** Local unit ray pointing down base station -Z at horizontal azimuth az and vertical elevation el */
function localOpticalDir(az: number, el: number): V3 {
  const ce = Math.cos(el);
  return [ce * Math.sin(az), Math.sin(el), -ce * Math.cos(az)];
}

/** Sutherland-Hodgman polygon clipping in camera space against z >= NEAR_Z */
function clipPolyNear(pts: V3[]): V3[] {
  const out: V3[] = [];
  const n = pts.length;
  if (n < 3) return out;
  let prev = pts[n - 1];
  let prevIn = prev[2] >= NEAR_Z;
  for (let i = 0; i < n; i++) {
    const cur = pts[i];
    const curIn = cur[2] >= NEAR_Z;
    if (curIn !== prevIn) {
      const denom = cur[2] - prev[2];
      const t = Math.abs(denom) > 1e-8 ? (NEAR_Z - prev[2]) / denom : 0;
      out.push([
        prev[0] + t * (cur[0] - prev[0]),
        prev[1] + t * (cur[1] - prev[1]),
        NEAR_Z,
      ]);
    }
    if (curIn) {
      out.push(cur);
    }
    prev = cur;
    prevIn = curIn;
  }
  return out;
}

/**
 * Solve elevation interval [elA, elB] inside [-halfV, +halfV] where a ray at azimuth `az`
 * intersects the floor plane y = floorY within `reach` meters (valid for any 3D base quaternion,
 * including tilted or upside-down mounts).
 */
function floorElevationSpan(
  q: Quat,
  az: number,
  halfV: number,
  heightAboveFloor: number,
  reach: number,
): [number, number] | null {
  if (heightAboveFloor <= 0.02 || reach <= heightAboveFloor) return null;
  const hWorld = rotateByQuat(q, [Math.sin(az), 0, -Math.cos(az)]);
  const yWorld = rotateByQuat(q, [0, 1, 0]);
  const A = hWorld[1];
  const B = yWorld[1];
  const targetDy = -heightAboveFloor / reach;
  const M = Math.hypot(A, B);

  const evalDy = (el: number) => A * Math.cos(el) + B * Math.sin(el);
  const splits: number[] = [-halfV, halfV];

  if (M > 1e-6 && Math.abs(targetDy) <= M) {
    const phi = Math.atan2(B, A);
    const alpha = Math.acos(Math.max(-1, Math.min(1, targetDy / M)));
    const r1 = wrapPi(phi + alpha);
    const r2 = wrapPi(phi - alpha);
    if (r1 > -halfV + 1e-5 && r1 < halfV - 1e-5) splits.push(r1);
    if (r2 > -halfV + 1e-5 && r2 < halfV - 1e-5 && Math.abs(r2 - r1) > 1e-5) splits.push(r2);
  }

  splits.sort((u, v) => u - v);

  let elMin = Infinity;
  let elMax = -Infinity;
  for (let i = 0; i < splits.length - 1; i++) {
    const mid = (splits[i] + splits[i + 1]) * 0.5;
    if (evalDy(mid) <= targetDy + 1e-6) {
      if (splits[i] < elMin) elMin = splits[i];
      if (splits[i + 1] > elMax) elMax = splits[i + 1];
    }
  }

  if (!Number.isFinite(elMin) || !Number.isFinite(elMax)) return null;
  return [elMin, elMax];
}

export class HolographicRoomRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private onInvalidate?: () => void;
  private ro: ResizeObserver | null = null;

  // Standard right-handed Y-up orbit camera (matches SteamVR & openhouse-viewer)
  private yaw = 0.58;
  private pitch = 0.52;
  private distance = 6.2;
  private target: V3 = [0, 0.9, 0];
  private hasAutoFramed = false;

  private dragMode: 'none' | 'orbit' | 'pan' = 'none';
  private lastX = 0;
  private lastY = 0;
  private lastState: TelemetryState | null = null;
  private trailMap = new Map<string, Array<V3>>();

  constructor(canvas: HTMLCanvasElement, onInvalidate?: () => void) {
    this.canvas = canvas;
    this.onInvalidate = onInvalidate;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D context unavailable');
    this.ctx = ctx;

    this.resize();
    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const cr = entry.contentRect;
          if (this.resize(cr.width, cr.height)) {
            this.onInvalidate?.();
          }
        }
      });
      this.ro.observe(canvas);
    }

    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('contextmenu', this.onContextMenu);
    canvas.addEventListener('dblclick', this.onDoubleClick);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
  }

  public dispose(): void {
    this.ro?.disconnect();
    this.ro = null;
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);
    this.canvas.removeEventListener('dblclick', this.onDoubleClick);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('wheel', this.onWheel);
  }

  private onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
  };

  private onPointerDown = (e: PointerEvent): void => {
    this.dragMode = e.button === 2 ? 'pan' : 'orbit';
    this.lastX = e.clientX;
    this.lastY = e.clientY;
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (this.dragMode === 'none') return;
    const dx = e.clientX - this.lastX;
    const dy = e.clientY - this.lastY;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    if (dx === 0 && dy === 0) return;

    if (this.dragMode === 'orbit') {
      this.yaw -= dx * 0.008;
      this.pitch = Math.max(-1.35, Math.min(1.48, this.pitch + dy * 0.008));
    } else if (this.dragMode === 'pan') {
      const k = this.distance * 0.0016;
      this.target[0] -= Math.cos(this.yaw) * dx * k;
      this.target[2] += Math.sin(this.yaw) * dx * k;
      this.target[1] += dy * k;
    }
    this.onInvalidate?.();
  };

  private onPointerUp = (): void => {
    this.dragMode = 'none';
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const factor = e.deltaY > 0 ? 1.12 : 0.89;
    this.distance = Math.max(0.8, Math.min(45.0, this.distance * factor));
    this.onInvalidate?.();
  };

  private onDoubleClick = (): void => {
    if (!this.autoFrame(this.lastState)) {
      this.yaw = 0.58;
      this.pitch = 0.52;
      this.distance = 6.2;
      this.target = [0, 0.9, 0];
    }
    this.onInvalidate?.();
  };

  private autoFrame(s: TelemetryState | null): boolean {
    if (!s) return false;
    const lo: V3 = [1e9, 1e9, 1e9];
    const hi: V3 = [-1e9, -1e9, -1e9];
    let n = 0;
    const take = (p: V3) => {
      for (let k = 0; k < 3; k++) {
        if (p[k] < lo[k]) lo[k] = p[k];
        if (p[k] > hi[k]) hi[k] = p[k];
      }
      n++;
    };
    for (const b of s.bases) if (b.placed) take(b.p);
    if (s.hmd && s.hmd.connected && s.hmd.valid) take(s.hmd.p);
    if (s.externalDevices) {
      for (const ed of s.externalDevices) {
        if (ed.connected && ed.valid) take(ed.p);
      }
    }
    for (const d of s.devices) if (d.valid && d.connected) take(d.p);
    if (n === 0) return false;
    this.target = [(lo[0] + hi[0]) * 0.5, (lo[1] + hi[1]) * 0.5, (lo[2] + hi[2]) * 0.5];
    const span = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 3.0);
    this.distance = Math.max(3.5, Math.min(24.0, span * 1.55));
    return true;
  }

  public resize(cssWidth?: number, cssHeight?: number): boolean {
    const dpr = window.devicePixelRatio || 1;
    let width = cssWidth;
    let height = cssHeight;
    if (width === undefined || height === undefined) {
      const rect = this.canvas.getBoundingClientRect();
      width = rect.width;
      height = rect.height;
    }
    if (width > 0 && height > 0) {
      const w = Math.round(width * dpr);
      const h = Math.round(height * dpr);
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
        return true;
      }
    }
    return false;
  }

  /**
   * Build exact right-handed Y-up perspective LookAt camera basis (identical to openhouse-viewer/views.cpp).
   * Camera Up unit vector u = cross(r, f) has u.y = +cos(pitch) > 0.
   */
  private buildCamera(w: number, h: number): CameraFrame {
    const cy = Math.cos(this.yaw);
    const sy = Math.sin(this.yaw);
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);

    const ex = this.target[0] + this.distance * cp * sy;
    const ey = this.target[1] + this.distance * sp;
    const ez = this.target[2] + this.distance * cp * cy;

    // Forward unit vector (eye -> target)
    let fx = this.target[0] - ex;
    let fy = this.target[1] - ey;
    let fz = this.target[2] - ez;
    const fn = Math.hypot(fx, fy, fz) || 1;
    fx /= fn;
    fy /= fn;
    fz /= fn;

    // Right unit vector (cross(f, worldUp(0,1,0)) normalized)
    let rx = -fz;
    let rz = fx;
    const rn = Math.hypot(rx, rz) || 1;
    rx /= rn;
    rz /= rn;
    const ry = 0;

    // Camera Up unit vector (cross(r, f) -> u.y = +cos(pitch) > 0!)
    const ux = ry * fz - rz * fy;
    const uy = rz * fx - rx * fz;
    const uz = rx * fy - ry * fx;

    return {
      ex,
      ey,
      ez,
      fx,
      fy,
      fz,
      rx,
      ry,
      rz,
      ux,
      uy,
      uz,
      w,
      h,
      focal: Math.min(w, h) * 1.05,
    };
  }

  private worldToCamera(p: V3, cam: CameraFrame): V3 {
    const dx = p[0] - cam.ex;
    const dy = p[1] - cam.ey;
    const dz = p[2] - cam.ez;
    return [
      dx * cam.rx + dy * cam.ry + dz * cam.rz,
      dx * cam.ux + dy * cam.uy + dz * cam.uz,
      dx * cam.fx + dy * cam.fy + dz * cam.fz,
    ];
  }

  private projectCam(c: V3, cam: CameraFrame): { sx: number; sy: number; z: number } {
    return {
      sx: cam.w * 0.5 + (cam.focal * c[0]) / c[2],
      sy: cam.h * 0.5 - (cam.focal * c[1]) / c[2],
      z: c[2],
    };
  }

  /**
   * Exact right-handed Y-up perspective LookAt camera (identical to openhouse-viewer/views.cpp).
   * Returns null when point is behind camera near plane.
   */
  private project(p: V3, cam: CameraFrame): { sx: number; sy: number; z: number } | null {
    const c = this.worldToCamera(p, cam);
    if (c[2] < NEAR_Z) return null;
    return this.projectCam(c, cam);
  }

  /** Clip a 3D line segment cleanly against camera near plane z = NEAR_Z before projecting */
  private drawLine3(a: V3, b: V3, cam: CameraFrame): void {
    let ca = this.worldToCamera(a, cam);
    let cb = this.worldToCamera(b, cam);
    if (ca[2] < NEAR_Z && cb[2] < NEAR_Z) return;

    if (ca[2] < NEAR_Z) {
      const t = (NEAR_Z - ca[2]) / (cb[2] - ca[2]);
      ca = [ca[0] + t * (cb[0] - ca[0]), ca[1] + t * (cb[1] - ca[1]), NEAR_Z];
    } else if (cb[2] < NEAR_Z) {
      const t = (NEAR_Z - ca[2]) / (cb[2] - ca[2]);
      cb = [ca[0] + t * (cb[0] - ca[0]), ca[1] + t * (cb[1] - ca[1]), NEAR_Z];
    }

    const pa = this.projectCam(ca, cam);
    const pb = this.projectCam(cb, cam);
    this.ctx.beginPath();
    this.ctx.moveTo(pa.sx, pa.sy);
    this.ctx.lineTo(pb.sx, pb.sy);
    this.ctx.stroke();
  }

  /** Stroke a 3D polyline (open or closed) with exact near-plane segment clipping */
  private drawPolyline3(pts: V3[], cam: CameraFrame, closed = false): void {
    const n = pts.length;
    if (n < 2) return;
    const segCount = closed ? n : n - 1;
    const camPts = pts.map((p) => this.worldToCamera(p, cam));

    this.ctx.beginPath();
    let penDown = false;
    let drewAny = false;

    for (let i = 0; i < segCount; i++) {
      const a0 = camPts[i];
      const b0 = camPts[(i + 1) % n];
      const aIn = a0[2] >= NEAR_Z;
      const bIn = b0[2] >= NEAR_Z;
      if (!aIn && !bIn) {
        penDown = false;
        continue;
      }

      let ca = a0;
      let cb = b0;
      if (!aIn) {
        const t = (NEAR_Z - a0[2]) / (b0[2] - a0[2]);
        ca = [a0[0] + t * (b0[0] - a0[0]), a0[1] + t * (b0[1] - a0[1]), NEAR_Z];
        penDown = false;
      } else if (!bIn) {
        const t = (NEAR_Z - a0[2]) / (b0[2] - a0[2]);
        cb = [a0[0] + t * (b0[0] - a0[0]), a0[1] + t * (b0[1] - a0[1]), NEAR_Z];
      }

      const pa = this.projectCam(ca, cam);
      const pb = this.projectCam(cb, cam);
      if (!penDown) {
        this.ctx.moveTo(pa.sx, pa.sy);
      }
      this.ctx.lineTo(pb.sx, pb.sy);
      penDown = bIn;
      drewAny = true;
    }

    if (drewAny) {
      this.ctx.stroke();
    }
  }

  /** Fill a 3D polygon cleanly clipped against camera near plane z = NEAR_Z */
  private fillPoly3(worldPts: V3[], cam: CameraFrame): void {
    if (worldPts.length < 3) return;
    const clipped = clipPolyNear(worldPts.map((p) => this.worldToCamera(p, cam)));
    if (clipped.length < 3) return;

    this.ctx.beginPath();
    const p0 = this.projectCam(clipped[0], cam);
    this.ctx.moveTo(p0.sx, p0.sy);
    for (let i = 1; i < clipped.length; i++) {
      const pi = this.projectCam(clipped[i], cam);
      this.ctx.lineTo(pi.sx, pi.sy);
    }
    this.ctx.closePath();
    this.ctx.fill();
  }

  /** Render real static optical FOV coverage volume & floor footprint for a placed base station */
  private drawBaseOpticalFov(
    tip: V3,
    q: Quat,
    lh2: boolean,
    seen: boolean,
    floorY: number,
    rgb: RGB,
    dark: boolean,
    dpr: number,
    cam: CameraFrame,
  ): void {
    const ctx = this.ctx;
    // Lighthouse 2.0: 150° H (±75°), 48° center half-V with elliptical curved-window taper, reach 3.6m
    // Lighthouse 1.0: 120° H (±60°), 55° center half-V with gentle rounded-corner taper, reach 3.2m
    const halfH = (lh2 ? 75 : 60) * DEG2RAD;
    const halfV = (lh2 ? 48 : 55) * DEG2RAD;
    const reach = lh2 ? 3.6 : 3.2;
    const segH = 10;
    const segV = 4;
    const dim = seen ? 1 : 0.55;
    const ceilY = Math.max(tip[1] + 0.35, floorY + 2.55);

    const elLimit = (az: number): number => {
      const u = az / halfH;
      const factor = lh2
        ? Math.sqrt(Math.max(0.28, 1 - 0.65 * u * u))
        : Math.sqrt(Math.max(0.45, 1 - 0.4 * u * u));
      return halfV * factor;
    };

    const castRay = (az: number, el: number): V3 => {
      const d = rotateByQuat(q, localOpticalDir(az, el));
      let t = reach;
      if (d[1] < -1e-4 && tip[1] > floorY) {
        const tFloor = (floorY - tip[1]) / d[1];
        if (tFloor > 0 && tFloor < t) {
          t = tFloor;
        }
      } else if (d[1] > 1e-4 && tip[1] < ceilY) {
        const tCeil = (ceilY - tip[1]) / d[1];
        if (tCeil > 0 && tCeil < t) {
          t = tCeil;
        }
      }
      return [tip[0] + d[0] * t, tip[1] + d[1] * t, tip[2] + d[2] * t];
    };

    // Sample upper (+elLimit(az)) and lower (-elLimit(az)) horizontal arcs from front glass center (tip)
    const upperArc: V3[] = [];
    const lowerArc: V3[] = [];
    for (let i = 0; i <= segH; i++) {
      const az = -halfH + (2 * halfH * i) / segH;
      const vLim = elLimit(az);
      upperArc.push(castRay(az, vLim));
      lowerArc.push(castRay(az, -vLim));
    }

    // Sample left (-halfH) and right (+halfH) vertical boundary arcs matching edge elLimit
    const leftArc: V3[] = [];
    const rightArc: V3[] = [];
    const edgeHalfV = elLimit(halfH);
    for (let j = 0; j <= segV; j++) {
      const el = -edgeHalfV + (2 * edgeHalfV * j) / segV;
      leftArc.push(castRay(-halfH, el));
      rightArc.push(castRay(halfH, el));
    }

    // 1. Floor illumination footprint polygon on y = floorY (1:1 with elLimit(az) taper)
    const heightAboveFloor = tip[1] - floorY;
    if (heightAboveFloor > 0.02) {
      const floorSegs = 12;
      const edgeA: V3[] = [];
      const edgeB: V3[] = [];
      const floorPointAt = (az: number, el: number): V3 => {
        const d = rotateByQuat(q, localOpticalDir(az, el));
        const t = d[1] < -1e-4 ? Math.min(reach, heightAboveFloor / -d[1]) : reach;
        return [tip[0] + d[0] * t, floorY, tip[2] + d[2] * t];
      };

      for (let i = 0; i <= floorSegs; i++) {
        const az = -halfH + (2 * halfH * i) / floorSegs;
        const span = floorElevationSpan(q, az, elLimit(az), heightAboveFloor, reach);
        if (!span) continue;
        edgeA.push(floorPointAt(az, span[0]));
        edgeB.push(floorPointAt(az, span[1]));
      }

      if (edgeA.length >= 2) {
        const floorPoly: V3[] = [...edgeA];
        for (let i = edgeB.length - 1; i >= 0; i--) {
          floorPoly.push(edgeB[i]);
        }
        ctx.fillStyle = rgba(rgb, (dark ? 0.095 : 0.085) * dim);
        this.fillPoly3(floorPoly, cam);

        ctx.lineWidth = 1.0 * dpr;
        ctx.strokeStyle = rgba(rgb, (dark ? 0.48 : 0.44) * dim);
        this.drawPolyline3(floorPoly, cam, true);
      }
    }

    // 2. Translucent side faces (top arc fan, bottom arc fan, left & right side fans)
    ctx.fillStyle = rgba(rgb, (dark ? 0.055 : 0.05) * dim);
    this.fillPoly3([tip, ...upperArc], cam);
    this.fillPoly3([tip, ...lowerArc], cam);
    this.fillPoly3([tip, ...leftArc], cam);
    this.fillPoly3([tip, ...rightArc], cam);

    // 3. Crisp thin outer boundary rays (4 corner edges + top/bottom boundary arcs + side arcs)
    ctx.lineWidth = 1.0 * dpr;
    ctx.strokeStyle = rgba(rgb, (dark ? 0.42 : 0.38) * dim);
    this.drawLine3(tip, upperArc[0], cam);
    this.drawLine3(tip, upperArc[segH], cam);
    this.drawLine3(tip, lowerArc[0], cam);
    this.drawLine3(tip, lowerArc[segH], cam);
    this.drawPolyline3(upperArc, cam, false);
    this.drawPolyline3(lowerArc, cam, false);

    ctx.strokeStyle = rgba(rgb, (dark ? 0.28 : 0.24) * dim);
    this.drawPolyline3(leftArc, cam, false);
    this.drawPolyline3(rightArc, cam, false);
  }

  /** Render 3D wireframe HMD visor (~17x9x9cm) + ~45cm forward (-Z) gaze cone & ray */
  private drawHmdVisor(
    hmd: TelemetryHmd,
    floorY: number,
    dark: boolean,
    dpr: number,
    cam: CameraFrame,
    placeLabel: PlaceLabelFn,
  ): void {
    const ctx = this.ctx;
    const pos: V3 = hmd.p;
    const q = normalizeQuat(hmd.q);
    const rgb: RGB = dark ? [56, 189, 248] : [2, 132, 199];

    // 1. Height reference drop line to floor
    ctx.lineWidth = 1.0 * dpr;
    ctx.strokeStyle = rgba(rgb, dark ? 0.26 : 0.28);
    ctx.setLineDash([3 * dpr, 3 * dpr]);
    this.drawLine3(pos, [pos[0], floorY, pos[2]], cam);
    ctx.setLineDash([]);

    const floorPt = this.project([pos[0], floorY, pos[2]], cam);
    if (floorPt) {
      const fs = 3.6 * dpr;
      ctx.fillStyle = rgba(rgb, dark ? 0.42 : 0.38);
      ctx.fillRect(floorPt.sx - fs * 0.5, floorPt.sy - fs * 0.5, fs, fs);
    }

    // 2. Visor geometry: width 17cm (±0.085), height 9cm (±0.045), depth 9cm (-0.055..+0.035)
    const hw = 0.085;
    const hh = 0.045;
    const bw = 0.078;
    const bh = 0.041;
    const zFront = -0.055;
    const zBack = 0.035;

    const frontOuter: V3[] = [
      add3(pos, rotateByQuat(q, [-hw, -hh, zFront])),
      add3(pos, rotateByQuat(q, [hw, -hh, zFront])),
      add3(pos, rotateByQuat(q, [hw, hh, zFront])),
      add3(pos, rotateByQuat(q, [-hw, hh, zFront])),
    ];

    // 7-point front visor faceplate with subtle nose-bridge arch along bottom edge
    const frontVisorPoly: V3[] = [
      frontOuter[3], // top-left
      frontOuter[2], // top-right
      frontOuter[1], // bottom-right
      add3(pos, rotateByQuat(q, [0.02, -hh, zFront])),
      add3(pos, rotateByQuat(q, [0, -hh + 0.015, zFront])),
      add3(pos, rotateByQuat(q, [-0.02, -hh, zFront])),
      frontOuter[0], // bottom-left
    ];

    const backCorners: V3[] = [
      add3(pos, rotateByQuat(q, [-bw, -bh, zBack])),
      add3(pos, rotateByQuat(q, [bw, -bh, zBack])),
      add3(pos, rotateByQuat(q, [bw, bh, zBack])),
      add3(pos, rotateByQuat(q, [-bw, bh, zBack])),
    ];

    // 3. Translucent forward (-Z) gaze frustum & ray (~45cm ahead)
    const zGaze = -0.45;
    const gw = 0.145;
    const gh = 0.088;
    const gazeCorners: V3[] = [
      add3(pos, rotateByQuat(q, [-gw, -gh, zGaze])),
      add3(pos, rotateByQuat(q, [gw, -gh, zGaze])),
      add3(pos, rotateByQuat(q, [gw, gh, zGaze])),
      add3(pos, rotateByQuat(q, [-gw, gh, zGaze])),
    ];

    ctx.fillStyle = rgba(rgb, dark ? 0.065 : 0.055);
    for (let i = 0; i < 4; i++) {
      const next = (i + 1) % 4;
      this.fillPoly3([frontOuter[i], frontOuter[next], gazeCorners[next], gazeCorners[i]], cam);
    }

    ctx.lineWidth = 1.0 * dpr;
    ctx.strokeStyle = rgba(rgb, dark ? 0.34 : 0.3);
    for (let i = 0; i < 4; i++) {
      this.drawLine3(frontOuter[i], gazeCorners[i], cam);
    }
    ctx.strokeStyle = rgba(rgb, dark ? 0.24 : 0.22);
    this.drawPolyline3(gazeCorners, cam, true);

    const visorCenter = add3(pos, rotateByQuat(q, [0, 0, zFront]));
    const gazeTip = add3(pos, rotateByQuat(q, [0, 0, zGaze]));
    ctx.lineWidth = 1.5 * dpr;
    ctx.strokeStyle = rgba(rgb, dark ? 0.82 : 0.76);
    this.drawLine3(visorCenter, gazeTip, cam);

    const tipPt = this.project(gazeTip, cam);
    if (tipPt) {
      ctx.beginPath();
      ctx.arc(tipPt.sx, tipPt.sy, 2.4 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = rgba(rgb, dark ? 0.88 : 0.82);
      ctx.fill();
    }

    // 4. Visor rear housing + side struts + luminous front visor face
    ctx.fillStyle = dark ? 'rgba(24, 24, 27, 0.56)' : 'rgba(228, 228, 231, 0.58)';
    this.fillPoly3(backCorners, cam);

    ctx.lineWidth = 1.2 * dpr;
    ctx.strokeStyle = rgba(rgb, dark ? 0.62 : 0.58);
    this.drawPolyline3(backCorners, cam, true);
    for (let i = 0; i < 4; i++) {
      this.drawLine3(backCorners[i], frontOuter[i], cam);
    }

    ctx.fillStyle = rgba(rgb, dark ? 0.24 : 0.19);
    this.fillPoly3(frontVisorPoly, cam);
    ctx.lineWidth = 1.65 * dpr;
    ctx.strokeStyle = rgba(rgb, 0.96);
    this.drawPolyline3(frontVisorPoly, cam, true);

    // 5. Model label floated cleanly above visor crown (collision-aware)
    const labelAnchor = this.project([pos[0], pos[1] + hh + 0.035, pos[2]], cam);
    if (labelAnchor) {
      const title = hmd.model || hmd.serial || '头显';
      const dotR = 3.2 * dpr;
      const prefixW = dotR * 2 + 4 * dpr;
      const totalW = prefixW + ctx.measureText(title).width;
      const placed = placeLabel(labelAnchor.sx + 8 * dpr, labelAnchor.sy - 4 * dpr, totalW, -1);

      ctx.beginPath();
      ctx.arc(placed.x + dotR, placed.y - 3.5 * dpr, dotR, 0, Math.PI * 2);
      ctx.fillStyle = rgbCss(rgb);
      ctx.fill();

      ctx.fillStyle = dark ? '#f4f4f5' : '#09090b';
      ctx.fillText(title, placed.x + prefixW, placed.y);
    }
  }

  public draw(
    _timeSec: number,
    liveState: TelemetryState | null,
    opts: RoomRenderOptions,
  ): string {
    this.lastState = liveState;
    if (liveState && !this.hasAutoFramed) {
      this.hasAutoFramed = this.autoFrame(liveState);
    }

    const w = this.canvas.width;
    const h = this.canvas.height;
    if (!w || !h) return '';

    const dpr = window.devicePixelRatio || 1;
    const ctx = this.ctx;
    const dark = opts.isDark;
    const accentRgb: RGB = opts.accentRgb ?? [66, 133, 244];
    const cam = this.buildCamera(w, h);
    ctx.clearRect(0, 0, w, h);

    // Subtle HMD-synced atmospheric floor vignette
    const grad = ctx.createRadialGradient(w * 0.5, h * 0.54, 8, w * 0.5, h * 0.54, w * 0.54);
    if (dark) {
      grad.addColorStop(0, rgba(accentRgb, 0.08));
      grad.addColorStop(0.52, rgba(accentRgb, 0.025));
      grad.addColorStop(1, 'rgba(5, 8, 18, 0)');
    } else {
      grad.addColorStop(0, 'rgba(24, 24, 27, 0.035)');
      grad.addColorStop(0.55, 'rgba(24, 24, 27, 0.01)');
      grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Reference Floor Height (y = 0 calibrated floor, or adapted if uncalibrated poses sit lower)
    let floorY = 0;
    if (liveState) {
      let minDevY = 1e9;
      if (liveState.hmd && liveState.hmd.connected && liveState.hmd.valid) {
        minDevY = Math.min(minDevY, liveState.hmd.p[1]);
      }
      if (liveState.externalDevices) {
        for (const ed of liveState.externalDevices) {
          if (ed.connected && ed.valid) minDevY = Math.min(minDevY, ed.p[1]);
        }
      }
      for (const d of liveState.devices) {
        if (d.valid && d.connected) minDevY = Math.min(minDevY, d.p[1]);
      }
      if (minDevY < -0.15) floorY = Math.min(0, minDevY - 0.15);
    }

    const gx = Math.round(this.target[0]);
    const gz = Math.round(this.target[2]);
    const half = 4; // 8m x 8m grid, 1m spacing (0.5m sub-grid)

    ctx.lineWidth = 1 * dpr;
    for (let i = -half * 2; i <= half * 2; i++) {
      const off = i * 0.5;
      const major = i % 2 === 0;
      ctx.strokeStyle = dark
        ? major
          ? rgba(accentRgb, 0.17)
          : 'rgba(168, 190, 235, 0.055)'
        : major
          ? 'rgba(24, 24, 27, 0.22)'
          : 'rgba(24, 24, 27, 0.08)';
      this.drawLine3([gx + off, floorY, gz - half], [gx + off, floorY, gz + half], cam);
      this.drawLine3([gx - half, floorY, gz + off], [gx + half, floorY, gz + off], cam);
    }

    // Crisp dots at 1m Floor Grid Intersections
    const dotSize = 2.6 * dpr;
    ctx.fillStyle = dark ? rgba(accentRgb, 0.30) : 'rgba(24, 24, 27, 0.30)';
    for (let ix = -half; ix <= half; ix++) {
      for (let iz = -half; iz <= half; iz++) {
        const pt = this.project([gx + ix, floorY, gz + iz], cam);
        if (pt) ctx.fillRect(pt.sx - dotSize * 0.5, pt.sy - dotSize * 0.5, dotSize, dotSize);
      }
    }

    // World Origin Triad (calibrated studio RGB)
    ctx.lineWidth = 1.8 * dpr;
    ctx.strokeStyle = dark ? '#d6666c' : '#be3e48';
    this.drawLine3([0, floorY, 0], [0.42, floorY, 0], cam);
    ctx.strokeStyle = dark ? '#68aea2' : '#367c72';
    this.drawLine3([0, floorY, 0], [0, floorY + 0.42, 0], cam);
    ctx.strokeStyle = dark ? '#7e9ec4' : '#4a6e96';
    this.drawLine3([0, floorY, 0], [0, floorY, 0.42], cam);

    if (!liveState) {
      this.trailMap.clear();
      return '未连接';
    }

    const paletteRgb: RGB[] = dark
      ? [
          [56, 189, 248], // Sky Cyan
          [52, 211, 153], // Emerald Mint
          [251, 191, 36], // Warm Amber
          [167, 139, 250], // Soft Violet
          [251, 113, 133], // Coral Rose
          [163, 230, 53], // Lime
        ]
      : [
          [2, 132, 199], // Deep Sky
          [5, 150, 105], // Deep Emerald
          [217, 119, 6], // Deep Amber
          [124, 58, 237], // Deep Violet
          [225, 29, 72], // Deep Rose
          [101, 163, 13], // Deep Lime
        ];

    const bases = liveState.bases.filter((b) => b.placed || b.seen);
    const activeHmd =
      liveState.hmd && liveState.hmd.connected && liveState.hmd.valid ? liveState.hmd : null;
    const allValidDevices = liveState.devices.filter((d) => d.connected && d.valid);
    const devices = activeHmd
      ? allValidDevices.filter(
          (d) =>
            d.serial !== activeHmd.serial && !(activeHmd.nativeLighthouse && d.role === 'hmd'),
        )
      : allValidDevices;
    const extDevices = (liveState.externalDevices ?? []).filter((ed) => ed.connected && ed.valid);

    // 1. Static Base Station Optical FOV Coverage Volumes (drawn underneath markers & rays)
    if (opts.showCones) {
      bases.forEach((b, idx) => {
        if (!b.placed) return;
        const rgb = paletteRgb[idx % paletteRgb.length];
        const q = normalizeQuat(b.q);
        this.drawBaseOpticalFov(b.p, q, Boolean(b.lh2), b.seen, floorY, rgb, dark, dpr, cam);
      });
    }

    // 2. Optical Rays (Base -> Lighthouse Tracked Devices, tinted per base station)
    if (opts.showRays) {
      ctx.lineWidth = 1.0 * dpr;
      bases.forEach((b, idx) => {
        if (!b.seen) return;
        const rgb = paletteRgb[idx % paletteRgb.length];
        ctx.strokeStyle = rgba(rgb, dark ? 0.24 : 0.22);
        for (const d of allValidDevices) {
          this.drawLine3(b.p, d.p, cam);
        }
      });
    }

    // 3. Device Pixel Motion Trails (Lighthouse devices + HMD + external controllers)
    if (opts.showTrails) {
      const pushTrail = (key: string, pos: V3, rgbTone?: RGB) => {
        let hist = this.trailMap.get(key);
        if (!hist) {
          hist = [];
          this.trailMap.set(key, hist);
        }
        hist.push([pos[0], pos[1], pos[2]]);
        if (hist.length > 28) hist.shift();

        for (let i = 0; i < hist.length; i++) {
          const pt = this.project(hist[i], cam);
          if (!pt) continue;
          const alpha = ((i + 1) / hist.length) * 0.45;
          const sz = (1.8 + (i / hist.length) * 2.0) * dpr;
          ctx.fillStyle = rgbTone
            ? rgba(rgbTone, alpha)
            : dark
              ? `rgba(228, 228, 231, ${alpha})`
              : `rgba(39, 39, 42, ${alpha})`;
          ctx.fillRect(pt.sx - sz * 0.5, pt.sy - sz * 0.5, sz, sz);
        }
      };

      if (activeHmd) {
        pushTrail(`hmd:${activeHmd.serial || '0'}`, activeHmd.p, dark ? [56, 189, 248] : [2, 132, 199]);
      }
      for (const ed of extDevices) {
        pushTrail(`ext:${ed.serial}`, ed.p, dark ? [167, 139, 250] : [124, 58, 237]);
      }
      for (const d of devices) {
        pushTrail(d.serial, d.p, dark ? accentRgb : undefined);
      }
    }

    // Per-frame 2D screen-space label collision avoidance across bases, HMD, TKs & controllers
    ctx.font = `600 ${Math.round(11 * dpr)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
    const placedLabels: LabelRect[] = [];
    const placeLabel: PlaceLabelFn = (rawX, rawBaselineY, width, preferDir = -1) => {
      const clampedX = Math.max(6 * dpr, Math.min(Math.max(6 * dpr, w - width - 8 * dpr), rawX));
      const minY = 14 * dpr;
      const maxY = Math.max(minY, h - 6 * dpr);
      const stepY = 16.5 * dpr;
      const padX = 4 * dpr;

      const makeRect = (x: number, by: number): LabelRect => ({
        x0: x - padX,
        y0: by - 12.5 * dpr,
        x1: x + width + padX,
        y1: by + 4.5 * dpr,
      });

      const overlapsAny = (r: LabelRect): boolean =>
        placedLabels.some(
          (o) => !(r.x1 <= o.x0 || r.x0 >= o.x1 || r.y1 <= o.y0 || r.y0 >= o.y1),
        );

      const slots = [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6];
      let chosenY = Math.max(minY, Math.min(maxY, rawBaselineY));
      for (const s of slots) {
        const candY = rawBaselineY + s * preferDir * stepY;
        if (candY < minY || candY > maxY) continue;
        const rect = makeRect(clampedX, candY);
        if (!overlapsAny(rect)) {
          chosenY = candY;
          placedLabels.push(rect);
          return { x: clampedX, y: chosenY };
        }
      }
      placedLabels.push(makeRect(clampedX, chosenY));
      return { x: clampedX, y: chosenY };
    };

    // 4. Base Stations: Front optical glass at z = 0 (tip = b.p), rear housing behind at z = +0.085
    bases.forEach((b, idx) => {
      const rgb = paletteRgb[idx % paletteRgb.length];
      const col = rgbCss(rgb);
      const dim = b.seen ? 1 : 0.55;
      const tip: V3 = b.p;
      const q = normalizeQuat(b.q);

      // Drop line to floor (height reference)
      ctx.lineWidth = 1 * dpr;
      ctx.strokeStyle = rgba(rgb, (dark ? 0.24 : 0.26) * dim);
      ctx.setLineDash([3 * dpr, 3 * dpr]);
      this.drawLine3(tip, [tip[0], floorY, tip[2]], cam);
      ctx.setLineDash([]);

      // Front optical glass window sits right at z = 0 (emitting forward along -Z);
      // rear housing sits BEHIND the lens along positive +Z (z = +0.085).
      const depth = 0.085;
      const hw = b.lh2 ? 0.052 : 0.055;
      const hh = b.lh2 ? 0.06 : 0.055;
      const bw = hw * 0.86;
      const bh = hh * 0.86;
      const frontCorners: V3[] = [
        add3(tip, rotateByQuat(q, [-hw, -hh, 0])),
        add3(tip, rotateByQuat(q, [hw, -hh, 0])),
        add3(tip, rotateByQuat(q, [hw, hh, 0])),
        add3(tip, rotateByQuat(q, [-hw, hh, 0])),
      ];
      const backCorners: V3[] = [
        add3(tip, rotateByQuat(q, [-bw, -bh, depth])),
        add3(tip, rotateByQuat(q, [bw, -bh, depth])),
        add3(tip, rotateByQuat(q, [bw, bh, depth])),
        add3(tip, rotateByQuat(q, [-bw, bh, depth])),
      ];

      // Subtle rear body tint + wireframe housing behind the emitting glass
      ctx.fillStyle = dark ? 'rgba(24, 24, 27, 0.52)' : 'rgba(228, 228, 231, 0.55)';
      this.fillPoly3(backCorners, cam);

      ctx.lineWidth = 1.2 * dpr;
      ctx.strokeStyle = rgba(rgb, 0.65 * dim);
      this.drawPolyline3(backCorners, cam, true);
      for (let k = 0; k < 4; k++) {
        this.drawLine3(backCorners[k], frontCorners[k], cam);
      }

      // Crisp luminous front optical glass face at z = 0
      ctx.fillStyle = rgba(rgb, (dark ? 0.36 : 0.32) * dim);
      this.fillPoly3(frontCorners, cam);
      ctx.lineWidth = 1.5 * dpr;
      ctx.strokeStyle = rgba(rgb, dim);
      this.drawPolyline3(frontCorners, cam, true);

      const p = this.project(tip, cam);
      if (p) {
        const bs = 4.5 * dpr;
        ctx.fillStyle = rgba(rgb, dim);
        ctx.fillRect(p.sx - bs * 0.5, p.sy - bs * 0.5, bs, bs);

        // Colored legend dot + matched channel tag for instant base-to-FOV association
        const dotR = 3.2 * dpr;
        const prefixW = dotR * 2 + 4 * dpr;
        const baseDisplayName = opts.baseNames?.[b.serial]?.trim() || b.serial;
        const serialPart = `${baseDisplayName} · `;
        const chPart = `Ch${b.channel || '?'}`;
        const serialW = ctx.measureText(serialPart).width;
        const chW = ctx.measureText(chPart).width;
        const placed = placeLabel(p.sx + 10 * dpr, p.sy - 6 * dpr, prefixW + serialW + chW, -1);

        ctx.beginPath();
        ctx.arc(placed.x + dotR, placed.y - 3.5 * dpr, dotR, 0, Math.PI * 2);
        ctx.fillStyle = rgba(rgb, dim);
        ctx.fill();

        const textX = placed.x + prefixW;
        ctx.fillStyle = dark ? '#e4e4e7' : '#18181b';
        ctx.fillText(serialPart, textX, placed.y);
        ctx.fillStyle = b.seen ? col : rgba(rgb, 0.7);
        ctx.fillText(chPart, textX + serialW, placed.y);
      }
    });

    // 5. 3D Wireframe HMD Visor + Forward Gaze Frustum (placed first among head-level labels)
    if (activeHmd) {
      this.drawHmdVisor(activeHmd, floorY, dark, dpr, cam, placeLabel);
    }

    // 6. Lighthouse Tracked Devices: Pixel Beacon + Real Quaternion Local Axes + Drop Line
    for (const d of devices) {
      const q = normalizeQuat(d.q);

      ctx.lineWidth = 1 * dpr;
      ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(24, 24, 27, 0.16)';
      ctx.setLineDash([2 * dpr, 3 * dpr]);
      this.drawLine3(d.p, [d.p[0], floorY, d.p[2]], cam);
      ctx.setLineDash([]);

      // 14cm local orientation axes (calibrated studio RGB)
      ctx.lineWidth = 1.7 * dpr;
      ctx.strokeStyle = '#d6666c';
      this.drawLine3(d.p, add3(d.p, rotateByQuat(q, [0.14, 0, 0])), cam);
      ctx.strokeStyle = '#68aea2';
      this.drawLine3(d.p, add3(d.p, rotateByQuat(q, [0, 0.14, 0])), cam);
      ctx.strokeStyle = '#7e9ec4';
      this.drawLine3(d.p, add3(d.p, rotateByQuat(q, [0, 0, 0.14])), cam);

      const p = this.project(d.p, cam);
      if (p) {
        if (dark) {
          const haloR = (d.role === 'hmd' ? 18 : 15) * dpr;
          const halo = ctx.createRadialGradient(p.sx, p.sy, 1, p.sx, p.sy, haloR);
          halo.addColorStop(0, 'rgba(255, 255, 255, 0.85)');
          halo.addColorStop(0.45, rgba(accentRgb, 0.65));
          halo.addColorStop(1, 'rgba(0, 0, 0, 0)');
          ctx.fillStyle = halo;
          ctx.beginPath();
          ctx.arc(p.sx, p.sy, haloR, 0, Math.PI * 2);
          ctx.fill();
        }
        const outer = (d.role === 'hmd' ? 14 : 11) * dpr;
        const inner = (d.role === 'hmd' ? 7 : 5) * dpr;
        ctx.fillStyle = dark ? rgba(accentRgb, 0.32) : 'rgba(24, 24, 27, 0.18)';
        ctx.fillRect(p.sx - outer * 0.5, p.sy - outer * 0.5, outer, outer);
        ctx.fillStyle = dark ? '#ffffff' : '#18181b';
        ctx.fillRect(p.sx - inner * 0.5, p.sy - inner * 0.5, inner, inner);

        const devTitle = d.model || d.serial;
        const devW = ctx.measureText(devTitle).width;
        const rawY = p.sy - 6 * dpr;
        const placed = placeLabel(p.sx + 10 * dpr, rawY, devW, -1);
        if (Math.abs(placed.y - rawY) >= 12 * dpr) {
          ctx.lineWidth = 1 * dpr;
          ctx.strokeStyle = dark ? 'rgba(244, 244, 245, 0.28)' : 'rgba(24, 24, 27, 0.26)';
          ctx.beginPath();
          ctx.moveTo(p.sx + 4 * dpr, p.sy);
          ctx.lineTo(placed.x - 3 * dpr, placed.y - 3.5 * dpr);
          ctx.stroke();
        }
        ctx.fillStyle = dark ? '#f4f4f5' : '#09090b';
        ctx.fillText(devTitle, placed.x, placed.y);
      }
    }

    // 7. External Streaming Controllers / Devices (Soft Violet Diamond Beacon + Local Axes)
    const extRgb: RGB = dark ? [167, 139, 250] : [124, 58, 237];
    for (const ed of extDevices) {
      const q = normalizeQuat(ed.q);

      ctx.lineWidth = 1 * dpr;
      ctx.strokeStyle = rgba(extRgb, dark ? 0.22 : 0.24);
      ctx.setLineDash([2 * dpr, 3 * dpr]);
      this.drawLine3(ed.p, [ed.p[0], floorY, ed.p[2]], cam);
      ctx.setLineDash([]);

      // 11.5cm local orientation axes
      ctx.lineWidth = 1.45 * dpr;
      ctx.strokeStyle = '#d6666c';
      this.drawLine3(ed.p, add3(ed.p, rotateByQuat(q, [0.115, 0, 0])), cam);
      ctx.strokeStyle = '#68aea2';
      this.drawLine3(ed.p, add3(ed.p, rotateByQuat(q, [0, 0.115, 0])), cam);
      ctx.strokeStyle = '#7e9ec4';
      this.drawLine3(ed.p, add3(ed.p, rotateByQuat(q, [0, 0, 0.115])), cam);

      const p = this.project(ed.p, cam);
      if (p) {
        const outer = 9.5 * dpr;
        const inner = 4.6 * dpr;
        ctx.save();
        ctx.translate(p.sx, p.sy);
        ctx.rotate(Math.PI / 4);
        ctx.fillStyle = rgba(extRgb, dark ? 0.28 : 0.24);
        ctx.fillRect(-outer * 0.5, -outer * 0.5, outer, outer);
        ctx.fillStyle = rgbCss(extRgb);
        ctx.fillRect(-inner * 0.5, -inner * 0.5, inner, inner);
        ctx.restore();

        const extTitle =
          ed.role === 'controller'
            ? ed.hand === 'left'
              ? '左手柄'
              : ed.hand === 'right'
                ? '右手柄'
                : ed.model || '串流手柄'
            : ed.model || '外部追踪器';
        const extW = ctx.measureText(extTitle).width;
        const rawY = p.sy + 13 * dpr;
        const placed = placeLabel(p.sx + 10 * dpr, rawY, extW, 1);
        if (Math.abs(placed.y - rawY) >= 12 * dpr) {
          ctx.lineWidth = 1 * dpr;
          ctx.strokeStyle = rgba(extRgb, dark ? 0.34 : 0.3);
          ctx.beginPath();
          ctx.moveTo(p.sx + 4 * dpr, p.sy);
          ctx.lineTo(placed.x - 3 * dpr, placed.y - 3.5 * dpr);
          ctx.stroke();
        }
        ctx.fillStyle = rgbCss(extRgb);
        ctx.fillText(extTitle, placed.x, placed.y);
      }
    }

    if (activeHmd) {
      const hmdTag = activeHmd.model || activeHmd.serial || 'HMD';
      return `${hmdTag}  [${activeHmd.p[0].toFixed(2)}, ${activeHmd.p[1].toFixed(2)}, ${activeHmd.p[2].toFixed(2)}] m`;
    }

    const hmd = liveState.devices.find((d) => d.role === 'hmd') ?? liveState.devices[0];
    return hmd
      ? `${hmd.serial}  [${hmd.p[0].toFixed(2)}, ${hmd.p[1].toFixed(2)}, ${hmd.p[2].toFixed(2)}] m`
      : `Room ${liveState.room.id || '-'}`;
  }
}
