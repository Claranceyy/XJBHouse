import { msg, tr } from './i18n';
import type { BridgeDongle } from './types';

const BINS = 81; // 2400..2480 MHz
const ALIGNED_SLOTS = 80; // 16 hop channels × 5 MHz (2402..2481 MHz), bin index = 2 + slot
const WF_ROWS = 48;
const MAX_LINK_SAMPLES = 90;

export interface RfLinkSample {
  tMs: number;
  avgLoss: number | null;
  avgRssi: number | null;
  activeCount: number;
}

export function computeDongleLinkMetrics(dongle: BridgeDongle | null): {
  avgLoss: number | null;
  avgRssi: number | null;
  activeCount: number;
} {
  if (!dongle || !Array.isArray(dongle.slots)) {
    return { avgLoss: null, avgRssi: null, activeCount: 0 };
  }
  const activeSlots = dongle.slots.filter((s) => Boolean(s && s.active));
  if (activeSlots.length === 0) {
    return { avgLoss: null, avgRssi: null, activeCount: 0 };
  }
  let lossSum = 0;
  let lossCount = 0;
  let rssiSum = 0;
  let rssiCount = 0;
  for (const s of activeSlots) {
    if (typeof s.lossPercent === 'number' && Number.isFinite(s.lossPercent) && s.lossPercent >= 0) {
      lossSum += Math.min(100, s.lossPercent);
      lossCount += 1;
    }
    const rssi =
      typeof s.rssiDongle === 'number' && Number.isFinite(s.rssiDongle) && s.rssiDongle < 0
        ? s.rssiDongle
        : typeof s.rssiDevice === 'number' && Number.isFinite(s.rssiDevice) && s.rssiDevice < 0
          ? s.rssiDevice
          : 0;
    if (rssi < 0) {
      rssiSum += rssi;
      rssiCount += 1;
    }
  }
  return {
    avgLoss: lossCount > 0 ? lossSum / lossCount : null,
    avgRssi: rssiCount > 0 ? rssiSum / rssiCount : null,
    activeCount: activeSlots.length,
  };
}

function negDbmToNorm(negDbm: number | undefined): number {
  if (negDbm === undefined || negDbm >= 250) return 0;
  return Math.max(0.04, Math.min(1.0, (98 - negDbm) / 54));
}

function syncCanvasBackingSize(canvas: HTMLCanvasElement, dpr: number): void {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const tw = Math.max(1, Math.round(rect.width * dpr));
  const th = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== tw || canvas.height !== th) {
    canvas.width = tw;
    canvas.height = th;
  }
}

export class RfAndTopologyRenderer {
  private wfHistory: Float32Array[] = Array.from({ length: WF_ROWS }, () => new Float32Array(BINS));

  // Real target vs 60fps ballistic-smoothed display values
  private targetSpectrum = new Float32Array(BINS);
  private displaySpectrum = new Float32Array(BINS);
  private avgSpectrum = new Float32Array(BINS);

  // Floating gravity peak-hold cap per bin
  private peakCap = new Float32Array(BINS);
  private peakHold = new Float32Array(BINS);
  private peakVel = new Float32Array(BINS);

  // Per-bin surge flash glow (0..1)
  private surgeFlash = new Float32Array(BINS);

  // Smooth per-channel lane brightness & hover transition (16 lanes)
  private laneDim = new Float32Array(16).fill(1.0);
  private laneHover = new Float32Array(16).fill(0.0);

  // Sub-pixel smooth waterfall scroll offset (in row units, eases from N -> 0)
  private wfScrollOffset = 0;

  private lastSerial = '';
  private lastSeq = 0;
  private lastDrawMs = 0;
  private scanBeamPhase = 0;

  // Per-dongle rolling link quality history (avg loss % & avg RSSI dBm)
  private linkHistory = new Map<string, RfLinkSample[]>();

  public pushLinkSample(dongle: BridgeDongle | null, nowMs = performance.now()): RfLinkSample | null {
    if (!dongle?.serial) return null;
    const metrics = computeDongleLinkMetrics(dongle);
    const list = this.linkHistory.get(dongle.serial) ?? [];
    const prev = list.length > 0 ? list[list.length - 1] : null;
    if (prev && nowMs - prev.tMs < 250 && prev.activeCount === metrics.activeCount) {
      prev.avgLoss = metrics.avgLoss;
      prev.avgRssi = metrics.avgRssi;
      return prev;
    }
    const sample: RfLinkSample = {
      tMs: nowMs,
      avgLoss: metrics.avgLoss,
      avgRssi: metrics.avgRssi,
      activeCount: metrics.activeCount,
    };
    list.push(sample);
    if (list.length > MAX_LINK_SAMPLES) {
      list.splice(0, list.length - MAX_LINK_SAMPLES);
    }
    this.linkHistory.set(dongle.serial, list);
    return sample;
  }

  public clearLinkHistory(serial?: string): void {
    if (serial) {
      this.linkHistory.delete(serial);
    } else {
      this.linkHistory.clear();
    }
  }

  public drawLinkTrend(
    canvas: HTMLCanvasElement,
    dongle: BridgeDongle | null,
    isDark: boolean,
  ): void {
    const dpr = window.devicePixelRatio || 1;
    syncCanvasBackingSize(canvas, dpr);
    const w = canvas.width;
    const h = canvas.height;
    if (!w || !h) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, w, h);

    const padL = Math.round(30 * dpr);
    const padR = Math.round(28 * dpr);
    const padT = Math.round(18 * dpr);
    const padB = Math.round(6 * dpr);
    const plotW = Math.max(20, w - padL - padR);
    const plotH = Math.max(20, h - padT - padB);

    const samples = dongle?.serial ? (this.linkHistory.get(dongle.serial) ?? []) : [];
    let peakLoss = 0;
    let hasAnySignal = false;
    let hasAnyLoss = false;
    for (const s of samples) {
      if (s.avgLoss !== null) {
        hasAnyLoss = true;
        if (s.avgLoss > peakLoss) peakLoss = s.avgLoss;
      }
      if (s.avgRssi !== null) {
        hasAnySignal = true;
      }
    }

