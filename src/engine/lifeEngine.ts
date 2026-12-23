import { GLYPH_COUNT } from "./symbols";
import { buildVonkMask, type VonkMaskData } from "./vonkMask";

export const GRID_W = 640;
export const GRID_H = 320;
const GRID_SIZE = GRID_W * GRID_H;

// Texture RGBA encoding:
// R = brightness/fade (0..255)
// G = glyph index (0..63)
// B = palette coordinate (0..255)
// A = 0 for dead trail; 128..255 for alive cell (energy = (A - 128) / 127)
const ALIVE_ALPHA_BASE = 128;

export class LifeEngine {
  readonly width = GRID_W;
  readonly height = GRID_H;
  readonly vonk: VonkMaskData;
  readonly texData = new Uint8Array(GRID_SIZE * 4);
  // 3D depth extrusion texture:
  // R = upward vertical stack height (0..255)
  // G = downward vertical stack depth (0..255)
  // B = vertical spawn/decay energy (0..255)
  // A = per-column glyph seed for layered math symbols (0..255)
  readonly depthTexData = new Uint8Array(GRID_SIZE * 4);
  public depthDirty = true;

  // Core simulation state (zero allocations during stepping)
  private readonly state = new Uint8Array(GRID_SIZE);
  private readonly neighbors = new Uint8Array(GRID_SIZE);
  private readonly glyph = new Uint8Array(GRID_SIZE);
  private readonly colorIdx = new Uint8Array(GRID_SIZE);
  private readonly fade = new Uint8Array(GRID_SIZE);
  private readonly age = new Uint8Array(GRID_SIZE);
  private readonly killCooldown = new Uint8Array(GRID_SIZE);
  private readonly upHeight = new Uint8Array(GRID_SIZE);
  private readonly downDepth = new Uint8Array(GRID_SIZE);
  private readonly targetHeight = new Uint8Array(GRID_SIZE);

  // Active evaluation queue (exact incremental B3/S23 Game of Life)
  private evalList = new Int32Array(GRID_SIZE);
  private nextEvalList = new Int32Array(GRID_SIZE);
  private readonly evalFlag = new Uint8Array(GRID_SIZE);
  private readonly nextEvalFlag = new Uint8Array(GRID_SIZE);
  private evalCount = 0;

  // Pending state flips for the current generation
  private readonly toggleList = new Int32Array(GRID_SIZE);
  private readonly toggleNewState = new Uint8Array(GRID_SIZE);

  // Visual decay queue (only cells that are fading, newborn, or under killCooldown)
  private glowList = new Int32Array(GRID_SIZE);
  private nextGlowList = new Int32Array(GRID_SIZE);
  private readonly glowFlag = new Uint8Array(GRID_SIZE);
  private readonly nextGlowFlag = new Uint8Array(GRID_SIZE);
  private glowCount = 0;

  // Deterministic-feeling fast PRNG (xorshift32)
  private rng = 0x5f3759df;
  private cursorHue = 0;
  private generation = 0;
  private vitalCursor = 0;
  private edgeCursor = 0;
  public textureDirty = true;

  // Offsets for 8 neighbors
  private readonly nbOffsets = [
    -GRID_W - 1, -GRID_W, -GRID_W + 1,
    -1,                   1,
     GRID_W - 1,  GRID_W,  GRID_W + 1,
  ];

  constructor() {
    this.vonk = buildVonkMask(GRID_W, GRID_H);
    this.reset();
  }

  private rand(): number {
    let x = this.rng;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x >>> 0;
    return this.rng / 4294967296;
  }

  private randGlyph(): number {
    let x = this.rng;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x >>> 0;
    return this.rng & (GLYPH_COUNT - 1);
  }

  public getGeneration(): number {
    return this.generation;
  }

  private enqueueEval(idx: number): void {
    if (this.evalFlag[idx]) return;
    this.evalFlag[idx] = 1;
    this.evalList[this.evalCount++] = idx;
  }

