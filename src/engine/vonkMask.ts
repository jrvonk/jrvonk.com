export interface VonkMaskData {
  mask: Uint8Array; // 0 = void, 1 = interior, 2 = bright stroke edge
  letterIndices: Int32Array;
  edgeIndices: Int32Array;
  colorMap: Uint8Array; // base spectral color coordinate (0..255) across VONK
  bounds: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    width: number;
    height: number;
    centerX: number;
    centerY: number;
  };
  focusPoint: {
    x: number;
    y: number;
  };
}

/**
 * Generates an unmistakable, bold geometric vector bitmap of "VONK"
 * directly into a grid mask so typography is 100% consistent across all OS/browsers.
 */
export function buildVonkMask(width: number, height: number): VonkMaskData {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");

  const mask = new Uint8Array(width * height);
  const colorMap = new Uint8Array(width * height);

  if (ctx) {
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, width, height);

    // Draw bold geometric "VONK" spanning ~84% width and ~46% height.
    const wordW = Math.round(width * 0.84);
    const wordH = Math.round(height * 0.44);
    const startX = Math.round((width - wordW) * 0.5);
    const startY = Math.round((height - wordH) * 0.5);

    const gap = Math.round(wordW * 0.045);
    const letterW = (wordW - gap * 3) / 4;
    const stroke = Math.max(12, Math.round(wordH * 0.175));
    const halfS = stroke * 0.5;

    ctx.strokeStyle = "#ffffff";
    ctx.fillStyle = "#ffffff";
    ctx.lineCap = "square";
    ctx.lineJoin = "miter";
    ctx.miterLimit = 4;
    ctx.lineWidth = stroke;

    // Helper for letter horizontal origin
    const lx = (idx: number) => startX + idx * (letterW + gap);

    // --- V ---
    {
      const x0 = lx(0);
      const y0 = startY;
      const y1 = startY + wordH;
      const inset = halfS * 0.8;
      ctx.beginPath();
      ctx.moveTo(x0 + inset, y0 + halfS * 0.55);
      ctx.lineTo(x0 + letterW * 0.5, y1 - halfS * 0.9);
      ctx.lineTo(x0 + letterW - inset, y0 + halfS * 0.55);
      ctx.stroke();
    }

    // --- O ---
    {
      const x0 = lx(1);
      const cx = x0 + letterW * 0.5;
      const cy = startY + wordH * 0.5;
      const rx = letterW * 0.5 - halfS * 0.8;
      const ry = wordH * 0.5 - halfS * 0.68;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    }

    // --- N ---
    {
      const x0 = lx(2);
      const y0 = startY;
      const y1 = startY + wordH;
      const left = x0 + halfS * 0.9;
      const right = x0 + letterW - halfS * 0.9;
      ctx.beginPath();
      ctx.moveTo(left, y1 - halfS * 0.55);
      ctx.lineTo(left, y0 + halfS * 0.9);
      ctx.lineTo(right, y1 - halfS * 0.9);
      ctx.lineTo(right, y0 + halfS * 0.55);
      ctx.stroke();
    }

    // --- K ---
    {
      const x0 = lx(3);
      const y0 = startY;
      const y1 = startY + wordH;
      const stemX = x0 + halfS * 0.9;
      const midY = startY + wordH * 0.52;
      const rightX = x0 + letterW - halfS * 0.85;

      // Vertical stem
      ctx.beginPath();
      ctx.moveTo(stemX, y0 + halfS * 0.55);
      ctx.lineTo(stemX, y1 - halfS * 0.55);
      ctx.stroke();

      // Upper diagonal arm
      ctx.beginPath();
      ctx.moveTo(rightX, y0 + halfS * 0.55);
      ctx.lineTo(stemX + halfS * 0.45, midY + halfS * 0.15);
      ctx.stroke();

      // Lower diagonal leg
      ctx.beginPath();
      ctx.moveTo(stemX + halfS * 1.15, midY - halfS * 0.3);
      ctx.lineTo(rightX, y1 - halfS * 0.55);
      ctx.stroke();
    }

    const img = ctx.getImageData(0, 0, width, height).data;
    for (let y = 2; y < height - 2; y++) {
      const rowOff = y * width;
      for (let x = 2; x < width - 2; x++) {
        const idx = rowOff + x;
        if (img[idx * 4] > 110) {
          mask[idx] = 1;
        }
      }
    }
  }

  // Classify edges vs interiors & compute bounds
  let minX = width;
  let maxX = 0;
  let minY = height;
  let maxY = 0;
  const letterArr: number[] = [];
  const edgeArr: number[] = [];

  for (let y = 2; y < height - 2; y++) {
    const rowOff = y * width;
    for (let x = 2; x < width - 2; x++) {
      const idx = rowOff + x;
      if (mask[idx] === 0) continue;

      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      const isEdge =
        mask[idx - 1] === 0 ||
        mask[idx + 1] === 0 ||
        mask[idx - width] === 0 ||
        mask[idx + width] === 0 ||
        mask[idx - 2] === 0 ||
        mask[idx + 2] === 0 ||
        mask[idx - width * 2] === 0 ||
        mask[idx + width * 2] === 0;

      if (isEdge) {
        mask[idx] = 2;
        edgeArr.push(idx);
      }
      letterArr.push(idx);
    }
  }

  if (minX > maxX) {
    minX = 0;
    maxX = width - 1;
    minY = 0;
    maxY = height - 1;
  }

  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);

  // Assign smooth horizontal + subtle diagonal spectral gradient across VONK
  for (let y = 0; y < height; y++) {
    const ny = (y - minY) / spanY;
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const nx = (x - minX) / spanX;
      // 0.0 -> 0.86 spans cyan -> blue -> violet -> magenta -> amber -> emerald
      const hue = nx * 0.84 + ny * 0.09;
      colorMap[rowOff + x] = Math.min(255, Math.max(0, Math.round(hue * 255)));
    }
  }

  // Pick a vibrant focal point centered directly inside the diagonal spine of 'N'
  // so 100x zoom opens on a rich, symmetrical cluster of glowing math symbols.
  const focusX = minX + spanX * 0.63;
  const focusY = minY + spanY * 0.50;

  return {
    mask,
    letterIndices: new Int32Array(letterArr),
    edgeIndices: new Int32Array(edgeArr),
    colorMap,
    bounds: {
      minX,
      maxX,
      minY,
      maxY,
      width: spanX,
      height: spanY,
      centerX: (minX + maxX) * 0.5,
      centerY: (minY + maxY) * 0.5,
    },
    focusPoint: {
      x: focusX,
      y: focusY,
    },
  };
}
