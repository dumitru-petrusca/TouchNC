import { Bounds, GCodeModel } from './gcodeModel';
import type { MoveLoads } from './cutLoad';

/** Result of a stock simulation, ready for three.js. */
export interface StockMesh {
  /** Triangle positions: 9 floats per triangle, or vertices referenced by `index`. */
  positions: Float32Array
  /** Per-vertex RGB colours (same layout as positions). */
  colors: Float32Array
  /** Smooth per-vertex normals and a triangle index (height-grid meshes); otherwise flat, non-indexed. */
  normals?: Float32Array
  index?: Uint32Array
  legend: { label: string, color: [number, number, number] }[]
  volume: number
  removedVolume: number
  levels: number
  warnings: string[]
  /** Problems only the simulation finds (e.g. a shank passing through the stock), for the messages panel. */
  issues?: SimIssue[]
  millis: number
  /** Height-grid meshes: the cutting load per move ([R160]). */
  load?: MoveLoads
}

/** A warning found by a stock simulation, with the 1-based program lines where it happens. */
export interface SimIssue {
  message: string
  lines: number[]
}

export const STOCK_COLORS = {
  top: [0.87, 0.74, 0.56] as [number, number, number],      // uncut stock - maple
  side: [0.74, 0.61, 0.45] as [number, number, number],     // stock sides / bottom
  wall: [0.36, 0.39, 0.44] as [number, number, number],     // machined walls - slate
  floorShallow: [0.60, 0.84, 0.97] as [number, number, number],
  floorDeep: [0.08, 0.24, 0.62] as [number, number, number],
};

/** A closed triangle mesh in work coordinates (3 floats per vertex, 3 indices per triangle, CCW from outside). */
export interface StockStartMesh {
  vert: Float32Array
  tri: Uint32Array
}

/**
 * The raw stock, in work coordinates (mm): a box, or with `round` a cylinder standing on the
 * XY plane, inscribed in the box (diameter = x1 - x0 = y1 - y0); a tube when it also has `inner`.
 */
export interface StockBox {
  x0: number, y0: number, x1: number, y1: number
  /** Z of the stock top (normally 0) and bottom (negative). */
  top: number
  bottom: number
  round?: boolean
  /** Round stock: inner diameter of a tube (its hole goes all the way through). */
  inner?: number
  /**
   * In-process stock ([R190], [R198]): the top surface of the material a setup starts from, as a
   * height field over the box. Without it the material reaches `top` everywhere inside the outline.
   */
  startTop?: StockHeights
  /**
   * In-process stock ([R209]): the lower surface of the material a setup starts from, on the same
   * grid as `startTop` (the lowest point of the starting solid on each vertical line); a column holds
   * material from it up to `startTop`. Without it the material reaches down to `bottom`.
   */
  startBottom?: StockHeights
  /**
   * In-process stock ([R190], [R198]): the starting solid as a closed triangle mesh in work
   * coordinates. `DexelSimulator` slices it vertically per column into disjoint solid Z intervals
   * (so side holes, horizontal bores and overhangs stay open), and 2.5D layers intersect against it.
   */
  startMesh?: StockStartMesh
}

/**
 * Heights (work Z, mm) of the material's top surface at grid points `(x0 + i·cell, y0 + j·cell)`,
 * row-major (`z[j·nx + i]`); `-Infinity` (or anything at or below the stock bottom) where there is
 * no material.
 */
export interface StockHeights {
  x0: number, y0: number, cell: number
  nx: number, ny: number
  z: Float32Array
}

/**
 * Top of the stock's material at (x, y): the nearest {@link StockHeights} sample (clamped to the
 * stock's `bottom`…`top`) or `top` without one. Ignores a round stock's outline.
 */
export function stockTopAt(s: StockBox, x: number, y: number): number {
  const h = s.startTop;
  if (!h) {
    return s.top;
  }
  const i = Math.round((x - h.x0) / h.cell), j = Math.round((y - h.y0) / h.cell);
  if (i < 0 || j < 0 || i >= h.nx || j >= h.ny) {
    return s.bottom;
  }
  const z = h.z[j * h.nx + i];
  return !(z > s.bottom) ? s.bottom : z > s.top ? s.top : z;
}

/**
 * Bottom of the stock's material at (x, y) ([R209]): the nearest `startBottom` sample (clamped to
 * the stock's `bottom`…`top`) or `bottom` without one (or outside its grid).
 */