  private enqueueNextEval(idx: number, nextCountRef: { n: number }): void {
    if (this.nextEvalFlag[idx]) return;
    this.nextEvalFlag[idx] = 1;
    this.nextEvalList[nextCountRef.n++] = idx;
  }

  private enqueueGlow(idx: number): void {
    if (this.glowFlag[idx]) return;
    this.glowFlag[idx] = 1;
    this.glowList[this.glowCount++] = idx;
  }

  private writePixel(idx: number): void {
    const o = idx * 4;
    this.texData[o] = this.fade[idx];
    this.texData[o + 1] = this.glyph[idx];
    this.texData[o + 2] = this.colorIdx[idx];
    if (this.state[idx]) {
      // Newborn energy = 127, decays toward 0 (steady glow)
      const energy = 255 - this.age[idx];
      this.texData[o + 3] = ALIVE_ALPHA_BASE + (energy >> 1);
    } else {
      this.texData[o + 3] = 0;
    }
    // Mirror 3D vertical height/depth into compact depth texture
    this.depthTexData[o] = this.upHeight[idx];
    this.depthTexData[o + 1] = this.downDepth[idx];
    this.depthTexData[o + 2] = this.state[idx] ? Math.min(255, 110 + (255 - this.age[idx])) : (this.upHeight[idx] >> 1);
    this.depthTexData[o + 3] = (this.glyph[idx] * 17 + (idx & 63)) & 255;
  }

  private setCellRaw(
    idx: number,
    alive: 0 | 1,
    customColor?: number,
    customGlyph?: number,
    instantFadeZero = false,
    applyKillCooldown = false
  ): void {
    const x = idx % GRID_W;
    const y = (idx - x) / GRID_W;
    if (x <= 0 || x >= GRID_W - 1 || y <= 0 || y >= GRID_H - 1) return;

    const prev = this.state[idx];
    if (prev !== alive) {
      this.state[idx] = alive;
      const delta = alive ? 1 : -1;
      for (let k = 0; k < 8; k++) {
        const n = idx + this.nbOffsets[k];
        this.neighbors[n] += delta;
        this.enqueueEval(n);
      }
      this.enqueueEval(idx);
    }

    if (alive) {
      this.fade[idx] = 255;
      this.age[idx] = prev ? Math.min(this.age[idx], 40) : 0;
      this.killCooldown[idx] = 0;
      this.glyph[idx] = customGlyph !== undefined ? customGlyph : this.randGlyph();
      if (customColor !== undefined) {
        this.colorIdx[idx] = customColor & 255;
      } else {
        const jitter = ((this.rand() - 0.5) * 26) | 0;
        this.colorIdx[idx] = (this.vonk.colorMap[idx] + jitter + 256) & 255;
      }
      // Each born cell gets an organic target spire height in the vertical axis
      this.targetHeight[idx] = 110 + ((this.rand() * 145) | 0);
      if (this.upHeight[idx] < 24) this.upHeight[idx] = 24;
      if (this.downDepth[idx] < 20) this.downDepth[idx] = 20;
    } else {
      this.targetHeight[idx] = 0;
      if (instantFadeZero) {
        this.fade[idx] = Math.min(this.fade[idx], 130); // quick void ember flash
        this.upHeight[idx] = Math.min(this.upHeight[idx], 80);
        this.downDepth[idx] = Math.min(this.downDepth[idx], 70);
      }
      if (applyKillCooldown) {
        this.killCooldown[idx] = 255;
      }
    }

    this.enqueueGlow(idx);
    this.writePixel(idx);
    this.textureDirty = true;
    this.depthDirty = true;
  }

