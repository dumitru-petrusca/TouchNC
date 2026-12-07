/**
 * Manual operations for the Manual page: patterns of points (bolt circle, grid, ...) that the
 * machine is stepped through one point at a time. Pure geometry, no DOM: the page draws and moves
 * from the same point list, so the drawing and the motion always agree.
 */

export interface Point {
    x: number
    y: number
}

export type ParamKind = 'length' | 'count' | 'angle' | 'toggle';

export interface Param {
    key: string
    label: string
    kind: ParamKind
    def: number
    min?: number
    max?: number
}

export type Values = Record<string, number>;

/** Guides drawn under the points in the preview (dashed). */
export interface Guide {
    circle?: { cx: number, cy: number, r: number }
    /** Separate straight lines, e.g. the rows and columns of a grid. */
    lines?: [Point, Point][]
}

export interface ManualOp {
    name: string
    /** Short name for the operation button. */
    label: string
    /** Title above the settings. */
    title: string
    /** SVG source of the icon (24x24, drawn in currentColor). */
    icon: string
    params: Param[]
    points(v: Values): Point[]
    guide?(v: Values): Guide
}

const rad = (deg: number) => deg * Math.PI / 180;

const rotate = (p: Point, origin: Point, deg: number): Point => {
    const c = Math.cos(rad(deg)), s = Math.sin(rad(deg));
    const dx = p.x - origin.x, dy = p.y - origin.y;
    return {x: origin.x + dx * c - dy * s, y: origin.y + dx * s + dy * c};
};

export const circleOp: ManualOp = {
    name: 'circle',
    label: 'Circle',
    title: 'Circle',
    icon: '<circle cx="12" cy="12" r="8" fill="none" stroke-dasharray="2 2"/><circle cx="12" cy="4" r="2" fill="currentColor"/><circle cx="19" cy="16" r="2" fill="currentColor"/><circle cx="5" cy="16" r="2" fill="currentColor"/>',
    params: [
        {key: 'cx', label: 'Centre X', kind: 'length', def: 0},
        {key: 'cy', label: 'Centre Y', kind: 'length', def: 0},
        {key: 'dia', label: 'Diameter', kind: 'length', def: 50, min: 0},
        {key: 'count', label: 'Holes', kind: 'count', def: 6, min: 1, max: 360},
        {key: 'start', label: 'Start angle', kind: 'angle', def: 90},
        {key: 'span', label: 'Span', kind: 'angle', def: 360, min: -360, max: 360},
    ],
    points(v) {
        const n = Math.max(1, Math.round(v.count));
        const r = v.dia / 2;
        // a full circle spaces the holes evenly around it; a partial one puts holes at both ends
        const full = Math.abs(Math.abs(v.span) - 360) < 1e-9;
        const step = n == 1 ? 0 : full ? v.span / n : v.span / (n - 1);
        return Array.from({length: n}, (_, i) => {
            const a = rad(v.start + i * step);
            return {x: v.cx + r * Math.cos(a), y: v.cy + r * Math.sin(a)};
        });
    },
    guide: v => ({circle: {cx: v.cx, cy: v.cy, r: v.dia / 2}}),
};

export const gridOp: ManualOp = {
    name: 'grid',
    label: 'Grid',
    title: 'Grid',
    icon: '<g fill="currentColor" stroke="none"><circle cx="5" cy="5" r="2"/><circle cx="12" cy="5" r="2"/><circle cx="19" cy="5" r="2"/><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="12" cy="19" r="2"/><circle cx="19" cy="19" r="2"/></g>',
    params: [
        {key: 'sx', label: 'Start X', kind: 'length', def: 0},
        {key: 'sy', label: 'Start Y', kind: 'length', def: 0},
        {key: 'nx', label: 'Count X', kind: 'count', def: 3, min: 1, max: 100},
        {key: 'ny', label: 'Count Y', kind: 'count', def: 2, min: 1, max: 100},
        {key: 'dx', label: 'Spacing X', kind: 'length', def: 20},
        {key: 'dy', label: 'Spacing Y', kind: 'length', def: 20},
        {key: 'angle', label: 'Angle', kind: 'angle', def: 0},
    ],
    points(v) {
        const nx = Math.max(1, Math.round(v.nx)), ny = Math.max(1, Math.round(v.ny));
        const start = {x: v.sx, y: v.sy};
        const pts: Point[] = [];
        for (let j = 0; j < ny; j++) {
            for (let k = 0; k < nx; k++) {
                const i = j % 2 == 0 ? k : nx - 1 - k;  // zig-zag: no long move back at the end of a row
                pts.push(rotate({x: v.sx + i * v.dx, y: v.sy + j * v.dy}, start, v.angle));
            }
        }
        return pts;
    },
    guide(v) {
        // the rows and the columns, through the points
        const nx = Math.max(1, Math.round(v.nx)), ny = Math.max(1, Math.round(v.ny));
        const start = {x: v.sx, y: v.sy};
        const at = (i: number, j: number) => rotate({x: v.sx + i * v.dx, y: v.sy + j * v.dy}, start, v.angle);
        const lines: [Point, Point][] = [];
        if (nx > 1) {
            for (let j = 0; j < ny; j++) {
                lines.push([at(0, j), at(nx - 1, j)]);
            }
        }
        if (ny > 1) {
            for (let i = 0; i < nx; i++) {
                lines.push([at(i, 0), at(i, ny - 1)]);
            }
        }
        return {lines};
    },
};

export const MANUAL_OPS: ManualOp[] = [circleOp, gridOp];

/** The parameter values with defaults for anything missing. */
export function withDefaults(op: ManualOp, v: Values | undefined): Values {
    const out: Values = {...(v ?? {})};
    for (const p of op.params) {
        if (typeof out[p.key] != 'number' || !isFinite(out[p.key])) {
            out[p.key] = p.def;
        }
    }
    return out;
}

/**
 * G-code to move to a point, in absolute coordinates. With `lift`, Z first goes up to the clearance
 * height, then the move is across in XY. Z never goes down: if it is already at or above the
 * clearance it stays where it is.
 */
export function moveCommands(p: Point, opts: { clearance: number, lift: boolean, currentZ: number, decimals: number }): string[] {
    const f = (v: number) => v.toFixed(opts.decimals);
    return opts.lift && opts.currentZ < opts.clearance - 1e-6
        ? [`G90 G0 Z${f(opts.clearance)}`, `G0 X${f(p.x)} Y${f(p.y)}`]
        : [`G90 G0 X${f(p.x)} Y${f(p.y)}`];
}