export function stockBottomAt(s: StockBox, x: number, y: number): number {
  const h = s.startBottom;
  if (!h) {
    return s.bottom;
  }
  const i = Math.round((x - h.x0) / h.cell), j = Math.round((y - h.y0) / h.cell);
  if (i < 0 || j < 0 || i >= h.nx || j >= h.ny) {
    return s.bottom;
  }
  const z = h.z[j * h.nx + i];
  return !(z > s.bottom) ? s.bottom : z > s.top ? s.top : z;
}

export type StockShape = 'auto' | 'box' | 'cylinder' | 'tube';
/** Where the work origin (X0 Y0) is on the stock. */
export type StockOrigin = 'auto' | 'center' | 'lower-left' | 'lower-right' | 'upper-left' | 'upper-right';

/** Stock as entered in the settings; missing values are guessed. */
export interface StockSettings {
  shape: StockShape
  length?: number    // X
  width?: number     // Y
  height?: number    // Z (thickness)
  diameter?: number  // cylinder, tube (outer)
  innerDiameter?: number  // tube
  origin: StockOrigin
}

export const STOCK_ORIGINS: [StockOrigin, string][] = [
  ['auto', 'auto'], ['center', 'centre'], ['lower-left', 'lower left'], ['lower-right', 'lower right'],
  ['upper-left', 'upper left'], ['upper-right', 'upper right']];

const LENGTH_UNITS: { [unit: string]: number } = {
  '': 1, mm: 1, cm: 10, m: 1000, in: 25.4, inch: 25.4, inches: 25.4, '"': 25.4, '\u201d': 25.4, "''": 25.4,
};

/**
 * Parses a length typed by the user into mm: plain numbers are mm; "15mm", "1.5 cm", '3"', "3in",
 * '1/2"' and "1 1/2in" (or "1-1/2in") are converted. Returns undefined for blank or invalid text.
 */
export function parseLength(text: string): number | undefined {
  const m = text.trim().toLowerCase()
    .match(/^(?:(\d+)[\s-]+(?=\d+\s*\/))?(\d*\.?\d+)(?:\s*\/\s*(\d*\.?\d+))?\s*(mm|cm|m|inches|inch|in|"|\u201d|'')?$/);
  if (!m) {
    return undefined;
  }
  let v = parseFloat(m[2]);
  if (m[3]) {
    v /= parseFloat(m[3]);
  }
  if (m[1]) {
    v += parseInt(m[1]);
  }
  v *= LENGTH_UNITS[m[4] ?? ''];
  return isFinite(v) && v > 0 ? v : undefined;
}

export function stockVolume(s: StockBox): number {
  const w = s.x1 - s.x0, h = s.top - s.bottom, id = s.round ? s.inner ?? 0 : 0;
  return s.round ? Math.PI * (w * w - id * id) / 4 * h : w * (s.y1 - s.y0) * h;
}

/** Stock outline as a closed CCW polygon (a circle for round stock), within `tol` mm of the true shape. */
export function stockOutline(s: StockBox, tol = 0.005): [number, number][] {
  if (!s.round) {
    return [[s.x0, s.y0], [s.x1, s.y0], [s.x1, s.y1], [s.x0, s.y1]];
  }
  return circle((s.x0 + s.x1) / 2, (s.y0 + s.y1) / 2, (s.x1 - s.x0) / 2, tol);
}

/** The stock's cross-section as contours: the outline (CCW), and for a tube its hole (CW). */
export function stockContours(s: StockBox, tol = 0.005): [number, number][][] {
  const outline = stockOutline(s, tol);
  if (!s.round || !s.inner) {
    return [outline];
  }
  return [outline, circle((s.x0 + s.x1) / 2, (s.y0 + s.y1) / 2, s.inner / 2, tol).reverse()];
}

function circle(cx: number, cy: number, r: number, tol: number): [number, number][] {
  const n = Math.max(32, Math.ceil(Math.PI / Math.acos(1 - Math.min(tol, r / 2) / r)));
  return Array.from({ length: n }, (_, i) => {
    const a = 2 * Math.PI * i / n;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)] as [number, number];
  });
}

/** Nice round sizes: whole mm, or 1/16" for programs in inches, if within 0.3 mm. */
function snap(v: number, inches: boolean): number {
  const unit = inches ? 25.4 / 16 : 1;
  const r = Math.round(v / unit) * unit;
  return Math.abs(r - v) <= 0.3 ? r : v;
}