  /**
   * Resets the entire grid and seeds VONK with dense, living mathematical motifs
   * plus a guaranteed vivid focal cluster right around the initial 100x zoom point.
   */
  public reset(): void {
    this.state.fill(0);
    this.neighbors.fill(0);
    this.fade.fill(0);
    this.age.fill(0);
    this.killCooldown.fill(0);
    this.upHeight.fill(0);
    this.downDepth.fill(0);
    this.targetHeight.fill(0);
    this.evalFlag.fill(0);
    this.nextEvalFlag.fill(0);
    this.glowFlag.fill(0);
    this.nextGlowFlag.fill(0);
    this.texData.fill(0);
    this.depthTexData.fill(0);
    this.depthDirty = true;

    this.evalCount = 0;
    this.glowCount = 0;
    this.generation = 0;
    this.vitalCursor = 0;
    this.edgeCursor = 0;
    this.rng = (Date.now() ^ 0x9e3779b9) >>> 0;

    // Pre-populate glyph/color defaults across the entire grid
    for (let i = 0; i < GRID_SIZE; i++) {
      this.glyph[i] = this.randGlyph();
      this.colorIdx[i] = this.vonk.colorMap[i];
    }

    // Seed VONK letters with optimal Game of Life soup density (~34% interior, ~40% edges)
    // so patterns thrive organically instead of choking from overpopulation.
    const { mask, letterIndices, edgeIndices } = this.vonk;
    for (let k = 0; k < letterIndices.length; k++) {
      const idx = letterIndices[k];
      const isEdge = mask[idx] === 2;
      const density = isEdge ? 0.40 : 0.34;
      if (this.rand() < density) {
        const jitter = ((this.rand() - 0.5) * 52) | 0;
        const c = (this.vonk.colorMap[idx] + jitter + 256) & 255;
        this.setCellRaw(idx, 1, c, this.randGlyph());
        // Vary initial age slightly so frame 1 has rich luminance depth
        this.age[idx] = (this.rand() * 120) | 0;
        this.writePixel(idx);
      }
    }

    // Clear a small breathing ring around the initial 100x focal point and stamp
    // a gorgeous period-3 Pulsar + surrounding active blinkers/sparks in vibrant
    // rainbow-distributed mathematical colors so frame 1..N are guaranteed lively!
    const fx = Math.round(this.vonk.focusPoint.x);
    const fy = Math.round(this.vonk.focusPoint.y);
    for (let dy = -8; dy <= 8; dy++) {
      for (let dx = -9; dx <= 9; dx++) {
        const x = fx + dx;
        const y = fy + dy;
        if (x < 2 || x >= GRID_W - 2 || y < 2 || y >= GRID_H - 2) continue;
        this.setCellRaw(y * GRID_W + x, 0, undefined, undefined, true, false);
        this.fade[y * GRID_W + x] = 0;
        this.writePixel(y * GRID_W + x);
      }
    }

    // Classic period-3 Pulsar centered at (fx, fy) — dances infinitely in B3/S23!
    const pulsarCoords: number[][] = [];
    const arm = [2, 3, 4];
    for (const a of arm) {
      for (const b of [1, 6]) {
        pulsarCoords.push([a, b], [-a, b], [a, -b], [-a, -b]);
        pulsarCoords.push([b, a], [-b, a], [b, -a], [-b, -a]);
      }
    }
    for (const [dx, dy] of pulsarCoords) {
      const x = fx + dx;
      const y = fy + dy;
      if (x < 2 || x >= GRID_W - 2 || y < 2 || y >= GRID_H - 2) continue;
      // Map angle/position cleanly around the full spectrum so every symbol pops!
      const angleHue = Math.round(((Math.atan2(dy, dx) / (Math.PI * 2)) + 0.5) * 255);
      this.setCellRaw(y * GRID_W + x, 1, angleHue, this.randGlyph());
      this.age[y * GRID_W + x] = 10;
      this.writePixel(y * GRID_W + x);
    }

    // Add a vivid bright center heart (2x2? No, lively blinker right inside the pulsar eye!)
    for (const [dx, dy] of [[-1, 0], [0, 0], [1, 0]] as const) {
      const x = fx + dx;
      const y = fy + dy;
      const hue = (128 + dx * 38) & 255;
      this.setCellRaw(y * GRID_W + x, 1, hue, this.randGlyph());
      this.age[y * GRID_W + x] = 0;
      this.writePixel(y * GRID_W + x);
    }

    // Re-color nearby cells around focal region so early zoom-out is rich & multicolor
    for (let dy = -26; dy <= 26; dy++) {
      for (let dx = -34; dx <= 34; dx++) {
        if (Math.abs(dx) <= 9 && Math.abs(dy) <= 8) continue;
        const x = fx + dx;
        const y = fy + dy;
        if (x < 2 || x >= GRID_W - 2 || y < 2 || y >= GRID_H - 2) continue;
        const idx = y * GRID_W + x;
        if (this.state[idx]) {
          const blendHue = (this.vonk.colorMap[idx] + dx * 4 + dy * 5 + 256) & 255;
          this.colorIdx[idx] = blendHue;
          this.writePixel(idx);
        }
      }
    }

    // Add a few roaming gliders outside VONK for deep-space mathematical life
    const gliders: readonly [number, number][] = [
      [1, 0], [2, 1], [0, 2], [1, 2], [2, 2],
    ];
    for (let g = 0; g < 22; g++) {
      const gx = (18 + this.rand() * (GRID_W - 36)) | 0;
      const gy = (14 + this.rand() * (GRID_H - 28)) | 0;
      const flipX = this.rand() < 0.5 ? 1 : -1;
      const flipY = this.rand() < 0.5 ? 1 : -1;
      const baseHue = (this.rand() * 256) | 0;
      for (const [ox, oy] of gliders) {
        const x = gx + ox * flipX;
        const y = gy + oy * flipY;
        if (x > 2 && x < GRID_W - 2 && y > 2 && y < GRID_H - 2) {
          this.setCellRaw(y * GRID_W + x, 1, (baseHue + ox * 10) & 255, this.randGlyph());
        }
      }
    }

    // Crisp rim highlight sparks along letter boundaries
    for (let k = 0; k < edgeIndices.length; k += 4) {
      const idx = edgeIndices[k];
      if (this.rand() < 0.58) {
        const jitter = ((this.rand() - 0.5) * 40) | 0;
        this.setCellRaw(idx, 1, (this.vonk.colorMap[idx] + jitter + 256) & 255, this.randGlyph());
      }
    }

    this.textureDirty = true;
  }