    const rssiMin = -95;
    const rssiMax = -35;
    const lossMax = Math.min(100, Math.max(10, Math.ceil(peakLoss / 5) * 5));

    const yForRssi = (dbm: number) => {
      const t = Math.max(0, Math.min(1, (dbm - rssiMin) / (rssiMax - rssiMin)));
      return padT + plotH * (1 - t);
    };
    const yForLoss = (pct: number) => {
      const t = Math.max(0, Math.min(1, pct / lossMax));
      return padT + plotH * (1 - t);
    };
    const xForIndex = (idx: number, count: number) => {
      const slotFromRight = count - 1 - idx;
      const frac = 1 - slotFromRight / Math.max(1, MAX_LINK_SAMPLES - 1);
      return padL + frac * plotW;
    };

    // Subtle horizontal grid lines (3 ticks) & vertical 15s time markers
    ctx.strokeStyle = isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(24, 24, 27, 0.08)';
    ctx.lineWidth = Math.max(1, Math.round(1 * dpr));
    ctx.beginPath();
    for (const frac of [0, 0.5, 1]) {
      const gy = Math.round(padT + plotH * frac) + 0.5;
      ctx.moveTo(padL, gy);
      ctx.lineTo(padL + plotW, gy);
    }
    for (let step = 15; step < MAX_LINK_SAMPLES; step += 15) {
      const gx = Math.round(padL + (1 - step / (MAX_LINK_SAMPLES - 1)) * plotW) + 0.5;
      ctx.moveTo(gx, padT);
      ctx.lineTo(gx, padT + plotH);
    }
    ctx.stroke();

