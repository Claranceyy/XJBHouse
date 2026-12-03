import type { TelemetryState } from './types';

export interface RoomRenderOptions {
  showCones: boolean;
  showRays: boolean;
  showTrails: boolean;
  isDark: boolean;
}

type V3 = [number, number, number];
type Quat = [number, number, number, number]; // [w, x, y, z]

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

export class HolographicRoomRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;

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

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D context unavailable');
    this.ctx = ctx;

    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('contextmenu', this.onContextMenu);
    canvas.addEventListener('dblclick', this.onDoubleClick);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
  }

  public dispose(): void {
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

    if (this.dragMode === 'orbit') {
      this.yaw -= dx * 0.008;
      this.pitch = Math.max(-1.35, Math.min(1.48, this.pitch + dy * 0.008));
    } else if (this.dragMode === 'pan') {
      const k = this.distance * 0.0016;
      this.target[0] -= Math.cos(this.yaw) * dx * k;
      this.target[2] += Math.sin(this.yaw) * dx * k;
      this.target[1] += dy * k;
    }
  };

  private onPointerUp = (): void => {
    this.dragMode = 'none';
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const factor = e.deltaY > 0 ? 1.12 : 0.89;
    this.distance = Math.max(0.8, Math.min(45.0, this.distance * factor));
  };

  private onDoubleClick = (): void => {
    if (!this.autoFrame(this.lastState)) {
      this.yaw = 0.58;
      this.pitch = 0.52;
      this.distance = 6.2;
      this.target = [0, 0.9, 0];
    }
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
    for (const d of s.devices) if (d.valid && d.connected) take(d.p);
    if (n === 0) return false;
    this.target = [(lo[0] + hi[0]) * 0.5, (lo[1] + hi[1]) * 0.5, (lo[2] + hi[2]) * 0.5];
    const span = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 3.0);
    this.distance = Math.max(3.5, Math.min(24.0, span * 1.55));
    return true;
  }

  public resize(): void {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const w = Math.round(rect.width * dpr);
      const h = Math.round(rect.height * dpr);
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
    }
  }

  /**
   * Exact right-handed Y-up perspective LookAt camera (identical to openhouse-viewer/views.cpp).
   * Returns null when point is behind camera near plane.
   */
  private project(p: V3, w: number, h: number): { sx: number; sy: number; z: number } | null {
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

    const dx = p[0] - ex;
    const dy = p[1] - ey;
    const dz = p[2] - ez;

    const z = dx * fx + dy * fy + dz * fz;
    if (z < 0.08) return null;

    const x = dx * rx + dy * ry + dz * rz;
    const y = dx * ux + dy * uy + dz * uz;
    const focal = Math.min(w, h) * 1.05;
    return {
      sx: w * 0.5 + (focal * x) / z,
      sy: h * 0.5 - (focal * y) / z,
      z,
    };
  }

  private drawLine3(a: V3, b: V3, w: number, h: number): void {
    const pa = this.project(a, w, h);
    const pb = this.project(b, w, h);
    if (!pa || !pb) return;
    this.ctx.beginPath();
    this.ctx.moveTo(pa.sx, pa.sy);
    this.ctx.lineTo(pb.sx, pb.sy);
    this.ctx.stroke();
  }

  public draw(
    timeSec: number,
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
    ctx.clearRect(0, 0, w, h);

    // Ultra-subtle architectural floor vignette (zero neon tint)
    const grad = ctx.createRadialGradient(w * 0.5, h * 0.56, 8, w * 0.5, h * 0.56, w * 0.52);
    if (dark) {
      grad.addColorStop(0, 'rgba(255, 255, 255, 0.032)');
      grad.addColorStop(0.55, 'rgba(148, 163, 184, 0.014)');
      grad.addColorStop(1, 'rgba(10, 11, 13, 0)');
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
          ? 'rgba(255, 255, 255, 0.14)'
          : 'rgba(255, 255, 255, 0.045)'
        : major
          ? 'rgba(24, 24, 27, 0.22)'
          : 'rgba(24, 24, 27, 0.08)';
      this.drawLine3([gx + off, floorY, gz - half], [gx + off, floorY, gz + half], w, h);
      this.drawLine3([gx - half, floorY, gz + off], [gx + half, floorY, gz + off], w, h);
    }

    // Crisp neutral dots at 1m Floor Grid Intersections
    const dotSize = 2.6 * dpr;
    ctx.fillStyle = dark ? 'rgba(212, 212, 216, 0.28)' : 'rgba(24, 24, 27, 0.30)';
    for (let ix = -half; ix <= half; ix++) {
      for (let iz = -half; iz <= half; iz++) {
        const pt = this.project([gx + ix, floorY, gz + iz], w, h);
        if (pt) ctx.fillRect(pt.sx - dotSize * 0.5, pt.sy - dotSize * 0.5, dotSize, dotSize);
      }
    }

    // World Origin Triad (calibrated studio RGB)
    ctx.lineWidth = 1.8 * dpr;
    ctx.strokeStyle = dark ? '#d6666c' : '#be3e48';
    this.drawLine3([0, floorY, 0], [0.42, floorY, 0], w, h);
    ctx.strokeStyle = dark ? '#68aea2' : '#367c72';
    this.drawLine3([0, floorY, 0], [0, floorY + 0.42, 0], w, h);
    ctx.strokeStyle = dark ? '#7e9ec4' : '#4a6e96';
    this.drawLine3([0, floorY, 0], [0, floorY, 0.42], w, h);

    if (!liveState) {
      this.trailMap.clear();
      return '未连接';
    }

    const palette = dark
      ? ['#d4d4d8', '#8ab4ae', '#9cb4cc', '#c4b89b', '#b8a8c8', '#c89b9e']
      : ['#27272a', '#367c72', '#4a6e96', '#9a7b42', '#6b5e85', '#9e474f'];

    const bases = liveState.bases.filter((b) => b.placed || b.seen);
    const devices = liveState.devices.filter((d) => d.connected && d.valid);

    // Optical Rays (Base -> Tracked Devices)
    if (opts.showRays) {
      ctx.lineWidth = 1.0 * dpr;
      ctx.strokeStyle = dark ? 'rgba(212, 212, 216, 0.14)' : 'rgba(24, 24, 27, 0.14)';
      for (const b of bases) {
        if (!b.seen) continue;
        for (const d of devices) {
          this.drawLine3(b.p, d.p, w, h);
        }
      }
    }

    // Device Pixel Motion Trails
    if (opts.showTrails) {
      for (const d of devices) {
        let hist = this.trailMap.get(d.serial);
        if (!hist) {
          hist = [];
          this.trailMap.set(d.serial, hist);
        }
        hist.push([d.p[0], d.p[1], d.p[2]]);
        if (hist.length > 28) hist.shift();

        for (let i = 0; i < hist.length; i++) {
          const pt = this.project(hist[i], w, h);
          if (!pt) continue;
          const alpha = ((i + 1) / hist.length) * 0.45;
          const sz = (1.8 + (i / hist.length) * 2.0) * dpr;
          ctx.fillStyle = dark
            ? `rgba(228, 228, 231, ${alpha})`
            : `rgba(39, 39, 42, ${alpha})`;
          ctx.fillRect(pt.sx - sz * 0.5, pt.sy - sz * 0.5, sz, sz);
        }
      }
    }

    // Base Stations: Real Quaternion-Oriented 3D Pyramid Frustum (-Z sweep direction) + Drop Line
    ctx.font = `600 ${Math.round(11 * dpr)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
    bases.forEach((b, idx) => {
      const col = b.seen ? palette[idx % palette.length] : '#71717a';
      const tip: V3 = b.p;
      const q: Quat = b.q && b.q.length === 4 ? b.q : [1, 0, 0, 0];

      // Drop line to floor (height reference)
      ctx.lineWidth = 1 * dpr;
      ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(24, 24, 27, 0.24)';
      ctx.setLineDash([3 * dpr, 3 * dpr]);
      this.drawLine3(tip, [tip[0], floorY, tip[2]], w, h);
      ctx.setLineDash([]);

      // Base station 3D frustum pointing along local -Z
      const len = 0.36;
      const hw = 0.18;
      const corners: V3[] = [
        add3(tip, rotateByQuat(q, [-hw, -hw, -len])),
        add3(tip, rotateByQuat(q, [hw, -hw, -len])),
        add3(tip, rotateByQuat(q, [hw, hw, -len])),
        add3(tip, rotateByQuat(q, [-hw, hw, -len])),
      ];

      ctx.lineWidth = 1.6 * dpr;
      ctx.strokeStyle = col;
      for (let k = 0; k < 4; k++) {
        this.drawLine3(tip, corners[k], w, h);
        this.drawLine3(corners[k], corners[(k + 1) % 4], w, h);
      }

      // Animated Optical Scan Cone along real base -Z axis
      if (opts.showCones && b.seen) {
        const sweepAngle = Math.sin(timeSec * 2.2 + idx * 1.57) * 0.65;
        const reach = 1.75;
        const c1 = add3(tip, rotateByQuat(q, [Math.sin(sweepAngle - 0.18) * reach, -0.35, -Math.cos(sweepAngle - 0.18) * reach]));
        const c2 = add3(tip, rotateByQuat(q, [Math.sin(sweepAngle + 0.18) * reach, 0.35, -Math.cos(sweepAngle + 0.18) * reach]));
        const pTip = this.project(tip, w, h);
        const p1 = this.project(c1, w, h);
        const p2 = this.project(c2, w, h);
        if (pTip && p1 && p2) {
          const coneGrad = ctx.createLinearGradient(pTip.sx, pTip.sy, (p1.sx + p2.sx) * 0.5, (p1.sy + p2.sy) * 0.5);
          coneGrad.addColorStop(0, dark ? 'rgba(212, 212, 216, 0.14)' : 'rgba(24, 24, 27, 0.11)');
          coneGrad.addColorStop(1, 'rgba(212, 212, 216, 0)');
          ctx.fillStyle = coneGrad;
          ctx.beginPath();
          ctx.moveTo(pTip.sx, pTip.sy);
          ctx.lineTo(p1.sx, p1.sy);
          ctx.lineTo(p2.sx, p2.sy);
          ctx.closePath();
          ctx.fill();
        }
      }

      const p = this.project(tip, w, h);
      if (p) {
        const bs = 8 * dpr;
        ctx.fillStyle = col;
        ctx.fillRect(p.sx - bs * 0.5, p.sy - bs * 0.5, bs, bs);
        ctx.fillStyle = dark ? '#e4e4e7' : '#18181b';
        ctx.fillText(`${b.serial} · Ch${b.channel || '?'}`, p.sx + 9 * dpr, p.sy - 6 * dpr);
      }
    });

    // Tracked Devices: Pixel Beacon + Real Quaternion Local Axes + Drop Line
    for (const d of devices) {
      const q: Quat = d.q && d.q.length === 4 ? d.q : [1, 0, 0, 0];

      ctx.lineWidth = 1 * dpr;
      ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(24, 24, 27, 0.16)';
      ctx.setLineDash([2 * dpr, 3 * dpr]);
      this.drawLine3(d.p, [d.p[0], floorY, d.p[2]], w, h);
      ctx.setLineDash([]);

      // 14cm local orientation axes (calibrated studio RGB)
      ctx.lineWidth = 1.7 * dpr;
      ctx.strokeStyle = '#d6666c';
      this.drawLine3(d.p, add3(d.p, rotateByQuat(q, [0.14, 0, 0])), w, h);
      ctx.strokeStyle = '#68aea2';
      this.drawLine3(d.p, add3(d.p, rotateByQuat(q, [0, 0.14, 0])), w, h);
      ctx.strokeStyle = '#7e9ec4';
      this.drawLine3(d.p, add3(d.p, rotateByQuat(q, [0, 0, 0.14])), w, h);

      const p = this.project(d.p, w, h);
      if (p) {
        const outer = (d.role === 'hmd' ? 14 : 11) * dpr;
        const inner = (d.role === 'hmd' ? 7 : 5) * dpr;
        ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(24, 24, 27, 0.18)';
        ctx.fillRect(p.sx - outer * 0.5, p.sy - outer * 0.5, outer, outer);
        ctx.fillStyle = dark ? '#ffffff' : '#18181b';
        ctx.fillRect(p.sx - inner * 0.5, p.sy - inner * 0.5, inner, inner);
        ctx.fillStyle = dark ? '#f4f4f5' : '#09090b';
        ctx.fillText(d.model || d.serial, p.sx + 10 * dpr, p.sy - 6 * dpr);
      }
    }

    const hmd = liveState.devices.find((d) => d.role === 'hmd') ?? liveState.devices[0];
    return hmd
      ? `${hmd.serial}  [${hmd.p[0].toFixed(2)}, ${hmd.p[1].toFixed(2)}, ${hmd.p[2].toFixed(2)}] m`
      : `Room ${liveState.room.id || '-'}`;
  }
}