  /**
   * Advances Conway's Game of Life (B3/S23) by one generation using the
   * exact active-queue algorithm — zero allocations, O(active cells).
   */
  public step(): void {
    const count = this.evalCount;
    let toggleCount = 0;

    for (let i = 0; i < count; i++) {
      const idx = this.evalList[i];
      this.evalFlag[idx] = 0;

      const x = idx % GRID_W;
      const y = (idx - x) / GRID_W;
      if (x <= 0 || x >= GRID_W - 1 || y <= 0 || y >= GRID_H - 1) continue;

      const alive = this.state[idx];
      const n = this.neighbors[idx];

      if (alive) {
        if (n !== 2 && n !== 3) {
          this.toggleList[toggleCount] = idx;
          this.toggleNewState[toggleCount] = 0;
          toggleCount++;
        }
      } else {
        if (n === 3) {
          this.toggleList[toggleCount] = idx;
          this.toggleNewState[toggleCount] = 1;
          toggleCount++;
        }
      }
    }

    this.evalCount = 0;

    // Apply all toggles simultaneously
    const nextRef = { n: 0 };
    const { mask, colorMap } = this.vonk;

    for (let i = 0; i < toggleCount; i++) {
      const idx = this.toggleList[i];
      const newState = this.toggleNewState[i];
      if (this.state[idx] === newState) continue;

      this.state[idx] = newState;
      const delta = newState ? 1 : -1;

      if (newState) {
        // Born! Pick a fresh mathematical symbol and inherit/blend a neighbor hue
        this.fade[idx] = 255;
        this.age[idx] = 0;
        this.glyph[idx] = this.randGlyph();

        // Inherit hue from a live neighbor (outside letters) or blend with VONK spectrum
        let hueSum = 0;
        let hueCount = 0;
        for (let k = 0; k < 8; k++) {
          const nIdx = idx + this.nbOffsets[k];
          if (this.state[nIdx] && nIdx !== idx) {
            hueSum += this.colorIdx[nIdx];
            hueCount++;
          }
          this.neighbors[nIdx] += delta;
          this.enqueueNextEval(nIdx, nextRef);
        }

        if (mask[idx] > 0) {
          const jitter = ((this.rand() - 0.5) * 44) | 0;
          this.colorIdx[idx] = (colorMap[idx] + jitter + 256) & 255;
        } else if (hueCount > 0) {
          const jitter = ((this.rand() - 0.5) * 18) | 0;
          this.colorIdx[idx] = ((hueSum / hueCount) + jitter + 256) & 255;
        } else {
          this.colorIdx[idx] = colorMap[idx];
        }
      } else {
        // Died — keep fade so phosphorescent afterglow trails smoothly
        for (let k = 0; k < 8; k++) {
          const nIdx = idx + this.nbOffsets[k];
          this.neighbors[nIdx] += delta;
          this.enqueueNextEval(nIdx, nextRef);
        }
      }

      this.enqueueNextEval(idx, nextRef);
      this.enqueueGlow(idx);
      this.writePixel(idx);
    }

    // Swap active evaluation lists
    const tmpList = this.evalList;
    this.evalList = this.nextEvalList;
    this.nextEvalList = tmpList;

    // Clear flags in the swapped-in list and move them to evalFlag
    for (let i = 0; i < nextRef.n; i++) {
      const idx = this.evalList[i];
      this.nextEvalFlag[idx] = 0;
      this.evalFlag[idx] = 1;
    }
    this.evalCount = nextRef.n;

    // Subtle letterform vitality sparks keep VONK alive and unmistakably readable
    // forever while fully respecting user-killed regions (killCooldown > 0).
    this.injectVonkVitality();

    this.generation++;
    this.textureDirty = true;
    this.depthDirty = true;
  }