    // Axis scale labels: Left = RSSI dBm (Teal), Right = Loss % (Amber/Coral)
    const axisFont = `600 ${Math.round(9 * dpr)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
    ctx.font = axisFont;
    ctx.textBaseline = 'middle';

    ctx.textAlign = 'right';
    ctx.fillStyle = isDark ? 'rgba(104, 174, 162, 0.78)' : 'rgba(13, 148, 136, 0.85)';
    ctx.fillText(`${rssiMax}`, padL - 4 * dpr, padT + 2 * dpr);
    ctx.fillText(`${Math.round((rssiMin + rssiMax) / 2)}`, padL - 4 * dpr, padT + plotH * 0.5);
    ctx.fillText(`${rssiMin}`, padL - 4 * dpr, padT + plotH - 2 * dpr);

    ctx.textAlign = 'left';
    ctx.fillStyle = isDark ? 'rgba(251, 146, 60, 0.80)' : 'rgba(217, 119, 6, 0.88)';
    ctx.fillText(`${lossMax}%`, padL + plotW + 4 * dpr, padT + 2 * dpr);
    ctx.fillText(`${Math.round(lossMax / 2)}%`, padL + plotW + 4 * dpr, padT + plotH * 0.5);
    ctx.fillText('0%', padL + plotW + 4 * dpr, padT + plotH - 2 * dpr);

    // Compact top legend strip
    const legendY = Math.round(9 * dpr);
    const sigColor = isDark ? '#5eead4' : '#0d9488';
    const lossColor = peakLoss >= 8 ? (isDark ? '#fb7185' : '#e11d48') : isDark ? '#fbbf24' : '#d97706';

    ctx.textAlign = 'left';
    ctx.fillStyle = sigColor;
    ctx.fillRect(padL, legendY - 1 * dpr, 10 * dpr, 2 * dpr);
    ctx.fillStyle = isDark ? 'rgba(212, 212, 216, 0.82)' : 'rgba(63, 63, 70, 0.88)';
    ctx.fillText(tr('信号 dBm'), padL + 13 * dpr, legendY);

    const lossLegendX = padL + 26 * dpr + ctx.measureText(tr('信号 dBm')).width;
    ctx.fillStyle = lossColor;
    ctx.fillRect(lossLegendX, legendY - 1 * dpr, 10 * dpr, 2 * dpr);
    ctx.fillStyle = isDark ? 'rgba(212, 212, 216, 0.82)' : 'rgba(63, 63, 70, 0.88)';
    ctx.fillText(tr('平均丢包 %'), lossLegendX + 13 * dpr, legendY);

    ctx.textAlign = 'right';
    ctx.fillStyle = isDark ? 'rgba(161, 161, 170, 0.72)' : 'rgba(113, 113, 122, 0.82)';
    ctx.fillText(msg('近 {0}s', MAX_LINK_SAMPLES), padL + plotW, legendY);

    if (!dongle || (!hasAnySignal && !hasAnyLoss)) {
      ctx.textAlign = 'center';
      ctx.font = `500 ${Math.round(10.5 * dpr)}px Inter, "Segoe UI", sans-serif`;
      ctx.fillStyle = isDark ? 'rgba(161, 161, 170, 0.65)' : 'rgba(113, 113, 122, 0.78)';
      ctx.fillText(
        dongle ? tr('等待追踪器在线信号…') : tr('未连接 Doorman 接收器'),
        padL + plotW * 0.5,
        padT + plotH * 0.5,
      );
      ctx.textAlign = 'start';
      ctx.textBaseline = 'alphabetic';
      return;
    }

    const drawSeries = (
      pick: (s: RfLinkSample) => number | null,
      toY: (v: number) => number,
      strokeColor: string,
      fillTop: string,
      fillBottom: string,
    ) => {
      const n = samples.length;
      if (n === 0) return;

      // Split into contiguous valid segments
      const segments: Array<Array<{ x: number; y: number }>> = [];
      let cur: Array<{ x: number; y: number }> = [];
      for (let i = 0; i < n; i += 1) {
        const val = pick(samples[i]);
        if (val === null || !Number.isFinite(val)) {
          if (cur.length > 0) {
            segments.push(cur);
            cur = [];
          }
          continue;
        }
        cur.push({ x: xForIndex(i, n), y: toY(val) });
      }
      if (cur.length > 0) segments.push(cur);
      if (segments.length === 0) return;

      const baseY = padT + plotH;
      const grad = ctx.createLinearGradient(0, padT, 0, baseY);
      grad.addColorStop(0, fillTop);
      grad.addColorStop(1, fillBottom);

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT - 2 * dpr, plotW + 2 * dpr, plotH + 4 * dpr);
      ctx.clip();

      for (const seg of segments) {
        if (seg.length >= 2) {
          ctx.beginPath();
          ctx.moveTo(seg[0].x, baseY);
          for (const pt of seg) ctx.lineTo(pt.x, pt.y);
          ctx.lineTo(seg[seg.length - 1].x, baseY);
          ctx.closePath();
          ctx.fillStyle = grad;
          ctx.fill();

          ctx.beginPath();
          ctx.moveTo(seg[0].x, seg[0].y);
          for (let j = 1; j < seg.length; j += 1) {
            ctx.lineTo(seg[j].x, seg[j].y);
          }
          ctx.strokeStyle = strokeColor;
          ctx.lineWidth = 1.65 * dpr;
          ctx.lineJoin = 'round';
          ctx.lineCap = 'round';
          ctx.stroke();
        }
        const last = seg[seg.length - 1];
        ctx.beginPath();
        ctx.arc(last.x, last.y, 2.5 * dpr, 0, Math.PI * 2);
        ctx.fillStyle = strokeColor;
        ctx.fill();
      }
      ctx.restore();
    };

    // Draw Signal first (soft backdrop), then Loss on top (warning priority)
    drawSeries(
      (s) => s.avgRssi,
      yForRssi,
      sigColor,
      isDark ? 'rgba(94, 234, 212, 0.22)' : 'rgba(13, 148, 136, 0.16)',
      isDark ? 'rgba(94, 234, 212, 0.01)' : 'rgba(13, 148, 136, 0.01)',
    );
    drawSeries(
      (s) => s.avgLoss,
      yForLoss,
      lossColor,
      peakLoss >= 8
        ? isDark
          ? 'rgba(251, 113, 133, 0.24)'
          : 'rgba(225, 29, 72, 0.16)'
        : isDark
          ? 'rgba(251, 191, 36, 0.20)'
          : 'rgba(217, 119, 6, 0.14)',
      'rgba(251, 191, 36, 0.0)',
    );

    ctx.textAlign = 'start';
    ctx.textBaseline = 'alphabetic';
  }

  public clearWaterfall(): void {
    for (let r = 0; r < WF_ROWS; r++) {
      this.wfHistory[r].fill(0);
    }
    this.targetSpectrum.fill(0);
    this.displaySpectrum.fill(0);
    this.avgSpectrum.fill(0);
    this.peakCap.fill(0);
    this.peakHold.fill(0);
    this.peakVel.fill(0);
    this.surgeFlash.fill(0);
    this.wfScrollOffset = 0;
    this.lastSeq = 0;
  }

  private pushSweepToWaterfall(bins: number[]): void {
    for (let r = WF_ROWS - 1; r > 0; r--) {
      this.wfHistory[r].set(this.wfHistory[r - 1]);
    }
    const row = this.wfHistory[0];
    for (let i = 0; i < BINS; i++) {
      row[i] = negDbmToNorm(bins[i]);
    }
    this.wfScrollOffset = Math.min(2.5, this.wfScrollOffset + 1.0);
  }

  public drawSpectrumWaterfall(
    canvas: HTMLCanvasElement,
    dongle: BridgeDongle | null,
    isDark: boolean,
    hoveredHop: number | null = null,
  ): void {
    const nowMs = performance.now();
    const dt = this.lastDrawMs > 0 ? Math.min(0.25, Math.max(0.016, (nowMs - this.lastDrawMs) * 0.001)) : 0.05;
    this.lastDrawMs = nowMs;

    const dpr = window.devicePixelRatio || 1;
    syncCanvasBackingSize(canvas, dpr);
    const w = canvas.width;
    const h = canvas.height;
    if (!w || !h) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, w, h);

    if (!dongle) {
      ctx.fillStyle = '#71717a';
      ctx.font = `600 ${Math.round(12.5 * dpr)}px Inter, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText(tr('未检测到 Doorman 接收器'), w * 0.5, h * 0.5);
      ctx.textAlign = 'start';
      return;
    }

    if (dongle.serial !== this.lastSerial || dongle.scanSeq === 0 || dongle.scanSeq < this.lastSeq) {
      this.clearWaterfall();
      this.lastSerial = dongle.serial;
    }

    const liveBins = dongle.scanLive && dongle.scanLive.length > 0 ? dongle.scanLive : dongle.scan;
    const hasLiveRf = liveBins && liveBins.length > 0;
    let receivedNewSweep = false;

    if (hasLiveRf) {
      const frames = dongle.scanFrames ?? [];
      if (frames.length > 0) {
        for (const f of frames) {
          if (f.seq > this.lastSeq && f.bins && f.bins.length > 0) {
            this.pushSweepToWaterfall(f.bins);
            this.lastSeq = f.seq;
            receivedNewSweep = true;
          }
        }
      } else if (dongle.scanSeq > this.lastSeq) {
        this.pushSweepToWaterfall(liveBins);
        this.lastSeq = dongle.scanSeq;
        receivedNewSweep = true;
      }

      for (let i = 0; i < BINS; i++) {
        const nextVal = negDbmToNorm(liveBins[i]);
        if (receivedNewSweep) {
          const delta = nextVal - this.targetSpectrum[i];
          if (delta > 0.16) {
            this.surgeFlash[i] = Math.min(0.65, this.surgeFlash[i] + delta * 0.85);
          }
        }
        this.targetSpectrum[i] = nextVal;
        this.avgSpectrum[i] =
          dongle.scanAvg && dongle.scanAvg.length > i ? negDbmToNorm(dongle.scanAvg[i]) : 0;
      }
    } else {
      this.targetSpectrum.fill(0.03);
      this.avgSpectrum.fill(0);
      for (const hc of dongle.hopChannels) {
        const bin = hc.freqMHz - 2400;
        const enabled = ((dongle.homeMask >> hc.index) & 1) !== 0;
        if (bin >= 0 && bin < BINS) {
          this.targetSpectrum[bin] = enabled
            ? Math.max(0.28, Math.min(1.0, hc.lossAvg / 40.0 + 0.30))
            : 0.06;
        }
      }
    }

    // ---- Dirty-Driven Bar Levels & Peak-Caps (Exact on static/single scan, responsive at 5Hz diag) ----
    const liveContinuous = Boolean(dongle.diag.active);
    const attackAlpha = liveContinuous ? 0.78 : 1.0;
    const releaseAlpha = liveContinuous ? 0.52 : 1.0;
    const flashDecay = liveContinuous ? Math.exp(-dt * 4.5) : 0;

    for (let i = 0; i < BINS; i++) {
      const target = this.targetSpectrum[i];
      const cur = this.displaySpectrum[i];
      const next = cur + (target - cur) * (target > cur ? attackAlpha : releaseAlpha);
      this.displaySpectrum[i] = next;
      this.surgeFlash[i] = receivedNewSweep ? this.surgeFlash[i] : this.surgeFlash[i] * flashDecay;

      if (hasLiveRf) {
        if (next >= this.peakCap[i] || !liveContinuous) {
          this.peakCap[i] = Math.max(this.peakCap[i], next);
          this.peakHold[i] = 0.4;
          this.peakVel[i] = 0;
        } else if (this.peakHold[i] > 0) {
          this.peakHold[i] -= dt;
        } else {
          this.peakVel[i] += 1.65 * dt;
          this.peakCap[i] = Math.max(next, this.peakCap[i] - this.peakVel[i] * dt);
        }
      } else {
        this.peakCap[i] = 0;
      }
    }

    this.wfScrollOffset = 0;

    // Exact single-frame channel lane dim & hover state
    for (let k = 0; k < 16; k++) {
      const enabled = ((dongle.homeMask >> k) & 1) !== 0;
      const hovered = hoveredHop === k;
      this.laneDim[k] = enabled || hovered ? 1.0 : 0.42;
      this.laneHover[k] = hovered ? 1.0 : 0.0;
    }

    // Active continuous scan beam phase
    if (liveContinuous) {
      this.scanBeamPhase = (this.scanBeamPhase + 0.14) % 1.0;
    }

    const padY = Math.round(20 * dpr);
    const topH = Math.round(h * 0.45);
    const axisH = Math.round(20 * dpr);
    const wfTop = topH + axisH;
    const wfH = Math.max(24, h - wfTop - Math.round(4 * dpr));
    const laneW = w / 16;
    const cw = w / ALIGNED_SLOTS;

    // 0. Per-Channel Lane Background Tint + Wi-Fi 1/6/11 Reference Bands + Quiet Scan Curtain
    for (let k = 0; k < 16; k++) {
      const lx = k * laneW;
      const enabled = ((dongle.homeMask >> k) & 1) !== 0;
      const activeOn = ((dongle.channelMask >> k) & 1) !== 0;
      const dropped = enabled && !activeOn;
      const hov = this.laneHover[k];

      if (!enabled) {
        ctx.fillStyle = isDark
          ? hov > 0.01
            ? 'rgba(244, 63, 94, 0.21)'
            : 'rgba(244, 63, 94, 0.135)'
          : hov > 0.01
            ? 'rgba(225, 29, 72, 0.165)'
            : 'rgba(225, 29, 72, 0.105)';
        ctx.fillRect(lx, 0, laneW, h);
      } else if (hov > 0.01) {
        ctx.fillStyle = isDark
          ? `rgba(255, 255, 255, ${(0.065 * hov).toFixed(3)})`
          : `rgba(24, 24, 27, ${(0.065 * hov).toFixed(3)})`;
        ctx.fillRect(lx, 0, laneW, h);
      } else if (dropped) {
        ctx.fillStyle = isDark ? 'rgba(217, 164, 78, 0.055)' : 'rgba(180, 120, 36, 0.055)';
        ctx.fillRect(lx, 0, laneW, h);
      }

      if (!enabled) {
        ctx.fillStyle = isDark ? 'rgba(251, 113, 133, 0.28)' : 'rgba(225, 29, 72, 0.26)';
        ctx.fillRect(Math.round(lx), 0, 1 * dpr, h);
        ctx.fillRect(Math.round(lx + laneW - 1 * dpr), 0, 1 * dpr, h);
      } else if (k > 0) {
        ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.045)' : 'rgba(24, 24, 27, 0.06)';
        ctx.fillRect(Math.round(lx), 0, 1 * dpr, h);
      }
    }

    // Standard 2.4 GHz Wi-Fi 1 / 6 / 11 (20 MHz around 2412 / 2437 / 2462 MHz) subtle reference markers
    ctx.font = `600 ${Math.round(10 * dpr)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const bandLabelY = Math.round(11 * dpr);
    for (const band of [
      { label: 'Wi-Fi 1', centerMHz: 2412 },
      { label: 'Wi-Fi 6', centerMHz: 2437 },
      { label: 'Wi-Fi 11', centerMHz: 2462 },
    ]) {
      const s0 = Math.max(0, band.centerMHz - 10 - 2402);
      const s1 = Math.min(ALIGNED_SLOTS, band.centerMHz + 10 - 2402);
      const x0 = Math.round(s0 * cw);
      const bwBand = Math.round((s1 - s0) * cw);
      ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.018)' : 'rgba(24, 24, 27, 0.028)';
      ctx.fillRect(x0, 0, bwBand, topH);
      ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(24, 24, 27, 0.16)';
      ctx.fillRect(x0 + Math.round(2 * dpr), Math.round(2 * dpr), bwBand - Math.round(4 * dpr), Math.max(1, Math.round(1 * dpr)));
      ctx.fillStyle = isDark ? 'rgba(212, 212, 216, 0.62)' : 'rgba(82, 82, 91, 0.78)';
      ctx.fillText(band.label, Math.round(x0 + bwBand * 0.5), bandLabelY);
    }
    ctx.textAlign = 'start';
    ctx.textBaseline = 'alphabetic';

    // Whisper-subtle monochrome scan cursor while continuous diagnostics is active
    if (dongle.diag.active) {
      const bx = this.scanBeamPhase * w;
      const beamW = 42 * dpr;
      const beamGrad = ctx.createLinearGradient(bx - beamW, 0, bx + 2 * dpr, 0);
      beamGrad.addColorStop(0, 'rgba(255, 255, 255, 0)');
      beamGrad.addColorStop(0.8, isDark ? 'rgba(226, 232, 240, 0.05)' : 'rgba(24, 24, 27, 0.04)');
      beamGrad.addColorStop(1, isDark ? 'rgba(226, 232, 240, 0.16)' : 'rgba(24, 24, 27, 0.14)');
      ctx.fillStyle = beamGrad;
      ctx.fillRect(bx - beamW, 0, beamW + 2 * dpr, topH);
    }

    // 1. Scientific Calibrated Stacked LED Spectrum (Sage-Slate / Warm Ochre / Muted Terracotta)
    const segRows = 14;
    const availH = topH - padY;
    const segPitch = availH / segRows;
    const segH = Math.max(2 * dpr, segPitch - 2 * dpr);
    const segW = Math.max(2 * dpr, cw - 2.0 * dpr);

    for (let slot = 0; slot < ALIGNED_SLOTS; slot++) {
      const bin = Math.min(BINS - 1, slot + 2);
      const hopIdx = Math.floor(slot / 5);
      const dim = this.laneDim[hopIdx];
      const v = this.displaySpectrum[bin];
      const flash = this.surgeFlash[bin];
      const exactRows = v * segRows;
      const fullRows = Math.floor(exactRows);
      const partialAlpha = exactRows - fullRows;
      const capRow =
        hasLiveRf && this.peakCap[bin] > 0.09
          ? Math.min(segRows - 1, Math.round(this.peakCap[bin] * segRows) - 1)
          : -1;
      const avgRow =
        hasLiveRf && this.avgSpectrum[bin] > 0.06
          ? Math.min(segRows - 1, Math.round(this.avgSpectrum[bin] * segRows) - 1)
          : -1;
      const bx = slot * cw + 1.0 * dpr;

      for (let s = 0; s < segRows; s++) {
        const by = topH - (s + 1) * segPitch;
        const isLit = s < fullRows || (s === fullRows && partialAlpha > 0.08);

        if (isLit) {
          const brickAlpha = s < fullRows ? 1.0 : partialAlpha;
          const a = Math.min(0.95, brickAlpha * dim * (0.82 + flash * 0.16));
          const frac = s / segRows;
          if (frac >= 0.72) {
            // Muted Terracotta / Studio Vermilion
            ctx.fillStyle = isDark
              ? `rgba(214, 102, 108, ${a.toFixed(3)})`
              : `rgba(190, 62, 72, ${a.toFixed(3)})`;
          } else if (frac >= 0.43) {
            // Brushed Sand-Ochre
            ctx.fillStyle = isDark
              ? `rgba(216, 168, 86, ${a.toFixed(3)})`
              : `rgba(184, 128, 38, ${a.toFixed(3)})`;
          } else if (v <= 0.1) {
            ctx.fillStyle = isDark
              ? `rgba(255, 255, 255, ${(0.12 * a).toFixed(3)})`
              : `rgba(24, 24, 27, ${(0.14 * a).toFixed(3)})`;
          } else {
            // Nordic Mist-Sage / Calibrated Instrument Teal
            ctx.fillStyle = isDark
              ? `rgba(104, 174, 162, ${a.toFixed(3)})`
              : `rgba(54, 124, 114, ${a.toFixed(3)})`;
          }
          ctx.fillRect(bx, by, segW, segH);

          if (flash > 0.25 && s === fullRows - 1) {
            ctx.fillStyle = `rgba(255, 255, 255, ${(flash * 0.32 * dim).toFixed(3)})`;
            ctx.fillRect(bx, by, segW, segH);
          }
        } else {
          ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.02)' : 'rgba(24, 24, 27, 0.03)';
          ctx.fillRect(bx, by, segW, segH);

          if (s === avgRow) {
            ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(24, 24, 27, 0.20)';
            ctx.fillRect(bx, by + segH * 0.4, segW, Math.max(1.5 * dpr, segH * 0.25));
          }
        }
      }

      // Precision Floating Peak-Hold Cap
      if (capRow >= 0 && capRow >= fullRows) {
        const capY = topH - (capRow + 1) * segPitch;
        const capFrac = capRow / segRows;
        ctx.fillStyle =
          capFrac >= 0.72
            ? isDark ? `rgba(244, 182, 186, ${(0.88 * dim).toFixed(3)})` : `rgba(190, 62, 72, ${(0.88 * dim).toFixed(3)})`
            : capFrac >= 0.43
              ? isDark ? `rgba(242, 214, 158, ${(0.84 * dim).toFixed(3)})` : `rgba(184, 128, 38, ${(0.84 * dim).toFixed(3)})`
              : isDark ? `rgba(196, 224, 218, ${(0.80 * dim).toFixed(3)})` : `rgba(54, 124, 114, ${(0.80 * dim).toFixed(3)})`;
        ctx.fillRect(bx, capY, segW, Math.max(1.8 * dpr, segH * 0.55));
      }
    }

    // Prominent Red 'X' Badge in the Center of Disabled Spectrum Lanes
    for (let k = 0; k < 16; k++) {
      const enabled = ((dongle.homeMask >> k) & 1) !== 0;
      if (enabled) continue;
      const cx = (k + 0.5) * laneW;
      const cy = padY + (topH - padY) * 0.5;
      const boxR = Math.min(laneW * 0.32, 10.5 * dpr);
      const arm = boxR * 0.46;

      ctx.fillStyle = isDark ? 'rgba(28, 10, 16, 0.84)' : 'rgba(255, 241, 242, 0.92)';
      ctx.strokeStyle = isDark ? 'rgba(251, 113, 133, 0.72)' : 'rgba(225, 29, 72, 0.62)';
      ctx.lineWidth = 1.25 * dpr;
      ctx.beginPath();
      ctx.roundRect(cx - boxR, cy - boxR, boxR * 2, boxR * 2, 4 * dpr);
      ctx.fill();
      ctx.stroke();

      ctx.strokeStyle = isDark ? '#fb7185' : '#e11d48';
      ctx.lineWidth = 2.0 * dpr;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(cx - arm, cy - arm);
      ctx.lineTo(cx + arm, cy + arm);
      ctx.moveTo(cx + arm, cy - arm);
      ctx.lineTo(cx - arm, cy + arm);
      ctx.stroke();
      ctx.lineCap = 'butt';
    }

    // 2. Centered Channel Lane Header Strip (C0..C15) + Active Firmware Channel Marker + Disabled Red Tag
    ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(24, 24, 27, 0.08)';
    ctx.fillRect(0, topH + Math.round(1 * dpr), w, Math.max(1, Math.round(1 * dpr)));

    ctx.font = `600 ${Math.round(10.5 * dpr)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const axisMidY = Math.round(topH + axisH * 0.5 + 0.5 * dpr);
    const curRfCh = dongle.currentChannel ?? 0;
    for (let k = 0; k < 16; k++) {
      const cx = Math.round((k + 0.5) * laneW);
      const enabled = ((dongle.homeMask >> k) & 1) !== 0;
      const activeOn = ((dongle.channelMask >> k) & 1) !== 0;
      const hc = dongle.hopChannels[k];
      const hopRf = hc?.rfChannel || 4 + 5 * k;
      const isCurrent = curRfCh > 0 && curRfCh === hopRf && activeOn;
      const hovered = hoveredHop === k;
      if (!enabled) {
        const rx = Math.round(k * laneW + 2 * dpr);
        const ry = Math.round(topH + 2 * dpr);
        const rw = Math.round(laneW - 4 * dpr);
        const rhBox = Math.round(axisH - 4 * dpr);
        ctx.fillStyle = isDark ? 'rgba(244, 63, 94, 0.24)' : 'rgba(225, 29, 72, 0.16)';
        ctx.fillRect(rx, ry, rw, rhBox);
        ctx.strokeStyle = isDark ? 'rgba(251, 113, 133, 0.48)' : 'rgba(225, 29, 72, 0.38)';
        ctx.lineWidth = Math.max(1, Math.round(1 * dpr));
        ctx.strokeRect(rx + 0.5, ry + 0.5, rw - 1, rhBox - 1);
        ctx.fillStyle = isDark ? '#fda4af' : '#be123c';
        ctx.fillText(`✕C${k}`, cx, axisMidY);
        continue;
      }
      if (isCurrent) {
        ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(24, 24, 27, 0.12)';
        ctx.fillRect(
          Math.round(k * laneW + 2 * dpr),
          Math.round(topH + 2 * dpr),
          Math.round(laneW - 4 * dpr),
          Math.round(axisH - 4 * dpr),
        );
      }
      ctx.fillStyle =
        hovered || isCurrent
          ? isDark
            ? '#ffffff'
            : '#09090b'
          : activeOn
            ? isDark
              ? 'rgba(228, 228, 231, 0.92)'
              : 'rgba(39, 39, 42, 0.90)'
            : isDark
              ? '#e2b566'
              : '#b88026';
      ctx.fillText(`C${k}`, cx, axisMidY);
    }
    ctx.textAlign = 'start';
    ctx.textBaseline = 'alphabetic';

    // 3. Smooth Sub-Pixel Continuous Pixel Waterfall (Calibrated Studio Palette)
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, wfTop, w, wfH);
    ctx.clip();

    const rh = wfH / WF_ROWS;
    const cellH = Math.max(1.5 * dpr, rh - 1.2 * dpr);
    const subY = -this.wfScrollOffset * rh;

    for (let r = 0; r < WF_ROWS; r++) {
      const y = wfTop + r * rh + subY;
      if (y + cellH < wfTop || y > wfTop + wfH) continue;
      const freshBoost = r === 0 && this.wfScrollOffset > 0.15 ? 1.12 : 1.0;

      for (let slot = 0; slot < ALIGNED_SLOTS; slot++) {
        const bin = Math.min(BINS - 1, slot + 2);
        const hopIdx = Math.floor(slot / 5);
        const dim = this.laneDim[hopIdx];
        const v = this.wfHistory[r][bin];
        const bx = slot * cw + 1.0 * dpr;

        if (v <= 0.045) {
          ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.012)' : 'rgba(24, 24, 27, 0.02)';
          ctx.fillRect(bx, y, segW, cellH);
          continue;
        }
        const aScale = Math.min(1.0, dim * freshBoost);
        if (v >= 0.72) {
          ctx.fillStyle = isDark
            ? `rgba(214, 102, 108, ${(0.86 * aScale).toFixed(3)})`
            : `rgba(190, 62, 72, ${(0.82 * aScale).toFixed(3)})`;
        } else if (v >= 0.43) {
          ctx.fillStyle = isDark
            ? `rgba(216, 168, 86, ${(0.80 * aScale).toFixed(3)})`
            : `rgba(184, 128, 38, ${(0.76 * aScale).toFixed(3)})`;
        } else if (v >= 0.22) {
          ctx.fillStyle = isDark
            ? `rgba(104, 174, 162, ${(0.68 * aScale).toFixed(3)})`
            : `rgba(54, 124, 114, ${(0.62 * aScale).toFixed(3)})`;
        } else {
          ctx.fillStyle = isDark
            ? `rgba(126, 152, 174, ${(0.34 * aScale).toFixed(3)})`
            : `rgba(71, 85, 105, ${(0.28 * aScale).toFixed(3)})`;
        }
        ctx.fillRect(bx, y, segW, cellH);
      }
    }
    ctx.restore();

    // Crisp monochrome hover outline
    for (let k = 0; k < 16; k++) {
      const hov = this.laneHover[k];
      if (hov > 0.03) {
        ctx.strokeStyle = isDark
          ? `rgba(255, 255, 255, ${(0.32 * hov).toFixed(3)})`
          : `rgba(24, 24, 27, ${(0.32 * hov).toFixed(3)})`;
        ctx.lineWidth = 1 * dpr;
        ctx.strokeRect(k * laneW + 0.5 * dpr, 0.5 * dpr, laneW - 1 * dpr, h - 1 * dpr);
      }
    }
  }

  public drawTopology(
    canvas: HTMLCanvasElement,
    timeSec: number,
    mainLabel: string,
    hasRepeater: boolean,
    slots: Array<{
      slot: number;
      name: string;
      rssi: number;
      relayPerSec: number;
      relaySharePct?: number;
      active: boolean;
      used: boolean;
    }>,
    isDark: boolean,
    relaying = false,
  ): void {
    const dpr = window.devicePixelRatio || 1;
    syncCanvasBackingSize(canvas, dpr);
    const w = canvas.width;
    const h = canvas.height;
    if (!w || !h) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, w, h);
    if (slots.length === 0) {
      ctx.fillStyle = '#71717a';
      ctx.font = `600 ${Math.round(12.5 * dpr)}px Inter, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText(tr('暂无已连接接收器或配对槽位'), w * 0.5, h * 0.5);
      ctx.textAlign = 'start';
      return;
    }

    const directStroke = isDark ? 'rgba(104, 174, 162, 0.50)' : 'rgba(54, 124, 114, 0.48)';
    const directPulse = isDark ? '#68aea2' : '#367c72';
    const relayStroke = isDark ? 'rgba(245, 158, 11, 0.56)' : 'rgba(217, 119, 6, 0.52)';
    const relayStandbyStroke = isDark ? 'rgba(212, 212, 216, 0.28)' : 'rgba(82, 82, 91, 0.24)';
    const relayPulse = isDark ? '#f59e0b' : '#d97706';

    const anySlotRelaying =
      hasRepeater &&
      slots.some((sl) => sl.active && (sl.relayPerSec > 0.5 || (sl.relaySharePct ?? 0) > 0.5));
    const backhaulActive = hasRepeater && (relaying || anySlotRelaying);

    const mainPos = { x: w * 0.145, y: hasRepeater ? h * 0.28 : h * 0.50 };
    const repPos = { x: w * 0.285, y: h * 0.65 };
    const sx = w * 0.49;

    // 1. Repeater -> Main backhaul link (relayed recovery packets only)
    if (hasRepeater) {
      ctx.save();
      ctx.strokeStyle = backhaulActive ? relayStroke : relayStandbyStroke;
      ctx.lineWidth = (backhaulActive ? 1.8 : 1.3) * dpr;
      if (!backhaulActive) {
        ctx.setLineDash([4 * dpr, 3.5 * dpr]);
      }
      ctx.beginPath();
      ctx.moveTo(repPos.x, repPos.y);
      ctx.lineTo(mainPos.x, mainPos.y);
      ctx.stroke();
      ctx.restore();

      if (backhaulActive) {
        const u = (timeSec * 0.95) % 1;
        const bx = repPos.x + (mainPos.x - repPos.x) * u;
        const by = repPos.y + (mainPos.y - repPos.y) * u;
        const ps = 4.6 * dpr;
        ctx.fillStyle = relayPulse;
        ctx.fillRect(bx - ps * 0.5, by - ps * 0.5, ps, ps);
      }
    }

    // 2. Per-slot parallel links:
    //    - Active trackers ALWAYS stream directly to the Main dongle (primary teal link).
    //    - When a repeater recovers missed packets for a slot, draw a parallel dashed amber
    //      recovery arc Tracker -> Repeater (which then forwards to Main along the backhaul).
    const topPad = hasRepeater ? 0.09 : 0.10;
    const spanY = hasRepeater ? 0.78 : 0.80;
    slots.forEach((sl, idx) => {
      const sy = h * (topPad + (idx / Math.max(1, slots.length - 1)) * spanY);
      const viaRep =
        hasRepeater &&
        sl.active &&
        (sl.relayPerSec > 0.5 || (sl.relaySharePct ?? 0) > 0.5);

      // 2a. Primary direct link: Tracker -> Main
      ctx.strokeStyle = !sl.active
        ? isDark
          ? 'rgba(255, 255, 255, 0.08)'
          : 'rgba(24, 24, 27, 0.10)'
        : directStroke;
      ctx.lineWidth = 1.3 * dpr;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(mainPos.x, mainPos.y);
      ctx.stroke();

      if (sl.active) {
        const u = (timeSec * 0.85 + idx * 0.13) % 1;
        const px = sx + (mainPos.x - sx) * u;
        const py = sy + (mainPos.y - sy) * u;
        const ps = 4.2 * dpr;
        ctx.fillStyle = directPulse;
        ctx.fillRect(px - ps * 0.5, py - ps * 0.5, ps, ps);
      }

      // 2b. Parallel relay recovery arc: Tracker -> Repeater (only for packets missed by Main)
      if (viaRep) {
        const cx = (sx + repPos.x) * 0.5;
        const cy = Math.max(sy, repPos.y) + 12 * dpr;
        ctx.save();
        ctx.strokeStyle = relayStroke;
        ctx.lineWidth = 1.25 * dpr;
        ctx.setLineDash([3.5 * dpr, 3 * dpr]);
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.quadraticCurveTo(cx, cy, repPos.x, repPos.y);
        ctx.stroke();
        ctx.restore();

        const u = (timeSec * 0.75 + idx * 0.19 + 0.35) % 1;
        const inv = 1 - u;
        const rx = inv * inv * sx + 2 * inv * u * cx + u * u * repPos.x;
        const ry = inv * inv * sy + 2 * inv * u * cy + u * u * repPos.y;
        const ps = 3.8 * dpr;
        ctx.fillStyle = relayPulse;
        ctx.fillRect(rx - ps * 0.5, ry - ps * 0.5, ps, ps);
      }

      // 2c. Slot node + crisp non-overlapping label
      const ns = 6.5 * dpr;
      ctx.fillStyle = sl.active
        ? directPulse
        : sl.used
          ? isDark
            ? '#a1a1aa'
            : '#52525b'
          : isDark
            ? '#27272a'
            : '#d4d4d8';
      ctx.fillRect(sx - ns * 0.5, sy - ns * 0.5, ns, ns);
      if (sl.active || sl.used) {
        ctx.strokeStyle = sl.active
          ? isDark
            ? 'rgba(244, 244, 245, 0.28)'
            : 'rgba(24, 24, 27, 0.22)'
          : isDark
            ? 'rgba(255, 255, 255, 0.14)'
            : 'rgba(24, 24, 27, 0.14)';
        ctx.lineWidth = 1 * dpr;
        ctx.strokeRect(
          sx - ns * 0.5 - 0.5 * dpr,
          sy - ns * 0.5 - 0.5 * dpr,
          ns + 1 * dpr,
          ns + 1 * dpr,
        );
      }

      const fontSize = Math.round(10 * dpr);
      ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Consolas, monospace`;
      const maxLabelW = Math.max(40 * dpr, w - (sx + 10 * dpr) - 6 * dpr);
      const relayTag = viaRep
        ? sl.relaySharePct && sl.relaySharePct >= 0.5
          ? msg(' 补{0}%', Math.round(sl.relaySharePct))
          : ` +${Math.round(sl.relayPerSec)}/s`
        : '';
      const rssiTxt = sl.active && sl.rssi ? ` ${sl.rssi}dBm` : sl.used ? tr(' 离线') : '';
      const suffix = `${rssiTxt}${relayTag}`;
      const suffixW = ctx.measureText(suffix).width;
      const prefixBase = `S${sl.slot} `;
      let nameTxt = sl.name;
      while (
        nameTxt.length > 2 &&
        ctx.measureText(`${prefixBase}${nameTxt}`).width + suffixW > maxLabelW
      ) {
        nameTxt = `${nameTxt.slice(0, Math.max(1, nameTxt.length - 2))}…`;
      }

      const labelX = sx + 9 * dpr;
      const labelY = sy + 3.5 * dpr;
      const mainPart = `${prefixBase}${nameTxt}${rssiTxt}`;
      ctx.fillStyle = sl.active
        ? isDark
          ? '#f4f4f5'
          : '#09090b'
        : isDark
          ? '#a1a1aa'
          : '#52525b';
      ctx.fillText(mainPart, labelX, labelY);

      if (relayTag) {
        const mainW = ctx.measureText(mainPart).width;
        ctx.fillStyle = relayPulse;
        ctx.fillText(relayTag, labelX + mainW, labelY);
      }
    });

    // 3. Main Dongle Hub Node
    const ms = 12 * dpr;
    ctx.fillStyle = isDark ? 'rgba(104, 174, 162, 0.14)' : 'rgba(54, 124, 114, 0.12)';
    ctx.fillRect(mainPos.x - ms, mainPos.y - ms, ms * 2, ms * 2);
    ctx.strokeStyle = isDark ? 'rgba(244, 244, 245, 0.28)' : 'rgba(24, 24, 27, 0.24)';
    ctx.lineWidth = 1.1 * dpr;
    ctx.strokeRect(
      mainPos.x - ms + 0.5 * dpr,
      mainPos.y - ms + 0.5 * dpr,
      ms * 2 - 1 * dpr,
      ms * 2 - 1 * dpr,
    );
    ctx.fillStyle = directPulse;
    ctx.fillRect(mainPos.x - ms * 0.46, mainPos.y - ms * 0.46, ms * 0.92, ms * 0.92);
    ctx.fillStyle = isDark ? '#f4f4f5' : '#18181b';
    ctx.font = `700 ${Math.round(11 * dpr)}px Inter, sans-serif`;
    ctx.textAlign = 'center';
    const shortMain = mainLabel.length > 14 ? `${mainLabel.slice(0, 12)}…` : mainLabel;
    ctx.fillText(shortMain, mainPos.x, mainPos.y - 17 * dpr);

    // 4. Repeater Node + bottom-left legend
    if (hasRepeater) {
      const rs = 10.5 * dpr;
      ctx.fillStyle = backhaulActive
        ? isDark
          ? 'rgba(245, 158, 11, 0.14)'
          : 'rgba(217, 119, 6, 0.10)'
        : isDark
          ? 'rgba(228, 228, 231, 0.10)'
          : 'rgba(39, 39, 42, 0.08)';
      ctx.fillRect(repPos.x - rs, repPos.y - rs, rs * 2, rs * 2);
      ctx.strokeStyle = backhaulActive
        ? relayStroke
        : isDark
          ? 'rgba(228, 228, 231, 0.34)'
          : 'rgba(39, 39, 42, 0.28)';
      ctx.lineWidth = 1.1 * dpr;
      ctx.strokeRect(
        repPos.x - rs + 0.5 * dpr,
        repPos.y - rs + 0.5 * dpr,
        rs * 2 - 1 * dpr,
        rs * 2 - 1 * dpr,
      );
      ctx.fillStyle = backhaulActive
        ? relayPulse
        : isDark
          ? '#d4d4d8'
          : '#3f3f46';
      ctx.fillRect(repPos.x - rs * 0.46, repPos.y - rs * 0.46, rs * 0.92, rs * 0.92);
      ctx.fillStyle = isDark ? '#e4e4e7' : '#18181b';
      ctx.font = `700 ${Math.round(10.5 * dpr)}px Inter, sans-serif`;
      ctx.fillText(backhaulActive ? tr('无线中继 · 补包') : tr('无线中继 · 待命'), repPos.x, repPos.y + 21 * dpr);

      // Compact bottom-left legend explaining parallel direct + relay recovery data paths
      const ly = h - 9 * dpr;
      const lx = 10 * dpr;
      ctx.textAlign = 'start';
      ctx.font = `600 ${Math.round(9.5 * dpr)}px Inter, sans-serif`;
      ctx.strokeStyle = directPulse;
      ctx.lineWidth = 2 * dpr;
      ctx.beginPath();
      ctx.moveTo(lx, ly - 3 * dpr);
      ctx.lineTo(lx + 11 * dpr, ly - 3 * dpr);
      ctx.stroke();
      ctx.fillStyle = isDark ? '#a1a1aa' : '#52525b';
      ctx.fillText(tr('直连主收'), lx + 14 * dpr, ly);

      const lx2 = lx + 26 * dpr + ctx.measureText(tr('直连主收')).width;
      ctx.save();
      ctx.strokeStyle = relayPulse;
      ctx.lineWidth = 2 * dpr;
      ctx.setLineDash([3 * dpr, 2 * dpr]);
      ctx.beginPath();
      ctx.moveTo(lx2, ly - 3 * dpr);
      ctx.lineTo(lx2 + 11 * dpr, ly - 3 * dpr);
      ctx.stroke();
      ctx.restore();
      ctx.fillText(tr('中继补包'), lx2 + 14 * dpr, ly);
    }
    ctx.textAlign = 'start';
  }
}
