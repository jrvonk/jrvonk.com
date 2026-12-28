import { ATLAS_COLS, ATLAS_ROWS, MATH_SYMBOLS, createGlyphAtlasCanvas, samplePaletteRGB } from "./symbols";
import type { LifeEngine } from "./lifeEngine";

export interface CameraState {
  x: number; // grid coordinate at viewport center
  y: number;
  zoom: number; // 1.0 = full VONK reveal, 100.0 = 100x zoomed in
  rotZ: number; // Z-axis rotation in radians
  tiltX: number; // perspective pitch tilt in radians (reveals 3D vertical axis)
}

export interface PointerOverlay {
  active: boolean;
  x: number; // CSS px
  y: number; // CSS px
  radiusPx: number;
  mode: "spawn" | "kill";
  pressing: boolean;
}

const VERTEX_SHADER = `
attribute vec2 aPos;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

// Tilt (radians) at which the RGB split reaches full strength. Matches the
// ~36 deg pitch used by the 3D reveal in App.tsx.
const ABERRATION_FULL_TILT = 0.64;
// Largest channel shift at the screen corners at full tilt, in CSS px.
const ABERRATION_MAX_SHIFT_PX = 9.0;
// Below this strength the post-process pass is skipped entirely (top-down view).
const ABERRATION_EPSILON = 0.002;

// Post-process pass: splits the rendered scene into offset R, G and B copies.
// Red and blue slide apart along the pitch axis (screen Y) and outward from
// the center, so the image stays converged at the middle and fringes grow
// toward the edges, like a lens pushed off-axis.
const ABERRATION_SHADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform sampler2D uScene;
uniform vec2 uBufferSize;     // drawing-buffer size in device px
uniform float uShiftPx;       // max shift in device px (0 = converged)

void main() {
  vec2 uv = gl_FragCoord.xy / uBufferSize;
  // Position relative to center, in units of half the shorter screen side.
  vec2 p = (gl_FragCoord.xy - 0.5 * uBufferSize) / (0.5 * min(uBufferSize.x, uBufferSize.y));

  // Radial spread, stronger along the tilt (vertical) axis, plus a small
  // constant vertical bias. A landscape corner moves by about uShiftPx.
  vec2 spread = vec2(p.x * 0.35, p.y * 0.65 + 0.1);
  float len = length(spread);
  if (len > 1.2) spread *= 1.2 / len;
  vec2 off = spread * uShiftPx / uBufferSize;

  float red = texture2D(uScene, uv + off).r;
  float green = texture2D(uScene, uv).g;
  float blue = texture2D(uScene, uv - off).b;
  gl_FragColor = vec4(red, green, blue, 1.0);
}
`;

const FRAGMENT_SHADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec2 uResolution;     // CSS viewport width, height
uniform float uDpr;           // device pixel ratio
uniform vec2 uGridSize;       // 640, 320
uniform vec2 uCamera;         // center grid coord
uniform float uCellPx;        // CSS pixels per grid cell
uniform float uTime;          // elapsed seconds
uniform sampler2D uStateTex;  // R=fade, G=glyph, B=colorIdx, A=alive/energy
uniform sampler2D uDepthTex;  // R=upHeight, G=downDepth, B=verticalEnergy, A=glyphSeed
uniform sampler2D uAtlasTex;  // 8x8 white glyph atlas
uniform vec4 uPointer;        // xy = CSS px, z = radius CSS px, w = intensity (0..1)
uniform float uPointerMode;   // 0 = spawn, 1 = kill
uniform float uAtlasCols;
uniform float uAtlasRows;
uniform float uLayerZ;        // normalized layer offset (-1..+1)
uniform float uLayerOpacity;  // 0..1 depth fade
uniform float uIsBasePass;    // 1.0 for flat/base pass, 0.0 for tilted 3D overlay layers
uniform float uRotZ;          // Z-axis rotation (radians)
uniform float uTiltX;         // X-axis perspective tilt (radians)
uniform float uDepthScale;    // vertical separation in grid-cell units

