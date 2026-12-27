import {panel} from '../ui';
import {labelledButton} from '../button';
import {Icon} from '../icons';
import {NumpadType} from '../numpad';
import {btnPrimaryClass, setToggled} from '../commonStyles';
import {cssVar} from '../theme';
import {sendCommandAndGetStatus} from '../../http/http';
import {currentState} from '../../machine/machine';
import {mmToCurrent} from '../../machine/modal';
import {MANUAL_OPS, ManualOp, moveCommands, Param, Point, Values, withDefaults} from './op';
import {cardButton, decimals, labelledNumberButton} from './common';
import {goClass, setupClass, spanRowClass} from './styles';

/**
 * The positioning ops of the Manual page (Circle, Grid): a 2D drawing of the point pattern (tap a
 * point to select it) and the parameter form with "Next", which moves the machine to the selected
 * point and then selects the next one not visited yet.
 */

/** The part of the Manual page's stored state used by the point ops. */
export interface PointStore {
  values: Record<string, Values>
  clearance: number
}

const TARGET_COLOR = '#2f74d0';
const MACHINE_COLOR = '#2e9a3a';

const fmt = (v: number) => v.toFixed(decimals());

/** The work position in the current units. */
const machineXYZ = () => (currentState.wpos ?? [0, 0, 0]).map(v => mmToCurrent(v));

export class PointPanel {
  /** The 2D drawing, for the page's preview area. */
  readonly canvas = document.createElement('canvas')
  /** The parameter form, for the page's setup column. */
  readonly setup = panel('manual-setup', setupClass)
  private op: ManualOp = MANUAL_OPS[0]
  private target = 0
  private done = new Set<number>()
  private points: Point[] = []
  private readonly goBtn = labelledButton('manual-go', Icon.play, 'Next', 'Move the machine to the selected point (then the next one is selected)', () => this.go())
  /** Preview transform: work coordinates to canvas pixels. */
  private view = {scale: 1, ox: 0, oy: 0}
  private pointRadius = 18
  /** The point ops are the page's current mode. */
  private visible = false

  /** @param save stores `stored` (it is part of the page's stored state) */
  constructor(private readonly stored: PointStore, private readonly save: () => void) {
    this.canvas.onpointerup = e => this.tap(e);
    this.goBtn.classList.add(btnPrimaryClass.name, goClass.name);
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    this.canvas.style.display = visible ? '' : 'none';
    this.setup.style.display = visible ? '' : 'none';
  }

  /** Shows `op`, with its first point selected. */
  selectOp(op: ManualOp) {
    this.op = op;
    this.target = 0;
    this.changed();
  }

  private get values(): Values {
    return withDefaults(this.op, this.stored.values[this.op.name]);
  }

  private setValue(key: string, v: number) {
    this.stored.values[this.op.name] = {...this.values, [key]: v};
    this.changed();
  }

  /** Recomputes the points after a change of the parameters (or of the units). */
  changed() {
    this.save();
    this.points = this.op.points(this.values);
    this.done.clear();
    this.target = Math.min(this.target, Math.max(0, this.points.length - 1));
    this.buildSetup();
    this.refreshLive();
  }

  private select(i: number) {
    if (i >= 0 && i < this.points.length) {
      this.target = i;
      this.refreshLive();
    }
  }

  private go() {
    const p = this.points[this.target];
    if (!p || currentState.name != 'Idle') {
      return;
    }
    const commands = moveCommands(p, {
      clearance: this.stored.clearance, lift: true, currentZ: machineXYZ()[2], decimals: decimals() + 1,
    });
    const index = this.target;
    if (this.done.size >= this.points.length) {
      this.done.clear();
    }
    commands.reduce((chain, c) => chain.then(() => sendCommandAndGetStatus(c)), Promise.resolve())
        .then(() => {
          this.done.add(index);
          if (index == this.target) {
            this.target = this.nextUndone(index);
          }
          this.refreshLive();
        });
  }

  private nextUndone(i: number): number {
    for (let k = 1; k <= this.points.length; k++) {
      const j = (i + k) % this.points.length;
      if (!this.done.has(j)) {
        return j;
      }
    }
    return i;
  }