/** Thickness guess: the deepest cut plus a margin (the bottom of the stock is not in the program). */
function guessHeight(model: GCodeModel): number {
  const depth = model.hasCuts() ? Math.max(0, -model.cutBounds.min[2]) : 1;
  const h = Math.max(depth * 1.5, depth + 3);
  const unit = model.inches ? 25.4 / 8 : 1;
  return Math.ceil(h / unit - 1e-9) * unit;
}

/**
 * Guesses the stock block from the toolpath, per axis:
 *  - the tool centre starts at 0 (or ends at 0): the origin is on that edge of the stock and the
 *    tool runs edge to edge, as in raster reliefs and facing passes; the stock ends where the tool does;
 *  - the cuts are symmetric around 0: the origin is at the centre;
 *  - otherwise: the cut area plus a margin.
 * The thickness cannot be read from the program: it is the deepest cut plus a margin.
 */
export function guessStock(model: GCodeModel): StockBox {
  const H = guessHeight(model);
  if (!model.hasCuts()) {
    return { x0: -10, y0: -10, x1: 10, y1: 10, top: 0, bottom: -H };
  }
  const c = model.cutCenterBounds, b = model.cutBounds;
  const axis = (k: 0 | 1): [number, number] => {
    const cmin = isFinite(c.min[k]) ? c.min[k] : b.min[k], cmax = isFinite(c.max[k]) ? c.max[k] : b.max[k];
    const size = Math.max(cmax - cmin, b.max[k] - b.min[k], 1);
    const tol = Math.max(0.5, 0.01 * size);
    const margin = Math.max(3, 0.05 * size);
    if (Math.abs(cmin) <= tol && cmax > tol) {
      return [0, snap(cmax, model.inches)];
    }
    if (Math.abs(cmax) <= tol && cmin < -tol) {
      return [-snap(-cmin, model.inches), 0];
    }
    if (Math.abs(cmin + cmax) <= tol) {
      const half = snap(2 * (Math.max(-b.min[k], b.max[k]) + margin), model.inches) / 2;
      return [-half, half];
    }
    return [b.min[k] - margin, b.max[k] + margin];
  };
  const [x0, x1] = axis(0);
  const [y0, y1] = axis(1);
  return { x0, y0, x1, y1, top: 0, bottom: -H };
}

/** Farthest distance from (cx, cy) reached by the tool below Z0. */
function cutRadius(model: GCodeModel, cx: number, cy: number): number {
  let r = 0;
  for (const m of model.moves) {
    if (Math.min(m.z0, m.z1) >= 0) {
      continue;
    }
    const R = m.toolDiameter / 2;
    if (m.arc) {
      r = Math.max(r, Math.hypot(m.arc.cx - cx, m.arc.cy - cy) + m.arc.r + R);
    } else {
      r = Math.max(r, Math.hypot(m.x0 - cx, m.y0 - cy) + R, Math.hypot(m.x1 - cx, m.y1 - cy) + R);
    }
  }
  return r || 10;
}

/**
 * Places a stock of the given size so that the work origin is at `origin`, or where the cuts fit, with
 * its top at `top` (Z0 unless the (STOCK ...) comment places it).
 */
function place(model: GCodeModel, L: number, W: number, H: number, origin: StockOrigin, top = 0): StockBox {
  const at = (x0: number, y0: number): StockBox => ({ x0, y0, x1: x0 + L, y1: y0 + W, top, bottom: top - H });
  switch (origin) {
    case 'center':
      return at(-L / 2, -W / 2);
    case 'lower-left':
      return at(0, 0);
    case 'lower-right':
      return at(-L, 0);
    case 'upper-left':
      return at(0, -W);
    case 'upper-right':
      return at(-L, -W);
  }
  // auto: the first placement that contains the cuts, else centred on them
  const cb: Bounds = model.cutBounds;
  if (!model.hasCuts()) {
    return at(-L / 2, -W / 2);
  }
  const eps = 0.5;
  const candidates: [number, number][] = [[-L / 2, -W / 2], [0, 0], [-L, 0], [-L, -W], [0, -W]];
  for (const [x0, y0] of candidates) {
    const s = at(x0, y0);
    if (cb.min[0] >= s.x0 - eps && cb.min[1] >= s.y0 - eps && cb.max[0] <= s.x1 + eps && cb.max[1] <= s.y1 + eps) {
      return s;
    }
  }
  const mx = (cb.min[0] + cb.max[0]) / 2, my = (cb.min[1] + cb.max[1]) / 2;
  return at(mx - L / 2, my - W / 2);
}