// Smooth vibrant mathematical spectrum matching symbols.ts
vec3 palette(float t) {
  t = fract(t);
  vec3 c0 = vec3(0.133, 0.827, 0.933); // #22d3ee cyan
  vec3 c1 = vec3(0.220, 0.741, 0.973); // #38bdf8 sky
  vec3 c2 = vec3(0.506, 0.549, 0.973); // #818cf8 indigo
  vec3 c3 = vec3(0.753, 0.518, 0.988); // #c084fc violet
  vec3 c4 = vec3(0.957, 0.447, 0.714); // #f472b6 magenta-rose
  vec3 c5 = vec3(0.984, 0.749, 0.141); // #fbbf24 amber-gold
  vec3 c6 = vec3(0.204, 0.827, 0.600); // #34d399 emerald

  if (t < 0.18) return mix(c0, c1, t / 0.18);
  if (t < 0.34) return mix(c1, c2, (t - 0.18) / 0.16);
  if (t < 0.50) return mix(c2, c3, (t - 0.34) / 0.16);
  if (t < 0.66) return mix(c3, c4, (t - 0.50) / 0.16);
  if (t < 0.82) return mix(c4, c5, (t - 0.66) / 0.16);
  if (t < 0.94) return mix(c5, c6, (t - 0.82) / 0.12);
  return mix(c6, c0, (t - 0.94) / 0.06);
}