  /** Inline-labelled cards, two per row, an odd last one spanning the row, then `Next` ([R375]). */
  private buildSetup() {
    const cards: HTMLElement[] = [];
    const v = this.values;
    for (const p of this.op.params) {
      cards.push(this.valueButton(p, v[p.key]));
    }
    cards.push(labelledNumberButton('manual-clearance', 'Clearance Z', fmt(this.stored.clearance), NumpadType.FLOAT,
        () => '' + this.stored.clearance, x => {
          this.stored.clearance = x;
          this.changed();
        }));
    if (cards.length % 2 == 1) {
      cards[cards.length - 1].classList.add(spanRowClass.name);
    }
    this.setup.replaceChildren(...cards, this.goBtn);
  }

  private valueButton(p: Param, value: number): HTMLElement {
    if (p.kind == 'toggle') {
      const b = cardButton('', p.label, value ? 'On' : 'Off', p.label, () => this.setValue(p.key, value ? 0 : 1));
      setToggled(b, !!value);
      return b;
    }
    const text = p.kind == 'count' ? '' + Math.round(value) : p.kind == 'angle' ? `${+value.toFixed(2)}\u00b0` : fmt(value);
    return labelledNumberButton('', p.label, text, p.kind == 'count' ? NumpadType.INTEGER : NumpadType.FLOAT, () => '' + value, x => {
      const lo = p.min ?? -1e6, hi = p.max ?? 1e6;
      this.setValue(p.key, Math.min(hi, Math.max(lo, p.kind == 'count' ? Math.round(x) : x)));
    });
  }

  /** Machine state or position changed (only while shown, e.g. not when a move ends after a mode change). */
  refreshLive() {
    if (!this.visible) {
      return;
    }
    const p = this.points[this.target];
    this.goBtn.disabled = !p || currentState.name != 'Idle';
    this.draw();
  }