  private injectVonkVitality(): void {
    const { letterIndices, edgeIndices, colorMap } = this.vonk;
    const len = letterIndices.length;
    if (len === 0) return;

    // Check a slice of interior cells each generation (~2.8% of the letterform)
    const sampleCount = Math.min(820, Math.max(160, (len * 0.028) | 0));
    const stride = 97; // coprime-ish jump for uniform coverage without striping
    for (let s = 0; s < sampleCount; s++) {
      const idx = letterIndices[this.vitalCursor];
      this.vitalCursor = (this.vitalCursor + stride) % len;

      if (this.killCooldown[idx] > 0 || this.state[idx]) continue;

      // Ignite tiny authentic seeds where a region inside VONK has gone sparse
      const n = this.neighbors[idx];
      if (n === 0 && this.rand() < 0.14) {
        const jitter = ((this.rand() - 0.5) * 42) | 0;
        const c = (colorMap[idx] + jitter + 256) & 255;
        this.setCellRaw(idx, 1, c, this.randGlyph());
        if (idx + 1 < GRID_SIZE && this.vonk.mask[idx + 1] > 0 && !this.killCooldown[idx + 1]) {
          this.setCellRaw(idx + 1, 1, c, this.randGlyph());
        }
        if (idx + GRID_W < GRID_SIZE && this.vonk.mask[idx + GRID_W] > 0 && !this.killCooldown[idx + GRID_W]) {
          this.setCellRaw(idx + GRID_W, 1, c, this.randGlyph());
        }
      } else if (n === 2 && this.rand() < 0.09) {
        this.setCellRaw(idx, 1, (colorMap[idx] + ((this.rand() - 0.5) * 34)) & 255, this.randGlyph());
      }
    }

    // Gentle edge shimmer preserves razor-crisp "VONK" silhouette
    const eLen = edgeIndices.length;
    if (eLen > 0) {
      const edgeSamples = Math.min(340, (eLen * 0.045) | 0);
      for (let s = 0; s < edgeSamples; s++) {
        const idx = edgeIndices[this.edgeCursor];
        this.edgeCursor = (this.edgeCursor + 61) % eLen;
        if (this.killCooldown[idx] > 0 || this.state[idx]) continue;
        if (this.neighbors[idx] <= 2 && this.rand() < 0.24) {
          const jitter = ((this.rand() - 0.5) * 34) | 0;
          this.setCellRaw(idx, 1, (colorMap[idx] + jitter + 256) & 255, this.randGlyph());
        }
      }
    }
  }