/**
 * The stock to simulate: the settings, completed with the (STOCK ...) comment and the guess. A comment
 * with the stock's lowest corner ([R48]) places it exactly (top at its `Z + H`) while the origin is
 * `auto` and no size is typed; otherwise Z0 is the top of the stock.
 */
export function resolveStock(model: GCodeModel, settings: StockSettings): StockBox {
  const shape: StockShape = settings.shape == 'auto' ? (model.stock?.shape ?? 'auto') : settings.shape;
  if (shape == 'tube') {
    // the cylinder, with a hole: from settings, (STOCK ... ID=), or half the outer diameter
    const c = resolveStock(model, {...settings, shape: 'cylinder'});
    const D = c.x1 - c.x0;
    const id = settings.innerDiameter || model.stock?.innerDiameter || snap(D / 2, model.inches);
    return {...c, inner: Math.min(id, D - 0.1)};
  }
  const guess = guessStock(model);
  const H = settings.height || model.stock?.height || (guess.top - guess.bottom);
  const corner = model.stock?.min;
  const top = corner ? corner[2] + model.stock!.height : 0;
  if (shape == 'cylinder') {
    // a box size from the settings or the (STOCK ...) comment: the cylinder inscribed in that box
    const boxL = settings.length || model.stock?.length, boxW = settings.width || model.stock?.width;
    if (!settings.diameter && boxL && boxW) {
      const box = resolveStock(model, { ...settings, shape: 'box' });
      const D = Math.min(box.x1 - box.x0, box.y1 - box.y0);
      const cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2;
      return { x0: cx - D / 2, y0: cy - D / 2, x1: cx + D / 2, y1: cy + D / 2, top: box.top, bottom: box.bottom, round: true };
    }
    // axis at the origin, unless the cuts are clearly elsewhere (then centred on them)
    const cb = model.cutBounds;
    let cx = 0, cy = 0;
    if (settings.origin == 'auto' && model.hasCuts()) {
      const mx = (cb.min[0] + cb.max[0]) / 2, my = (cb.min[1] + cb.max[1]) / 2;
      const size = Math.max(cb.max[0] - cb.min[0], cb.max[1] - cb.min[1]);
      if (Math.hypot(mx, my) > 0.05 * size) {
        cx = mx;
        cy = my;
      }
    }
    let D = settings.diameter;
    if (!D) {
      const reach = cutRadius(model, cx, cy);
      D = snap(2 * (reach + Math.max(2, 0.03 * reach)), model.inches);
    }
    return { x0: cx - D / 2, y0: cy - D / 2, x1: cx + D / 2, y1: cy + D / 2, top, bottom: top - H, round: true };
  }
  const L = settings.length || model.stock?.length;
  const W = settings.width || model.stock?.width;
  if (settings.diameter && !settings.length && !settings.width) {
    // a diameter from the settings: the box around that cylinder
    const c = resolveStock(model, { ...settings, shape: 'cylinder' });
    return { x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, top: c.top, bottom: c.bottom };
  }
  if (!L && !W && settings.origin == 'auto') {
    return { ...guess, bottom: guess.top - H };
  }
  if (corner && settings.origin == 'auto' && !settings.length && !settings.width) {
    // CAM-posted stock: exactly where the comment's lowest corner puts it ([R54])
    return { x0: corner[0], y0: corner[1], x1: corner[0] + model.stock!.length, y1: corner[1] + model.stock!.width, top, bottom: top - H };
  }
  if (settings.origin == 'auto' && !model.stock) {
    // a size typed in the settings: keep the guessed origin (an edge at 0, the centre) per axis
    const anchor = (lo: number, hi: number, size: number): number => {
      const tol = 0.01 * Math.max(1, hi - lo);
      if (Math.abs(lo) <= tol) {
        return 0;
      }
      if (Math.abs(hi) <= tol) {
        return -size;
      }
      return (lo + hi) / 2 - size / 2;
    };
    const l = L || guess.x1 - guess.x0, w = W || guess.y1 - guess.y0;
    const x0 = anchor(guess.x0, guess.x1, l), y0 = anchor(guess.y0, guess.y1, w);
    return { x0, y0, x1: x0 + l, y1: y0 + w, top: 0, bottom: -H };
  }
  return place(model, L || guess.x1 - guess.x0, W || guess.y1 - guess.y0, H, settings.origin, top);
}

/** Box stock with optional size overrides (kept for compatibility). */
export function defaultStock(model: GCodeModel, override?: { length?: number, width?: number, height?: number }): StockBox {
  return resolveStock(model, { shape: 'box', origin: 'auto', ...override });
}