void main() {
  vec2 screenPx = vec2(gl_FragCoord.x / uDpr, uResolution.y - gl_FragCoord.y / uDpr);
  vec2 uvScreen = screenPx / uResolution;

  // Deep obsidian mathematical void with subtle radial vignette (drawn on base pass)
  vec2 vig = uvScreen - 0.5;
  float vigDist = dot(vig, vig);
  vec3 bg = mix(vec3(0.022, 0.032, 0.068), vec3(0.008, 0.011, 0.024), smoothstep(0.0, 0.58, vigDist));

  // Project screen coordinate onto the rotated & tilted 3D plane at depth uLayerZ
  vec2 rel = (screenPx - uResolution * 0.5);
  float cz = cos(uRotZ);
  float sz = sin(uRotZ);
  vec2 gPos;
  if (abs(uTiltX) > 0.001 || abs(uRotZ) > 0.001) {
    // Inverse-project ray onto tilted plane z = uLayerZ * uDepthScale
    float fov = max(uResolution.x, uResolution.y) * 1.15;
    vec3 rd = normalize(vec3(rel.x, rel.y, fov));
    float cx = cos(uTiltX);
    float sx = sin(uTiltX);
    // Rotate plane normal (0, 0, 1) around X by uTiltX -> (0, -sx, cx)
    // Shift origin along world Y/Z to center the stacked volume
    float planeZ = uLayerZ * uDepthScale;
    float denom = rd.y * (-sx) + rd.z * cx;
    if (abs(denom) < 0.001) {
      if (uIsBasePass > 0.5) {
        gl_FragColor = vec4(bg, 1.0);
      } else {
        gl_FragColor = vec4(0.0);
      }
      return;
    }
    // Distance from camera (0, 0, -fov) to plane
    float tHit = (planeZ + fov * cx) / denom;
    if (tHit <= 10.0) {
      if (uIsBasePass > 0.5) {
        gl_FragColor = vec4(bg, 1.0);
      } else {
        gl_FragColor = vec4(0.0);
      }
      return;
    }
    vec3 hit = vec3(0.0, 0.0, -fov) + rd * tHit;
    // Transform hit back into local plane coordinates (undo X tilt, then undo Z rotation)
    float localX = hit.x;
    float localY = hit.y * cx + (hit.z - planeZ) * sx;
    // Undo Z rotation
    vec2 unrot = vec2(localX * cz + localY * sz, -localX * sz + localY * cz);
    gPos = uCamera + unrot / uCellPx;
  } else {
    gPos = uCamera + rel / uCellPx;
  }

  vec2 cell = floor(gPos);
  vec2 local = fract(gPos);

  // Subtle architectural grid lines visible only when zoomed in close on base pass
  vec3 col = uIsBasePass > 0.5 ? bg : vec3(0.0);
  if (uIsBasePass > 0.5) {
    float gridVis = smoothstep(10.0, 34.0, uCellPx);
    if (gridVis > 0.001) {
      float edgeX = min(local.x, 1.0 - local.x);
      float edgeY = min(local.y, 1.0 - local.y);
      float minEdge = min(edgeX, edgeY);
      float lineW = clamp(1.0 / uCellPx, 0.005, 0.03);
      float line = (1.0 - smoothstep(0.0, lineW * 1.4, minEdge)) * gridVis;
      col += vec3(0.04, 0.075, 0.13) * line * 0.42;
    }
  }

  float outAlpha = uIsBasePass > 0.5 ? 1.0 : 0.0;

  // Sample grid state inside bounds
  if (cell.x >= 0.0 && cell.y >= 0.0 && cell.x < uGridSize.x && cell.y < uGridSize.y) {
    vec2 stateUV = (cell + 0.5) / uGridSize;
    vec4 st = texture2D(uStateTex, stateUV);
    vec4 dp = texture2D(uDepthTex, stateUV);

    float fade = st.r;
    float layerVis = 1.0;

    if (uIsBasePass < 0.5) {
      // For extruded 3D vertical layers, only render symbols whose vertical spire reaches |uLayerZ|
      float absZ = abs(uLayerZ);
      float reach = uLayerZ >= 0.0 ? dp.r : dp.g;
      layerVis = smoothstep(absZ - 0.10, absZ + 0.08, reach) * uLayerOpacity;
      fade = max(fade, reach * layerVis * 0.92) * layerVis;
    }

    if (fade > 0.005 && layerVis > 0.01) {
      float baseGlyph = floor(st.g * 255.0 + 0.5);
      // Distinct math symbol per vertical Z layer so the 3D stack looks richly varied
      float layerShift = floor(abs(uLayerZ) * 19.0 + 0.5) + floor(dp.a * 11.0);
      float glyphIdx = uIsBasePass > 0.5 ? baseGlyph : mod(baseGlyph + layerShift, 64.0);
      float colorT = st.b + uLayerZ * 0.065;
      float isAlive = uIsBasePass > 0.5 ? step(0.495, st.a) : step(0.18, dp.b);
      float energy = clamp((st.a - 0.502) * 2.0, 0.0, 1.0) * isAlive;

      vec3 baseHue = palette(colorT + sin(uTime * 0.28 + cell.x * 0.03 + cell.y * 0.02 + uLayerZ * 1.4) * 0.025);

      // Glyph UV inside the 8x8 atlas
      float colIdx = mod(glyphIdx, uAtlasCols);
      float rowIdx = floor(glyphIdx / uAtlasCols);
      vec2 clampedLocal = clamp(local, vec2(0.02), vec2(0.98));
      vec2 atlasUV = (vec2(colIdx, rowIdx) + clampedLocal) / vec2(uAtlasCols, uAtlasRows);

      // Smooth mipmap-safe glyph sampling
      float glyphAlpha = texture2D(uAtlasTex, atlasUV).a;

      // Center radial distance for soft glow halo and zoomed-out stipple core.
      vec2 centered = local - 0.5;
      float dist2 = dot(centered, centered);
      vec2 edgeFade = smoothstep(0.50, 0.22, abs(centered));
      float tileMask = edgeFade.x * edgeFade.y;
      float halo = exp(-dist2 * 7.2) * tileMask;

      float farBlend = smoothstep(6.0, 1.5, uCellPx);
      float coreShape = smoothstep(0.52, 0.12, sqrt(dist2));
      float shape = mix(glyphAlpha, max(glyphAlpha * 1.25, coreShape * 0.96), farBlend);
      float tileGlow = exp(-dist2 * 4.4) * tileMask * smoothstep(12.0, 40.0, uCellPx) * 0.24;

      if (uIsBasePass > 0.5) {
        if (isAlive > 0.5) {
          float pulse = 0.94 + 0.06 * sin(uTime * 3.0 + glyphIdx * 0.7 + cell.x * 0.15);
          vec3 birthColor = mix(baseHue, vec3(0.95, 0.98, 1.0), energy * 0.36);
          float glyphBright = (1.16 + energy * 0.42) * pulse;
          col += baseHue * (halo * 0.36 + tileGlow) * (0.82 + energy * 0.45);
          col = mix(col, birthColor * glyphBright, clamp(shape, 0.0, 1.0));
        } else {
          float trail = fade * fade;
          vec3 emberHue = baseHue * 0.68;
          col += emberHue * (halo * 0.20 + shape * 0.48) * trail;
        }
      } else {
        // Additive extruded 3D symbol layer
        float alpha = clamp((shape * 0.95 + halo * 0.28) * fade * layerVis, 0.0, 1.0);
        col = baseHue * (1.05 + energy * 0.35) * alpha;
        outAlpha = alpha;
      }
    }

    // Extra subtle wide ambient bloom on base pass when zoomed out
    if (uIsBasePass > 0.5) {
      float bloomMix = smoothstep(11.0, 1.5, uCellPx);
      if (bloomMix > 0.01) {
        vec2 stepUV = 1.6 / uGridSize;
        float nbFade =
          texture2D(uStateTex, stateUV + vec2( stepUV.x, 0.0)).r +
          texture2D(uStateTex, stateUV + vec2(-stepUV.x, 0.0)).r +
          texture2D(uStateTex, stateUV + vec2(0.0,  stepUV.y)).r +
          texture2D(uStateTex, stateUV + vec2(0.0, -stepUV.y)).r;
        vec3 bloomHue = palette(texture2D(uStateTex, stateUV).b + 0.02);
        col += bloomHue * (nbFade * 0.11) * bloomMix;
      }
    }
  }

  // Interactive glowing cursor / touch reticle (base pass only)
  if (uIsBasePass > 0.5 && uPointer.w > 0.01) {
    float pDist = length(screenPx - uPointer.xy);
    float r = uPointer.z;
    float ring = exp(-pow((pDist - r) * 0.65, 2.0));
    float fill = smoothstep(r, 0.0, pDist) * 0.08;
    vec3 rColor = uPointerMode < 0.5
      ? vec3(0.22, 0.85, 0.98)
      : vec3(0.98, 0.34, 0.44);
    col += rColor * (ring * 0.42 + fill) * uPointer.w;
  }

  if (uIsBasePass > 0.5) {
    col = col / (1.0 + col * 0.22);
    col = clamp(col, 0.0, 1.0);
    gl_FragColor = vec4(col, 1.0);
  } else {
    gl_FragColor = vec4(clamp(col, 0.0, 1.0), outAlpha);
  }
}
`;

export class LifeRenderer {
  private readonly canvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;

  private program: WebGLProgram | null = null;
  private stateTex: WebGLTexture | null = null;
  private depthTex: WebGLTexture | null = null;
  private atlasTex: WebGLTexture | null = null;
  private vbo: WebGLBuffer | null = null;

  // Chromatic aberration post-process (only used while the camera is tilted)
  private aberrationProgram: WebGLProgram | null = null;
  private sceneTex: WebGLTexture | null = null;
  private sceneFbo: WebGLFramebuffer | null = null;
  private sceneTexW = 0;
  private sceneTexH = 0;
  private uAbScene: WebGLUniformLocation | null = null;
  private uAbBufferSize: WebGLUniformLocation | null = null;
  private uAbShiftPx: WebGLUniformLocation | null = null;

  private uResolution: WebGLUniformLocation | null = null;
  private uDpr: WebGLUniformLocation | null = null;
  private uGridSize: WebGLUniformLocation | null = null;
  private uCamera: WebGLUniformLocation | null = null;
  private uCellPx: WebGLUniformLocation | null = null;
  private uTime: WebGLUniformLocation | null = null;
  private uStateTex: WebGLUniformLocation | null = null;
  private uDepthTex: WebGLUniformLocation | null = null;
  private uAtlasTex: WebGLUniformLocation | null = null;
  private uPointer: WebGLUniformLocation | null = null;
  private uPointerMode: WebGLUniformLocation | null = null;
  private uAtlasCols: WebGLUniformLocation | null = null;
  private uAtlasRows: WebGLUniformLocation | null = null;
  private uLayerZ: WebGLUniformLocation | null = null;
  private uLayerOpacity: WebGLUniformLocation | null = null;
  private uIsBasePass: WebGLUniformLocation | null = null;
  private uRotZ: WebGLUniformLocation | null = null;
  private uTiltX: WebGLUniformLocation | null = null;
  private uDepthScale: WebGLUniformLocation | null = null;

  private widthCss = 1;
  private heightCss = 1;
  private dpr = 1;

  constructor(canvas: HTMLCanvasElement, engine: LifeEngine) {
    this.canvas = canvas;
    this.initWebGL(engine);
    if (!this.gl) {
      this.ctx2d = canvas.getContext("2d", { alpha: false });
    }
    this.resize();
  }

  private compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.error("Shader compile error:", gl.getShaderInfoLog(sh));
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  private initWebGL(engine: LifeEngine): void {
    const gl = this.canvas.getContext("webgl", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false,
    });
    if (!gl) return;

    const vs = this.compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    if (!vs || !fs) return;

    const prog = gl.createProgram();
    if (!prog) return;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    // Both programs share the full-screen triangle on attribute 0
    gl.bindAttribLocation(prog, 0, "aPos");
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error("Program link error:", gl.getProgramInfoLog(prog));
      return;
    }

    gl.useProgram(prog);

    // Full-screen triangle
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 3, -1, -1, 3]),
      gl.STATIC_DRAW
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    // State texture (GRID_W x GRID_H, NEAREST for crisp integer lookup)
    const stateTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, stateTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      engine.width,
      engine.height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      engine.texData
    );

    // Glyph atlas texture (1024x1024 power-of-two with mipmaps for silky zoom)
    const atlasCanvas = createGlyphAtlasCanvas();
    const atlasTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, atlasTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      atlasCanvas
    );
    gl.generateMipmap(gl.TEXTURE_2D);

    // Depth extrusion texture (GRID_W x GRID_H)
    const depthTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, depthTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      engine.width,
      engine.height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      engine.depthTexData
    );

    this.gl = gl;
    this.program = prog;
    this.vbo = vbo;
    this.stateTex = stateTex;
    this.depthTex = depthTex;
    this.atlasTex = atlasTex;

    this.uResolution = gl.getUniformLocation(prog, "uResolution");
    this.uDpr = gl.getUniformLocation(prog, "uDpr");
    this.uGridSize = gl.getUniformLocation(prog, "uGridSize");
    this.uCamera = gl.getUniformLocation(prog, "uCamera");
    this.uCellPx = gl.getUniformLocation(prog, "uCellPx");
    this.uTime = gl.getUniformLocation(prog, "uTime");
    this.uStateTex = gl.getUniformLocation(prog, "uStateTex");
    this.uDepthTex = gl.getUniformLocation(prog, "uDepthTex");
    this.uAtlasTex = gl.getUniformLocation(prog, "uAtlasTex");
    this.uPointer = gl.getUniformLocation(prog, "uPointer");
    this.uPointerMode = gl.getUniformLocation(prog, "uPointerMode");
    this.uAtlasCols = gl.getUniformLocation(prog, "uAtlasCols");
    this.uAtlasRows = gl.getUniformLocation(prog, "uAtlasRows");
    this.uLayerZ = gl.getUniformLocation(prog, "uLayerZ");
    this.uLayerOpacity = gl.getUniformLocation(prog, "uLayerOpacity");
    this.uIsBasePass = gl.getUniformLocation(prog, "uIsBasePass");
    this.uRotZ = gl.getUniformLocation(prog, "uRotZ");
    this.uTiltX = gl.getUniformLocation(prog, "uTiltX");
    this.uDepthScale = gl.getUniformLocation(prog, "uDepthScale");

    gl.uniform1i(this.uStateTex, 0);
    gl.uniform1i(this.uAtlasTex, 1);
    gl.uniform1i(this.uDepthTex, 2);
    gl.uniform2f(this.uGridSize, engine.width, engine.height);
    gl.uniform1f(this.uAtlasCols, ATLAS_COLS);
    gl.uniform1f(this.uAtlasRows, ATLAS_ROWS);

    this.initAberration(gl, vs);
    gl.useProgram(prog);
  }

  private initAberration(gl: WebGLRenderingContext, vs: WebGLShader): void {
    const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, ABERRATION_SHADER);
    if (!fs) return;
    const prog = gl.createProgram();
    if (!prog) return;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.bindAttribLocation(prog, 0, "aPos");
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error("Aberration program link error:", gl.getProgramInfoLog(prog));
      gl.deleteProgram(prog);
      return;
    }

    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) {
      gl.deleteProgram(prog);
      return;
    }
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.aberrationProgram = prog;
    this.sceneTex = tex;
    this.sceneFbo = fbo;
    this.uAbScene = gl.getUniformLocation(prog, "uScene");
    this.uAbBufferSize = gl.getUniformLocation(prog, "uBufferSize");
    this.uAbShiftPx = gl.getUniformLocation(prog, "uShiftPx");

    gl.useProgram(prog);
    gl.uniform1i(this.uAbScene, 3);
  }

  // (Re)allocate the offscreen scene target to match the drawing buffer.
  // Returns false if the framebuffer can't be used, so the caller draws directly.
  private ensureSceneTarget(gl: WebGLRenderingContext, w: number, h: number): boolean {
    if (!this.sceneTex || !this.sceneFbo) return false;
    if (this.sceneTexW !== w || this.sceneTexH !== h) {
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.sceneTex, 0);
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (!ok) {
        // Give up on the effect rather than retrying every frame
        gl.deleteFramebuffer(this.sceneFbo);
        gl.deleteTexture(this.sceneTex);
        this.sceneFbo = null;
        this.sceneTex = null;
        return false;
      }
      this.sceneTexW = w;
      this.sceneTexH = h;
    }
    return true;
  }

  public resize(): { width: number; height: number; dpr: number } {
    const parent = this.canvas.parentElement;
    const width = Math.max(1, parent ? parent.clientWidth : window.innerWidth);
    const height = Math.max(1, parent ? parent.clientHeight : window.innerHeight);
    // Cap DPR at 2 for consistent locked 60fps on 3x/4x mobile displays while staying razor sharp
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    this.widthCss = width;
    this.heightCss = height;
    this.dpr = dpr;

    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    if (this.gl) {
      this.gl.viewport(0, 0, targetW, targetH);
    }

    return { width, height, dpr };
  }

  public getViewport(): { width: number; height: number } {
    return { width: this.widthCss, height: this.heightCss };
  }

  public render(
    engine: LifeEngine,
    camera: CameraState,
    cellPx: number,
    elapsedSeconds: number,
    pointer: PointerOverlay
  ): void {
    if (this.gl && this.program) {
      const gl = this.gl;
      gl.useProgram(this.program);

      if (engine.textureDirty) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.stateTex);
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          engine.width,
          engine.height,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          engine.texData
        );
        engine.textureDirty = false;
      }

      if (engine.depthDirty) {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.depthTex);
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          engine.width,
          engine.height,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          engine.depthTexData
        );
        engine.depthDirty = false;
      }

      gl.uniform2f(this.uResolution, this.widthCss, this.heightCss);
      gl.uniform1f(this.uDpr, this.dpr);
      gl.uniform2f(this.uCamera, camera.x, camera.y);
      gl.uniform1f(this.uCellPx, cellPx);
      gl.uniform1f(this.uTime, elapsedSeconds);
      gl.uniform4f(
        this.uPointer,
        pointer.x,
        pointer.y,
        pointer.radiusPx,
        pointer.active ? (pointer.pressing ? 1.0 : 0.6) : 0.0
      );
      gl.uniform1f(this.uPointerMode, pointer.mode === "kill" ? 1.0 : 0.0);
      gl.uniform1f(this.uRotZ, camera.rotZ);
      gl.uniform1f(this.uTiltX, camera.tiltX);

      // Vertical stack separation scales cleanly with viewport size
      const depthSpanPx = Math.min(this.widthCss, this.heightCss) * 0.24;
      gl.uniform1f(this.uDepthScale, depthSpanPx);

      // Chromatic aberration: converged when looking straight down, splitting
      // as the camera pitches away from top-down. Z rotation alone keeps it sharp.
      const tiltAmount = Math.min(
        1.25,
        Math.abs(Math.sin(camera.tiltX)) / Math.sin(ABERRATION_FULL_TILT)
      );
      // Ease in so small tilts stay nearly clean
      const aberration = tiltAmount * tiltAmount * (3 - 2 * Math.min(1, tiltAmount));
      const bufW = this.canvas.width;
      const bufH = this.canvas.height;
      const useAberration =
        aberration > ABERRATION_EPSILON &&
        this.aberrationProgram !== null &&
        this.ensureSceneTarget(gl, bufW, bufH);

      if (useAberration) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo);
        gl.viewport(0, 0, bufW, bufH);
      }

      // Base pass (background + z=0 VONK plane + cursor reticle)
      gl.disable(gl.BLEND);
      gl.uniform1f(this.uIsBasePass, 1.0);
      gl.uniform1f(this.uLayerZ, 0.0);
      gl.uniform1f(this.uLayerOpacity, 1.0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // When rotated/tilted in 3D, draw stacked vertical symbol layers with additive blending
      const is3D = Math.abs(camera.tiltX) > 0.005 || Math.abs(camera.rotZ) > 0.005;
      if (is3D) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
        gl.uniform1f(this.uIsBasePass, 0.0);

        const layers = [-1.0, -0.78, -0.56, -0.34, -0.16, 0.16, 0.34, 0.56, 0.78, 1.0];
        for (let i = 0; i < layers.length; i++) {
          const lz = layers[i];
          const opacity = 0.52 * (1.0 - Math.abs(lz) * 0.42);
          gl.uniform1f(this.uLayerZ, lz);
          gl.uniform1f(this.uLayerOpacity, opacity);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        gl.disable(gl.BLEND);
      }

      if (useAberration && this.aberrationProgram) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, bufW, bufH);
        gl.useProgram(this.aberrationProgram);
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
        gl.uniform2f(this.uAbBufferSize, bufW, bufH);
        gl.uniform1f(this.uAbShiftPx, aberration * ABERRATION_MAX_SHIFT_PX * this.dpr);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      return;
    }

    // Lightweight Canvas 2D fallback (if WebGL is unavailable)
    this.renderFallback2D(engine, camera, cellPx);
  }

  private renderFallback2D(
    engine: LifeEngine,
    camera: CameraState,
    cellPx: number
  ): void {
    const ctx = this.ctx2d;
    if (!ctx) return;

    const w = this.widthCss;
    const h = this.heightCss;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = "#04060d";
    ctx.fillRect(0, 0, w, h);

    const minX = Math.max(0, Math.floor(camera.x - w / (2 * cellPx)) - 1);
    const maxX = Math.min(engine.width - 1, Math.ceil(camera.x + w / (2 * cellPx)) + 1);
    const minY = Math.max(0, Math.floor(camera.y - h / (2 * cellPx)) - 1);
    const maxY = Math.min(engine.height - 1, Math.ceil(camera.y + h / (2 * cellPx)) + 1);

    const drawGlyphs = cellPx >= 8;
    if (drawGlyphs) {
      ctx.font = `600 ${Math.round(cellPx * 0.85)}px ui-monospace, Menlo, Consolas, monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
    }

    const data = engine.texData;
    for (let y = minY; y <= maxY; y++) {
      const sy = (y - camera.y) * cellPx + h * 0.5;
      const rowOff = y * engine.width;
      for (let x = minX; x <= maxX; x++) {
        const o = (rowOff + x) * 4;
        const fade = data[o];
        if (fade < 8) continue;

        const [r, g, b] = samplePaletteRGB(data[o + 2] / 255);
        const alpha = fade / 255;
        ctx.fillStyle = `rgba(${r},${g},${b},${alpha})`;
        const sx = (x - camera.x) * cellPx + w * 0.5;
        if (drawGlyphs) {
          ctx.fillText(MATH_SYMBOLS[data[o + 1] & 63], sx + cellPx * 0.5, sy + cellPx * 0.5);
        } else {
          ctx.fillRect(sx, sy, Math.max(1.2, cellPx), Math.max(1.2, cellPx));
        }
      }
    }
  }

  public dispose(): void {
    const gl = this.gl;
    if (!gl) return;
    if (this.stateTex) gl.deleteTexture(this.stateTex);
    if (this.depthTex) gl.deleteTexture(this.depthTex);
    if (this.atlasTex) gl.deleteTexture(this.atlasTex);
    if (this.vbo) gl.deleteBuffer(this.vbo);
    if (this.program) gl.deleteProgram(this.program);
    if (this.sceneFbo) gl.deleteFramebuffer(this.sceneFbo);
    if (this.sceneTex) gl.deleteTexture(this.sceneTex);
    if (this.aberrationProgram) gl.deleteProgram(this.aberrationProgram);
    this.gl = null;
  }
}
