import { useCallback, useEffect, useRef, useState } from "react";
import {
  Box,
  Eraser,
  Maximize2,
  Menu,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { LifeEngine } from "@/engine/lifeEngine";
import { LifeRenderer, type CameraState, type PointerOverlay } from "@/engine/webglRenderer";

type BrushMode = "spawn" | "kill";

const INITIAL_ZOOM = 100.0;
const MIN_ZOOM = 0.72;
const MAX_ZOOM = 140.0;
const HOLD_ZOOM_SECONDS = 1.4; // Let visitor admire living math symbols up close
const ZOOM_OUT_DURATION_SECONDS = 15.0; // Total time to finish 100x zoom-out reveal
const WAIT_BEFORE_3D_SECONDS = 30.0; // Wait 30s after first zoom-out before rotating in 3D
const ROTATE_3D_RAMP_SECONDS = 4.5; // Smooth transition into tilted 3D Z-axis view
const SIM_STEP_INTERVAL = 1 / 11; // Crisp, hypnotic ~11 generations per second

function computeBaseScale(
  width: number,
  height: number,
  vonkW: number,
  vonkH: number
): number {
  const isPortrait = height > width;
  const fitW = (width * (isPortrait ? 0.90 : 0.86)) / vonkW;
  const fitH = (height * 0.72) / vonkH;
  return Math.max(0.25, Math.min(fitW, fitH));
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<LifeEngine | null>(null);
  const rendererRef = useRef<LifeRenderer | null>(null);

  const [brushMode, setBrushMode] = useState<BrushMode>("spawn");
  const [paused, setPaused] = useState(false);

  // Mutable animation & input refs (zero React re-renders inside 60fps loop)
  const brushModeRef = useRef<BrushMode>("spawn");
  const pausedRef = useRef(false);
  const baseScaleRef = useRef(1);
  const cameraRef = useRef<CameraState>({
    x: 320,
    y: 160,
    zoom: INITIAL_ZOOM,
    rotZ: 0,
    tiltX: 0,
  });

  // Cinematic 15s zoom-out + 30s wait + 3D rotation timeline
  const timelineRef = useRef({
    autoZoomActive: true,
    elapsed: 0,
    force3D: false,
    force3DElapsed: 0,
  });

  // Keep autoZoomRef alias for minimal changes in wheel/pinch handlers
  const autoZoomRef = useRef({
    active: true,
    elapsed: 0,
  });

  // Smooth manual zoom target (used for wheel / "Jump to full view")
  const zoomTargetRef = useRef<{
    active: boolean;
    zoom: number;
    x: number;
    y: number;
    speed: number;
  }>({
    active: false,
    zoom: 1,
    x: 320,
    y: 160,
    speed: 7,
  });

  const pointerRef = useRef<PointerOverlay>({
    active: false,
    x: 0,
    y: 0,
    radiusPx: 26,
    mode: "spawn",
    pressing: false,
  });

  const activePointersRef = useRef<
    Map<number, { x: number; y: number; mode: BrushMode }>
  >(new Map());
  const lastGridPointRef = useRef<{ x: number; y: number } | null>(null);
  const pinchStateRef = useRef<{
    dist: number;
    midX: number;
    midY: number;
  } | null>(null);

  useEffect(() => {
    brushModeRef.current = brushMode;
    pointerRef.current.mode = brushMode;
  }, [brushMode]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  const screenToGrid = useCallback((sx: number, sy: number) => {
    const renderer = rendererRef.current;
    const vw = renderer ? renderer.getViewport().width : window.innerWidth;
    const vh = renderer ? renderer.getViewport().height : window.innerHeight;
    const cam = cameraRef.current;
    const cellPx = baseScaleRef.current * cam.zoom;
    return {
      x: cam.x + (sx - vw * 0.5) / cellPx,
      y: cam.y + (sy - vh * 0.5) / cellPx,
      cellPx,
    };
  }, []);

  const resetFromInitialZoom = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;

    engine.reset();
    cameraRef.current.x = engine.vonk.focusPoint.x;
    cameraRef.current.y = engine.vonk.focusPoint.y;
    cameraRef.current.zoom = INITIAL_ZOOM;
    cameraRef.current.rotZ = 0;
    cameraRef.current.tiltX = 0;
    autoZoomRef.current.active = true;
    autoZoomRef.current.elapsed = 0;
    timelineRef.current = {
      autoZoomActive: true,
      elapsed: 0,
      force3D: false,
      force3DElapsed: 0,
    };
    zoomTargetRef.current.active = false;
    setPaused(false);
    pausedRef.current = false;
  }, []);

  const jumpToFullView = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    autoZoomRef.current.active = false;
    timelineRef.current.force3D = false;
    timelineRef.current.elapsed = ZOOM_OUT_DURATION_SECONDS;
    cameraRef.current.rotZ = 0;
    cameraRef.current.tiltX = 0;
    zoomTargetRef.current = {
      active: true,
      zoom: 1.0,
      x: engine.vonk.bounds.centerX,
      y: engine.vonk.bounds.centerY,
      speed: 5.5,
    };
  }, []);

  const jumpTo3DView = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    autoZoomRef.current.active = false;
    timelineRef.current.force3D = true;
    timelineRef.current.force3DElapsed = 0;
    zoomTargetRef.current = {
      active: true,
      zoom: 0.92,
      x: engine.vonk.bounds.centerX,
      y: engine.vonk.bounds.centerY,
      speed: 4.5,
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const engine = new LifeEngine();
    const renderer = new LifeRenderer(canvas, engine);
    engineRef.current = engine;
    rendererRef.current = renderer;

    const updateSize = () => {
      const { width, height } = renderer.resize();
      baseScaleRef.current = computeBaseScale(
        width,
        height,
        engine.vonk.bounds.width,
        engine.vonk.bounds.height
      );
    };
    updateSize();

    // Start tightly zoomed in (100x scale) on a dense evolving cluster inside "VONK"
    cameraRef.current = {
      x: engine.vonk.focusPoint.x,
      y: engine.vonk.focusPoint.y,
      zoom: INITIAL_ZOOM,
      rotZ: 0,
      tiltX: 0,
    };
    autoZoomRef.current = {
      active: true,
      elapsed: 0,
    };
    timelineRef.current = {
      autoZoomActive: true,
      elapsed: 0,
      force3D: false,
      force3DElapsed: 0,
    };

    const handleResize = () => updateSize();
    window.addEventListener("resize", handleResize);
    window.addEventListener("orientationchange", handleResize);

    // --- Main 60fps animation & simulation loop ---
    let rafId = 0;
    let lastTime = performance.now();
    let elapsedTotal = 0;
    let simAccumulator = 0;

    const loop = (now: number) => {
      const rawDt = (now - lastTime) * 0.001;
      lastTime = now;
      const dt = Math.min(0.05, Math.max(0.001, rawDt));
      elapsedTotal += dt;

      const cam = cameraRef.current;

      // 1) Cinematic logarithmic 100x -> 1x zoom-out revealing full "VONK" at ~15s,
      //    then wait 30s and rotate on the Z axis + perspective tilt to reveal 3D vertical layers
      timelineRef.current.elapsed += dt;
      const totalT = timelineRef.current.elapsed;

      if (autoZoomRef.current.active) {
        autoZoomRef.current.elapsed += dt;
        const t = autoZoomRef.current.elapsed;

        if (t <= HOLD_ZOOM_SECONDS) {
          cam.zoom = INITIAL_ZOOM;
          cam.x = engine.vonk.focusPoint.x + Math.sin(t * 0.9) * 0.35;
          cam.y = engine.vonk.focusPoint.y + Math.cos(t * 0.7) * 0.25;
        } else {
          const span = Math.max(0.1, ZOOM_OUT_DURATION_SECONDS - HOLD_ZOOM_SECONDS);
          const p = Math.min(1, (t - HOLD_ZOOM_SECONDS) / span);
          const eased = easeInOutCubic(p);

          cam.zoom = Math.exp(
            Math.log(INITIAL_ZOOM) + (Math.log(1.0) - Math.log(INITIAL_ZOOM)) * eased
          );

          const panEase = easeInOutCubic(Math.min(1, p * 1.15));
          cam.x =
            engine.vonk.focusPoint.x +
            (engine.vonk.bounds.centerX - engine.vonk.focusPoint.x) * panEase;
          cam.y =
            engine.vonk.focusPoint.y +
            (engine.vonk.bounds.centerY - engine.vonk.focusPoint.y) * panEase;

          if (p >= 1) {
            autoZoomRef.current.active = false;
            cam.zoom = 1.0;
            cam.x = engine.vonk.bounds.centerX;
            cam.y = engine.vonk.bounds.centerY;
          }
        }
      } else if (zoomTargetRef.current.active) {
        const tgt = zoomTargetRef.current;
        const k = 1 - Math.exp(-tgt.speed * dt);
        const logZoom = Math.log(cam.zoom);
        const logTarget = Math.log(tgt.zoom);
        cam.zoom = Math.exp(logZoom + (logTarget - logZoom) * k);
        cam.x += (tgt.x - cam.x) * k;
        cam.y += (tgt.y - cam.y) * k;

        if (
          Math.abs(cam.zoom - tgt.zoom) < 0.005 * tgt.zoom &&
          Math.hypot(cam.x - tgt.x, cam.y - tgt.y) < 0.1
        ) {
          cam.zoom = tgt.zoom;
          cam.x = tgt.x;
          cam.y = tgt.y;
          tgt.active = false;
        }
      }

      // Smooth 3D rotation reveal after the 30-second wait (or immediately via menu)
      const start3DAt = ZOOM_OUT_DURATION_SECONDS + WAIT_BEFORE_3D_SECONDS;
      if (timelineRef.current.force3D || totalT >= start3DAt) {
        if (timelineRef.current.force3D) {
          timelineRef.current.force3DElapsed += dt;
        }
        const t3d = timelineRef.current.force3D
          ? timelineRef.current.force3DElapsed
          : totalT - start3DAt;
        const ramp = easeInOutCubic(Math.min(1, t3d / ROTATE_3D_RAMP_SECONDS));
        cam.tiltX = ramp * 0.64; // ~36 deg perspective tilt reveals vertical Z stack
        cam.rotZ = ramp * (Math.sin(t3d * 0.24) * 0.34); // gentle continuous Z-axis rotation
      } else {
        cam.tiltX += (0 - cam.tiltX) * Math.min(1, dt * 6);
        cam.rotZ += (0 - cam.rotZ) * Math.min(1, dt * 6);
      }

      // Keep camera gently bounded near the simulation field
      cam.x = Math.max(8, Math.min(engine.width - 8, cam.x));
      cam.y = Math.max(8, Math.min(engine.height - 8, cam.y));

      // 2) Step Conway's Game of Life on fixed cadence
      if (!pausedRef.current) {
        simAccumulator += dt;
        // Clamp steps per frame so tab-switch resume never stalls
        let steps = 0;
        while (simAccumulator >= SIM_STEP_INTERVAL && steps < 2) {
          engine.step();
          simAccumulator -= SIM_STEP_INTERVAL;
          steps++;
        }
        if (steps === 2) simAccumulator = 0;
      }

      // 3) Smooth 60fps fade trails & birth flashes
      engine.updateVisuals(dt);

      // 4) Dynamic brush reticle size feels natural at every zoom scale
      const cellPx = baseScaleRef.current * cam.zoom;
      const reticlePx = Math.max(18, Math.min(64, 24 + Math.min(cellPx * 0.6, 36)));
      pointerRef.current.radiusPx = reticlePx;

      // 5) Render single GPU draw call
      renderer.render(engine, cam, cellPx, elapsedTotal, pointerRef.current);

      rafId = requestAnimationFrame(loop);
    };

    rafId = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("orientationchange", handleResize);
      renderer.dispose();
    };
  }, []);

  // --- Fast Pointer & Multi-Touch Handlers ---
  const computeBrushRadiusCells = useCallback((cellPx: number, mode: BrushMode) => {
    // Keep brush physically comfortable on screen across 1x..100x zoom!
    const desiredPx = mode === "kill" ? 30 : 22;
    return Math.max(0.85, Math.min(18, desiredPx / Math.max(0.5, cellPx)));
  }, []);

  const getEffectiveMode = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>): BrushMode => {
      if (e.button === 2 || (e.buttons & 2) !== 0 || e.shiftKey || e.altKey) {
        return "kill";
      }
      return brushModeRef.current;
    },
    []
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const engine = engineRef.current;
      if (!engine) return;

      e.currentTarget.setPointerCapture(e.pointerId);
      const rect = e.currentTarget.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const mode = getEffectiveMode(e);

      activePointersRef.current.set(e.pointerId, { x: sx, y: sy, mode });

      // Two-finger pinch-to-zoom on mobile/touchscreens
      if (activePointersRef.current.size === 2) {
        autoZoomRef.current.active = false;
        zoomTargetRef.current.active = false;
        const pts = Array.from(activePointersRef.current.values());
        pinchStateRef.current = {
          dist: Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)),
          midX: (pts[0].x + pts[1].x) * 0.5,
          midY: (pts[0].y + pts[1].y) * 0.5,
        };
        lastGridPointRef.current = null;
        pointerRef.current.active = false;
        return;
      }

      const g = screenToGrid(sx, sy);
      const r = computeBrushRadiusCells(g.cellPx, mode);
      engine.applyBrush(g.x, g.y, r, mode);
      lastGridPointRef.current = { x: g.x, y: g.y };

      pointerRef.current.active = true;
      pointerRef.current.pressing = true;
      pointerRef.current.x = sx;
      pointerRef.current.y = sy;
      pointerRef.current.mode = mode;
    },
    [computeBrushRadiusCells, getEffectiveMode, screenToGrid]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const engine = engineRef.current;
      if (!engine) return;

      const rect = e.currentTarget.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      // Update active pointer if tracked
      const existing = activePointersRef.current.get(e.pointerId);
      if (existing) {
        existing.x = sx;
        existing.y = sy;
      }

      // Handle 2-finger pinch zoom & pan on mobile
      if (activePointersRef.current.size >= 2 && pinchStateRef.current) {
        const pts = Array.from(activePointersRef.current.values());
        const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const midX = (pts[0].x + pts[1].x) * 0.5;
        const midY = (pts[0].y + pts[1].y) * 0.5;

        const prev = pinchStateRef.current;
        const cam = cameraRef.current;
        const prevCellPx = baseScaleRef.current * cam.zoom;

        // Pan by midpoint delta
        cam.x -= (midX - prev.midX) / prevCellPx;
        cam.y -= (midY - prev.midY) / prevCellPx;

        // Zoom anchored around midpoint
        const zoomFactor = dist / prev.dist;
        cam.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, cam.zoom * zoomFactor));

        pinchStateRef.current = { dist, midX, midY };
        return;
      }

      const mode = existing
        ? (e.shiftKey || e.altKey || (e.buttons & 2) !== 0 ? "kill" : existing.mode)
        : (e.shiftKey || e.altKey ? "kill" : brushModeRef.current);

      pointerRef.current.active = e.pointerType === "mouse" || activePointersRef.current.size > 0;
      pointerRef.current.x = sx;
      pointerRef.current.y = sy;
      pointerRef.current.mode = mode;

      const g = screenToGrid(sx, sy);

      if (activePointersRef.current.size === 1 && existing) {
        pointerRef.current.pressing = true;
        const r = computeBrushRadiusCells(g.cellPx, mode);
        const last = lastGridPointRef.current;
        if (last) {
          engine.applyStroke(last.x, last.y, g.x, g.y, r, mode);
        } else {
          engine.applyBrush(g.x, g.y, r, mode);
        }
        lastGridPointRef.current = { x: g.x, y: g.y };
      } else if (e.pointerType === "mouse") {
        pointerRef.current.pressing = false;
        // Subtle ephemeral math spark trailing the hovering cursor
        engine.spawnHoverSpark(g.x, g.y);
      }
    },
    [computeBrushRadiusCells, screenToGrid]
  );

  const handlePointerUp = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    activePointersRef.current.delete(e.pointerId);
    if (activePointersRef.current.size < 2) {
      pinchStateRef.current = null;
    }
    if (activePointersRef.current.size === 0) {
      lastGridPointRef.current = null;
      pointerRef.current.pressing = false;
      if (e.pointerType !== "mouse") {
        pointerRef.current.active = false;
      }
    }
  }, []);

  const handlePointerLeave = useCallback(() => {
    if (activePointersRef.current.size === 0) {
      pointerRef.current.active = false;
    }
  }, []);

  // Cursor-centered smooth scroll wheel / trackpad zoom
  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLCanvasElement>) => {
      const renderer = rendererRef.current;
      if (!renderer) return;

      autoZoomRef.current.active = false;
      zoomTargetRef.current.active = false;

      const rect = e.currentTarget.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const { width: vw, height: vh } = renderer.getViewport();

      const cam = cameraRef.current;
      const oldCellPx = baseScaleRef.current * cam.zoom;
      const anchorX = cam.x + (sx - vw * 0.5) / oldCellPx;
      const anchorY = cam.y + (sy - vh * 0.5) / oldCellPx;

      const factor = Math.exp(-e.deltaY * 0.0018);
      const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, cam.zoom * factor));
      const newCellPx = baseScaleRef.current * nextZoom;

      cam.zoom = nextZoom;
      cam.x = anchorX - (sx - vw * 0.5) / newCellPx;
      cam.y = anchorY - (sy - vh * 0.5) / newCellPx;
    },
    []
  );

  // Keyboard shortcuts: R to reset, Space to pause/resume
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "r" || e.key === "R") {
        resetFromInitialZoom();
      } else if (e.key === " ") {
        e.preventDefault();
        setPaused((p) => !p);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [resetFromInitialZoom]);

  return (
    <main className="relative h-dvh w-screen overflow-hidden bg-[#04060d]">
      <canvas
        ref={canvasRef}
        className="block h-full w-full touch-none cursor-crosshair"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={handlePointerLeave}
        onWheel={handleWheel}
        onContextMenu={(e) => e.preventDefault()}
        aria-label="Interactive Game of Life spelling VONK in colored mathematical symbols"
      />

      {/* Only UI control on the page: shadcn menu button at bottom-right */}
      <div className="pointer-events-none fixed right-[max(1.25rem,env(safe-area-inset-right))] bottom-[max(1.25rem,env(safe-area-inset-bottom))] z-20">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="icon"
              aria-label="Open menu"
              className="pointer-events-auto size-11 rounded-full border-white/15 bg-zinc-950/65 text-zinc-100 shadow-lg shadow-black/50 backdrop-blur-xl transition-transform hover:scale-105 hover:border-cyan-400/45 hover:bg-zinc-900/80 hover:text-cyan-200 active:scale-95"
            >
              <Menu className="size-5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="top" sideOffset={12} className="w-56">
            <DropdownMenuLabel>jrvonk.com</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={resetFromInitialZoom}>
              <RotateCcw className="size-4 text-cyan-400" />
              <span>Reset from initial zoom</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={jumpToFullView}>
              <Maximize2 className="size-4 text-zinc-400" />
              <span>View full VONK</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={jumpTo3DView}>
              <Box className="size-4 text-violet-400" />
              <span>Rotate to 3D view</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setPaused((p) => !p)}>
              {paused ? (
                <Play className="size-4 text-emerald-400" />
              ) : (
                <Pause className="size-4 text-amber-400" />
              )}
              <span>{paused ? "Resume evolution" : "Pause evolution"}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Cursor / Touch</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={brushMode}
              onValueChange={(v) => setBrushMode(v as BrushMode)}
            >
              <DropdownMenuRadioItem value="spawn">
                <Sparkles className="size-4 text-cyan-400" />
                <span>Spawn life</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="kill">
                <Eraser className="size-4 text-rose-400" />
                <span>Kill section</span>
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </main>
  );
}
