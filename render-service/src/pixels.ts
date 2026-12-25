/**
 * Pixel work for the fast export, on raw 4:2:0 pictures: a full-size brightness
 * plane followed by two half-size colour planes (one byte per sample, 128 = no
 * colour). Plain loops, because Remotion's ffmpeg has no filters for this.
 */

export const frameBytes = (w: number, h: number): number => (w * h * 3) / 2;

interface Plane {
  offset: number;
  stride: number;
  /** 1 for brightness, 2 for the half-size colour planes. */
  div: number;
}

const planes = (w: number, h: number): Plane[] => [
  { offset: 0, stride: w, div: 1 },
  { offset: w * h, stride: w / 2, div: 2 },
  { offset: (w * h * 5) / 4, stride: w / 2, div: 2 },
];

export const fillBlack = (out: Buffer, w: number, h: number): void => {
  out.fill(0, 0, w * h);
  out.fill(128, w * h);
};

/**
 * Copies a w x h window of picture `src` at (x, y) - fractions allowed, blended
 * from the neighbouring pixels - to (left, top) on the canvas.
 */
export const pasteWindow = (
  out: Buffer, W: number, H: number, left: number, top: number, w: number, h: number,
  src: Buffer, sw: number, sh: number, x: number, y: number
): void => {
  const to = planes(W, H);
  planes(sw, sh).forEach((from, i) => {
    const d = from.div;
    const pw = w / d, ph = h / d;
    const maxX = sw / d - 1, maxY = sh / d - 1;
    const ix = Math.floor(x / d), iy = Math.floor(y / d);
    // 1/128 steps keep the sums in small integers.
    const fx = Math.round((x / d - ix) * 128), fy = Math.round((y / d - iy) * 128);
    const a = (128 - fx) * (128 - fy), b = fx * (128 - fy), c = (128 - fx) * fy, e = fx * fy;
    // The last column/row has no right/lower neighbour when the window touches the edge.
    const inner = Math.min(pw, maxX - ix);
    for (let r = 0; r < ph; r++) {
      const s = from.offset + Math.min(iy + r, maxY) * from.stride + ix;
      const o = to[i].offset + (top / d + r) * to[i].stride + left / d;
      if (!fx && !fy) {
        src.copy(out, o, s, s + pw);
        continue;
      }
      const n = s + (iy + r < maxY ? from.stride : 0);
      if (!fx || !fy) {
        // Blend along one axis only.
        const next = fx ? s + 1 : n, f = fx || fy, g = 128 - f;
        for (let k = 0; k < inner; k++) out[o + k] = (src[s + k] * g + src[next + k] * f + 64) >> 7;
      } else {
        for (let k = 0; k < inner; k++) {
          out[o + k] =
            (src[s + k] * a + src[s + k + 1] * b + src[n + k] * c + src[n + k + 1] * e + 8192) >> 14;
        }
      }
      for (let k = inner; k < pw; k++) out[o + k] = src[s + maxX - ix];
    }
  });
};

/** Lays black of the given strength (0-1) over the picture. */
export const darken = (out: Buffer, w: number, h: number, amount: number): void => {
  const keep = 1 - amount;
  const y = new Uint8Array(256), c = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    y[v] = Math.round(v * keep);
    c[v] = Math.round(128 + (v - 128) * keep);
  }
  const luma = w * h, end = frameBytes(w, h);
  for (let i = 0; i < luma; i++) out[i] = y[out[i]];
  for (let i = luma; i < end; i++) out[i] = c[out[i]];
};

/** A see-through picture of text, ready to lay over footage. */
export interface TextPicture {
  height: number;
  /** Per plane: what to add, and how much of the footage to keep (0-255). */
  planes: Array<{ add: Uint8Array; keep: Uint8Array; rows: Array<[number, number] | null> }>;
  inkOnTop: boolean;
  inkOnBottom: boolean;
}

/** From a browser screenshot (RGBA, colours not multiplied by alpha). */
export const textPicture = (rgba: Uint8Array, w: number, h: number): TextPicture => {
  const cw = w / 2, ch = h / 2;
  const luma = { add: new Uint8Array(w * h), keep: new Uint8Array(w * h).fill(255), rows: [] as Array<[number, number] | null> };
  const mk = () => ({ add: new Uint8Array(cw * ch).fill(0), keep: new Uint8Array(cw * ch).fill(255), rows: [] as Array<[number, number] | null> });
  const cb = mk(), cr = mk();
  // Sums over each 2x2 block, already multiplied by alpha.
  const sums = { a: new Float32Array(cw), u: new Float32Array(cw), v: new Float32Array(cw) };
  for (let y = 0; y < h; y++) {
    let from = -1, to = -1;
    if (!(y & 1)) for (const s of Object.values(sums)) s.fill(0);
    for (let x = 0, p = y * w * 4 + 3; x < w; x++, p += 4) {
      const a = rgba[p];
      if (!a) continue;
      if (from < 0) from = x;
      to = x + 1;
      const r = rgba[p - 3], g = rgba[p - 2], b = rgba[p - 1], k = a / 255, i = y * w + x, c = x >> 1;
      luma.add[i] = (0.299 * r + 0.587 * g + 0.114 * b) * k + 0.5;
      luma.keep[i] = 255 - a;
      sums.a[c] += k;
      sums.u[c] += (-0.168736 * r - 0.331264 * g + 0.5 * b) * k;
      sums.v[c] += (0.5 * r - 0.418688 * g - 0.081312 * b) * k;
    }
    luma.rows.push(from < 0 ? null : [from, to]);
    if (!(y & 1)) continue;
    let cf = -1, ct = -1;
    for (let c = 0, i = (y >> 1) * cw; c < cw; c++, i++) {
      if (!sums.a[c]) continue;
      if (cf < 0) cf = c;
      ct = c + 1;
      const k = sums.a[c] / 4;
      // Colour is stored around 128; the text's share of that 128 goes in too.
      cb.add[i] = Math.max(0, Math.min(255, sums.u[c] / 4 + 128 * k + 0.5));
      cr.add[i] = Math.max(0, Math.min(255, sums.v[c] / 4 + 128 * k + 0.5));
      cb.keep[i] = cr.keep[i] = Math.round((1 - k) * 255);
    }
    const span: [number, number] | null = cf < 0 ? null : [cf, ct];
    cb.rows.push(span);
    cr.rows.push(span);
  }
  return {
    height: h,
    planes: [luma, cb, cr],
    inkOnTop: luma.rows[0] !== null,
    inkOnBottom: luma.rows[h - 1] !== null,
  };
};

