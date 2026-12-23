export const ATLAS_COLS = 8;
export const ATLAS_ROWS = 8;
export const GLYPH_COUNT = ATLAS_COLS * ATLAS_ROWS; // 64
export const GLYPH_CELL_PX = 128; // 8 * 128 = 1024x1024 atlas

// 64 universally supported ASCII & Unicode mathematical symbols.
export const MATH_SYMBOLS: readonly string[] = [
  // Classic ASCII math & operators
  "+", "-", "*", "/", "=", "<", ">", "%",
  "~", "^", "&", "|", "!", "#", "(", ")",
  // Core calculus, algebra & set symbols
  "∑", "∫", "∂", "∇", "∞", "√", "∏", "±",
  "×", "÷", "≤", "≥", "≠", "≈", "≡", "∝",
  // Greek letters used heavily in math & physics
  "π", "λ", "Ω", "Δ", "Φ", "Ψ", "Σ", "Π",
  "θ", "σ", "μ", "α", "β", "γ", "δ", "φ",
  // Logic, topology & vectors
  "∀", "∃", "∈", "∉", "∩", "∪", "⊂", "⊃",
  "⊕", "⊗", "⊥", "∧", "∨", "¬", "→", "↔",
];

/**
 * Generates a crisp 1024x1024 white-on-transparent glyph atlas canvas
 * with 64 anti-aliased mathematical symbols centered in 128x128 tiles.
 * White RGB allows the WebGL fragment shader to tint any symbol with any color.
 */
export function createGlyphAtlasCanvas(): HTMLCanvasElement {
  const size = ATLAS_COLS * GLYPH_CELL_PX;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;

  ctx.clearRect(0, 0, size, size);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#ffffff";
  ctx.strokeStyle = "#ffffff";
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  const fontStack =
    '"Cambria Math", "STIX Two Math", "DejaVu Sans Mono", "Menlo", "Consolas", "Courier New", ui-monospace, monospace';

  for (let i = 0; i < GLYPH_COUNT; i++) {
    const col = i % ATLAS_COLS;
    const row = Math.floor(i / ATLAS_COLS);
    const cx = col * GLYPH_CELL_PX + GLYPH_CELL_PX * 0.5;
    const cy = row * GLYPH_CELL_PX + GLYPH_CELL_PX * 0.52;
    const ch = MATH_SYMBOLS[i] ?? "+";

    // Optical sizing so skinny operators and wide integrals feel balanced.
    const isThinOperator = "+-*/=<>~^|!()".includes(ch);
    const fontSize = isThinOperator ? 94 : 84;
    ctx.font = `600 ${fontSize}px ${fontStack}`;

    // Light stroke thickening keeps glyphs legible even when zoomed way out.
    ctx.lineWidth = isThinOperator ? 4.2 : 2.6;
    ctx.strokeText(ch, cx, cy);
    ctx.fillText(ch, cx, cy);
  }

  return canvas;
}

/**
 * Matches the spectral palette baked into the WebGL fragment shader.
 * t in [0, 1]: electric cyan -> ice blue -> indigo -> violet -> magenta -> rose -> amber -> emerald.
 */
export function samplePaletteRGB(tRaw: number): [number, number, number] {
  const t = ((tRaw % 1) + 1) % 1;
  const stops: readonly [number, number, number, number][] = [
    [0.0, 34, 211, 238],   // #22d3ee cyan
    [0.18, 56, 189, 248],  // #38bdf8 sky
    [0.34, 129, 140, 248], // #818cf8 indigo
    [0.50, 192, 132, 252], // #c084fc violet
    [0.66, 244, 114, 182], // #f472b6 rose-magenta
    [0.82, 251, 191, 36],  // #fbbf24 amber-gold
    [0.94, 52, 211, 153],  // #34d399 emerald
    [1.0, 34, 211, 238],   // wrap to cyan
  ];

  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (t >= a[0] && t <= b[0]) {
      const f = (t - a[0]) / (b[0] - a[0]);
      return [
        Math.round(a[1] + (b[1] - a[1]) * f),
        Math.round(a[2] + (b[2] - a[2]) * f),
        Math.round(a[3] + (b[3] - a[3]) * f),
      ];
    }
  }
  return [34, 211, 238];
}