  /**
   * Runs every render frame (60fps) on only cells in glowList so birth flashes,
   * death trails, and killCooldown decay look liquid-smooth with minimal CPU cost.
   */
  public updateVisuals(dtSeconds: number): void {
    const dt = Math.min(0.05, Math.max(0.001, dtSeconds));
    const ageStep = Math.max(1, Math.round(dt * 310));
    const fadeStep = Math.max(1, Math.round(dt * 280));
    const fastKillFadeStep = Math.max(2, Math.round(dt * 520));
    const cooldownStep = Math.max(1, Math.round(dt * 22)); // ~11.5s recovery

    let nextCount = 0;
    let changed = false;

    for (let i = 0; i < this.glowCount; i++) {
      const idx = this.glowList[i];
      this.glowFlag[idx] = 0;

      if (this.state[idx]) {
        let a = this.age[idx];
        let keep = false;
        if (a < 255) {
          a = Math.min(255, a + ageStep);
          this.age[idx] = a;
          changed = true;
          keep = true;
        }
        // Smoothly grow 3D vertical stack toward targetHeight while alive
        const tgt = this.targetHeight[idx] || 180;
        const growStep = Math.max(1, Math.round(dt * 95));
        if (this.upHeight[idx] < tgt) {
          this.upHeight[idx] = Math.min(tgt, this.upHeight[idx] + growStep);
          changed = true;
          keep = true;
        }
        const downTgt = (tgt * 0.85) | 0;
        if (this.downDepth[idx] < downTgt) {
          this.downDepth[idx] = Math.min(downTgt, this.downDepth[idx] + growStep);
          changed = true;
          keep = true;
        }
        if (keep) {
          this.writePixel(idx);
          if (!this.nextGlowFlag[idx]) {
            this.nextGlowFlag[idx] = 1;
            this.nextGlowList[nextCount++] = idx;
          }
        }
      } else {
        let f = this.fade[idx];
        let kc = this.killCooldown[idx];
        let uh = this.upHeight[idx];
        let dd = this.downDepth[idx];
        const decayStep = Math.max(1, Math.round(dt * (kc > 0 ? 280 : 120)));
        if (f > 0) {
          const stepAmt = kc > 0 ? fastKillFadeStep : fadeStep;
          f = f > stepAmt ? f - stepAmt : 0;
          this.fade[idx] = f;
          changed = true;
        }
        if (uh > 0) {
          uh = uh > decayStep ? uh - decayStep : 0;
          this.upHeight[idx] = uh;
          changed = true;
        }
        if (dd > 0) {
          dd = dd > decayStep ? dd - decayStep : 0;
          this.downDepth[idx] = dd;
          changed = true;
        }
        if (kc > 0) {
          kc = kc > cooldownStep ? kc - cooldownStep : 0;
          this.killCooldown[idx] = kc;
        }
        if (changed) {
          this.writePixel(idx);
        }
        if ((f > 0 || kc > 0 || uh > 0 || dd > 0) && !this.nextGlowFlag[idx]) {
          this.nextGlowFlag[idx] = 1;
          this.nextGlowList[nextCount++] = idx;
        }
      }
    }

    const tmp = this.glowList;
    this.glowList = this.nextGlowList;
    this.nextGlowList = tmp;

    for (let i = 0; i < nextCount; i++) {
      const idx = this.glowList[i];
      this.nextGlowFlag[idx] = 0;
      this.glowFlag[idx] = 1;
    }
    this.glowCount = nextCount;

    if (changed) {
      this.textureDirty = true;
      this.depthDirty = true;
    }
  }