  /** Draws the points, the guides and the machine position, sized to the canvas holder. */
  draw() {
    const canvas = this.canvas, holder = canvas.parentElement;
    if (!holder) {
      return;
    }
    const dpr = window.devicePixelRatio || 1;
    const w = holder.clientWidth, h = holder.clientHeight;
    if (w == 0 || h == 0) {
      return;
    }
    if (canvas.width != Math.round(w * dpr) || canvas.height != Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const text = cssVar('--text') || '#000', muted = cssVar('--muted') || '#888';
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    const small = 2.08 * rem, label = 2.2 * rem;
    ctx.fillStyle = cssVar('--viewer-bg') || '#fff';
    ctx.fillRect(0, 0, w, h);

    const pts = this.points;
    const guide = this.op.guide?.(this.values) ?? {};
    const xs: number[] = pts.map(p => p.x), ys: number[] = pts.map(p => p.y);
    if (guide.circle) {
      xs.push(guide.circle.cx - guide.circle.r, guide.circle.cx + guide.circle.r);
      ys.push(guide.circle.cy - guide.circle.r, guide.circle.cy + guide.circle.r);
    }
    if (xs.length == 0) {
      xs.push(-10, 10);
      ys.push(-10, 10);
    }
    let x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const size = Math.max(x1 - x0, y1 - y0, 1e-3);
    if (Math.hypot(Math.max(x0, Math.min(0, x1)), Math.max(y0, Math.min(0, y1))) < size * 0.5) {
      x0 = Math.min(x0, 0); x1 = Math.max(x1, 0); y0 = Math.min(y0, 0); y1 = Math.max(y1, 0);
    }
    const margin = 9 * rem;
    const scale = Math.min((w - 2 * margin) / Math.max(x1 - x0, 1e-3), (h - 2 * margin) / Math.max(y1 - y0, 1e-3));
    const ox = w / 2 - (x0 + x1) / 2 * scale, oy = h / 2 + (y0 + y1) / 2 * scale;
    this.view = {scale, ox, oy};
    const X = (x: number) => ox + x * scale, Y = (y: number) => oy - y * scale;

    let closest = Infinity;
    for (let i = 1; i < pts.length; i++) {
      closest = Math.min(closest, Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y) * scale);
    }
    const r = this.pointRadius = Math.max(0.7 * rem, Math.min(2.4 * rem, isFinite(closest) ? closest * 0.32 : 2.4 * rem));

    ctx.strokeStyle = muted;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(X(0) - 10, Y(0)); ctx.lineTo(X(0) + 10, Y(0));
    ctx.moveTo(X(0), Y(0) - 10); ctx.lineTo(X(0), Y(0) + 10);
    ctx.stroke();
    ctx.fillStyle = muted;
    ctx.font = `${small}px sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    if (!pts.some(p => Math.hypot(X(p.x) - X(0), Y(p.y) - Y(0)) < 6 * rem)) {
      ctx.fillText('X0 Y0', X(0) + 8, Y(0) + 6);
    }

    ctx.setLineDash([6, 6]);
    ctx.lineWidth = 2;
    ctx.strokeStyle = muted;
    if (guide.circle) {
      ctx.beginPath();
      ctx.arc(X(guide.circle.cx), Y(guide.circle.cy), guide.circle.r * scale, 0, 2 * Math.PI);
      ctx.stroke();
    }
    for (const [a, b] of guide.lines ?? []) {
      ctx.beginPath();
      ctx.moveTo(X(a.x), Y(a.y));
      ctx.lineTo(X(b.x), Y(b.y));
      ctx.stroke();
    }
    ctx.setLineDash([]);

    pts.forEach((p, i) => {
      const px = X(p.x), py = Y(p.y);
      const isTarget = i == this.target;
      ctx.beginPath();
      ctx.arc(px, py, isTarget ? r + 3 : r, 0, 2 * Math.PI);
      ctx.fillStyle = this.done.has(i) ? muted : (cssVar('--viewer-bg') || '#fff');
      ctx.fill();
      ctx.lineWidth = isTarget ? 6 : 2;
      ctx.strokeStyle = isTarget ? TARGET_COLOR : text;
      ctx.stroke();
      if (pts.length <= 100) {
        ctx.fillStyle = isTarget ? TARGET_COLOR : text;
        ctx.font = `bold ${Math.round(Math.max(1.4 * rem, Math.min(label, r)))}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        const ly = py - (isTarget ? r + 3 : r) - 0.4 * rem;
        ctx.lineWidth = 0.6 * rem;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = cssVar('--viewer-bg') || '#fff';
        ctx.strokeText(`${i + 1}`, px, ly);
        ctx.fillText(`${i + 1}`, px, ly);
      }
    });

    const [mx, my] = machineXYZ();
    let px = X(mx), py = Y(my);
    ctx.strokeStyle = MACHINE_COLOR;
    ctx.fillStyle = MACHINE_COLOR;
    ctx.lineWidth = 3;
    if (px >= 0 && px <= w && py >= 0 && py <= h) {
      ctx.beginPath();
      ctx.moveTo(px - 14, py); ctx.lineTo(px + 14, py);
      ctx.moveTo(px, py - 14); ctx.lineTo(px, py + 14);
      ctx.stroke();
    } else {
      const ax = w / 2, ay = h / 2, dx = px - ax, dy = py - ay;
      const t = Math.min((w / 2 - 16) / Math.abs(dx || 1e-9), (h / 2 - 16) / Math.abs(dy || 1e-9));
      px = ax + dx * t; py = ay + dy * t;
      const d = Math.hypot(dx, dy), ux = dx / d, uy = dy / d;
      ctx.beginPath();
      ctx.moveTo(px + ux * 12, py + uy * 12);
      ctx.lineTo(px - ux * 8 - uy * 9, py - uy * 8 + ux * 9);
      ctx.lineTo(px - ux * 8 + uy * 9, py - uy * 8 - ux * 9);
      ctx.closePath();
      ctx.fill();
    }
  }

  private tap(e: PointerEvent) {
    const rect = this.canvas.getBoundingClientRect();
    const tx = e.clientX - rect.left, ty = e.clientY - rect.top;
    const {scale, ox, oy} = this.view;
    let best = -1, bestD = Math.max(28, this.pointRadius + 10);
    this.points.forEach((p, i) => {
      const d = Math.hypot(ox + p.x * scale - tx, oy - p.y * scale - ty);
      if (d < bestD) {
        best = i;
        bestD = d;
      }
    });
    if (best >= 0) {
      this.select(best);
    }
  }
}