/** Lays the text over the footage, `top` pixels down the canvas. */
export const addText = (out: Buffer, W: number, H: number, text: TextPicture, top: number): void => {
  planes(W, H).forEach((plane, i) => {
    const { add, keep, rows } = text.planes[i];
    for (let r = 0; r < rows.length; r++) {
      const span = rows[r];
      if (!span) continue;
      const o = plane.offset + (top / plane.div + r) * plane.stride, s = r * plane.stride;
      for (let x = span[0]; x < span[1]; x++) {
        const k = keep[s + x];
        if (k === 255) continue;
        const v = add[s + x] + ((out[o + x] * k + 127) / 255 | 0);
        out[o + x] = v > 255 ? 255 : v;
      }
    }
  });
};

/**
 * The "fit" backdrop: the picture blown up to `box`, blurred 40px (52 once zoomed
 * 1.3x) and darkened to 70% (FitFrame in ReframedVideo.tsx), on black. Rows
 * [skipFrom, skipTo) are covered by the sharp picture and left alone.
 *
 * A blur this wide leaves no detail, so it is worked out on a coarse grid: shrink
 * the picture, blur it along x at every GRID-th column, then along y at each
 * canvas row, filling the columns in between with straight lines.
 */
const BLUR = 52;
const DARK = 0.7;
const GRID = 8;

export const blurredBackdrop = (
  W: number, H: number, box: { left: number; top: number; width: number; height: number },
  pw: number, ph: number, skipFrom: number, skipTo: number
) => {
  const cols = Math.round(pw / 8), rows = Math.round(ph / 8);
  const knots = W / GRID + 1;
  /** Share of each grid cell in the blurred value at canvas position `at`. */
  const weights = (at: number, origin: number, size: number, cells: number) => {
    const cell = size / cells;
    const from = Math.max(0, Math.floor((at - 3.5 * BLUR - origin) / cell));
    const to = Math.min(cells, Math.ceil((at + 3.5 * BLUR - origin) / cell));
    const w: number[] = [];
    for (let i = from; i < to; i++) {
      const d = (origin + (i + 0.5) * cell - at) / BLUR;
      w.push((Math.exp((-d * d) / 2) * cell) / (BLUR * Math.sqrt(2 * Math.PI)));
    }
    return { from, w };
  };
  const across = Array.from({ length: knots }, (_, k) => weights(k * GRID, box.left, box.width, cols));
  const down = Array.from({ length: H }, (_, y) => weights(y + 0.5, box.top, box.height, rows));
  const cells = new Float32Array(cols * rows);
  const lines = new Float32Array(knots * rows);
  const line = new Float32Array(knots);

  return (out: Buffer, pic: Buffer): void => {
    const to = planes(W, H);
    planes(pw, ph).forEach((p, i) => {
      const w = pw / p.div, h = ph / p.div, zero = i ? 128 : 0;
      for (let r = 0; r < rows; r++) {
        const y0 = Math.round((r * h) / rows), y1 = Math.round(((r + 1) * h) / rows);
        for (let c = 0; c < cols; c++) {
          const x0 = Math.round((c * w) / cols), x1 = Math.round(((c + 1) * w) / cols);
          let sum = 0;
          for (let y = y0; y < y1; y++) {
            const o = p.offset + y * p.stride;
            for (let x = x0; x < x1; x++) sum += pic[o + x];
          }
          cells[r * cols + c] = (sum / ((y1 - y0) * (x1 - x0)) - zero) * DARK;
        }
        for (let k = 0; k < knots; k++) {
          const { from, w: share } = across[k];
          let sum = 0;
          for (let j = 0; j < share.length; j++) sum += cells[r * cols + from + j] * share[j];
          lines[r * knots + k] = sum;
        }
      }
      const step = GRID / p.div;
      for (let y = 0; y < H; y += p.div) {
        if (y >= skipFrom && y < skipTo) continue;
        const { from, w: share } = down[y];
        if (!share.length) continue;
        line.fill(zero + 0.5);
        for (let j = 0; j < share.length; j++) {
          const s = share[j], o = (from + j) * knots;
          for (let k = 0; k < knots; k++) line[k] += lines[o + k] * s;
        }
        let o = to[i].offset + (y / p.div) * to[i].stride;
        for (let k = 0; k + 1 < knots; k++) {
          const slope = (line[k + 1] - line[k]) / step;
          let v = line[k];
          for (let x = 0; x < step; x++, v += slope) out[o++] = v;
        }
      }
    });
  };
};