  /**
   * Stamps a continuous spawn or kill stroke between two grid points so
   * even ultra-fast mouse flicks or finger swipes never leave gaps.
   */
  public applyStroke(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    radius: number,
    mode: "spawn" | "kill"
  ): void {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dist = Math.hypot(dx, dy);
    const step = Math.max(0.5, radius * 0.45);
    const steps = Math.max(1, Math.min(64, Math.ceil(dist / step)));

    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      this.applyBrush(x0 + dx * t, y0 + dy * t, radius, mode);
    }
  }

  public applyBrush(
    cx: number,
    cy: number,
    radius: number,
    mode: "spawn" | "kill"
  ): void {
    const r = Math.max(0.75, radius);
    const rInt = Math.ceil(r);
    const r2 = r * r;

    const minX = Math.max(1, Math.floor(cx - rInt));
    const maxX = Math.min(GRID_W - 2, Math.ceil(cx + rInt));
    const minY = Math.max(1, Math.floor(cy - rInt));
    const maxY = Math.min(GRID_H - 2, Math.ceil(cy + rInt));

    if (mode === "spawn") {
      this.cursorHue = (this.cursorHue + 1.6) % 256;
      const baseHue = this.cursorHue | 0;

      for (let y = minY; y <= maxY; y++) {
        const dy = y - cy;
        const rowOff = y * GRID_W;
        for (let x = minX; x <= maxX; x++) {
          const dx = x - cx;
          const d2 = dx * dx + dy * dy;
          if (d2 > r2) continue;

          const falloff = 1 - Math.sqrt(d2) / (r + 0.001);
          const prob = r <= 1.6 ? 0.92 : 0.42 + falloff * 0.48;
          if (this.rand() < prob) {
            const hue = (baseHue + ((dx + dy) * 3) + 256) & 255;
            this.setCellRaw(rowOff + x, 1, hue, this.randGlyph());
          }
        }
      }
    } else {
      for (let y = minY; y <= maxY; y++) {
        const dy = y - cy;
        const rowOff = y * GRID_W;
        for (let x = minX; x <= maxX; x++) {
          const dx = x - cx;
          if (dx * dx + dy * dy > r2) continue;
          const idx = rowOff + x;
          this.setCellRaw(idx, 0, undefined, undefined, true, true);
        }
      }
    }
  }

  /**
   * Subtle gentle spark under moving cursor when hovering without pressing.
   */
  public spawnHoverSpark(cx: number, cy: number): void {
    const ix = Math.round(cx);
    const iy = Math.round(cy);
    if (ix < 2 || ix >= GRID_W - 2 || iy < 2 || iy >= GRID_H - 2) return;
    this.cursorHue = (this.cursorHue + 2.5) % 256;
    const idx = iy * GRID_W + ix;
    if (!this.state[idx]) {
      this.fade[idx] = Math.max(this.fade[idx], 160);
      this.glyph[idx] = this.randGlyph();
      this.colorIdx[idx] = this.cursorHue | 0;
      this.enqueueGlow(idx);
      this.writePixel(idx);
      this.textureDirty = true;
    }
  }

  /**
   * Returns current sample hue around cursor for synced visual reticle feedback.
   */
  public getCursorHue(): number {
    return this.cursorHue / 255;
  }
}
