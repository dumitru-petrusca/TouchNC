import {panel} from './ui';
import {button, iconText, labelledButton} from './button';
import {Icon} from './icons';
import {Numpad, NumpadType} from './numpad';
import {css, cssClass, setToggled} from './commonStyles';
import {cssVar} from './theme';
import {sendCommandAndGetStatus} from '../http/http';
import {currentState} from '../machine/machine';
import {isInchMode, mmToCurrent} from '../machine/modal';
import {positionChannel, stateChannel, unitChannel} from '../events/eventbus';
import {mdiRows} from './mdi';
import {MANUAL_OPS, ManualOp, moveCommands, Param, Point, pointsOp, Values, withDefaults} from './conversational/op';

/**
 * The Manual page: pick an operation (bolt circle, grid, ...), set it up, then step the machine
 * through its points. Tapping a point in the preview only selects it; the machine moves only on
 * "Next", which lifts to the clearance height first and never moves Z down.
 * Values are in the current units (mm or inches) and are remembered on this device.
 */

const STORAGE_KEY = 'touchnc.manual';

interface Stored {
  op: string
  values: Record<string, Values>
  clearance: number
}

function loadStored(): Stored {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return {op: s.op ?? MDI, values: s.values ?? {}, clearance: s.clearance ?? 5};  // MDI by default
  } catch (e) {
    return {op: MDI, values: {}, clearance: 5};
  }
}

const decimals = () => isInchMode() ? 3 : 2;
const fmt = (v: number) => v.toFixed(decimals());
/** The work position in the current units. */
const machineXYZ = () => (currentState.wpos ?? [0, 0, 0]).map(v => mmToCurrent(v));

class ManualPage {
  private stored = loadStored()
  private op: ManualOp = MANUAL_OPS.find(o => o.name == this.stored.op) ?? MANUAL_OPS[0]
  private target = 0
  private done = new Set<number>()
  private points: Point[] = []

  private readonly canvas = document.createElement('canvas')
  private readonly opButtons = new Map<string, HTMLButtonElement>()
  private readonly setup = panel('manual-setup', setupClass)
  private readonly goBtn = labelledButton('manual-go', Icon.play, 'Next', 'Move the machine to the selected point (then the next one is selected)', () => this.go())
  private readonly mdiPanel = mdiRows(MDI_LINES)
  private preview?: HTMLElement
  /** Preview transform: work coordinates to canvas pixels. */
  private view = {scale: 1, ox: 0, oy: 0}
  private pointRadius = 18

  build(): HTMLElement {
    const opButton = (name: string, label: string, title: string, icon: string, click: () => void) => {
      const b = button(`manual-op-${name}`, '', title, click, '', opBtnClass);
      b.innerHTML = `<svg viewBox="0 0 24 24" width="1.6em" height="1.6em" fill="none" stroke="currentColor" stroke-width="1.6">${icon}</svg><span>${label}</span>`;
      this.opButtons.set(name, b);
      return b;
    };
    // MDI first: a list of command lines, then the pattern operations
    const ops = panel('manual-ops', opsClass, [
      opButton(MDI, 'MDI', 'Type and send G-code commands', MDI_ICON, () => this.selectMdi()),
      ...MANUAL_OPS.map(op => opButton(op.name, op.label, op.title, op.icon, () => this.selectOp(op))),
    ]);
    const preview = this.preview = panel('manual-preview', previewClass, [this.canvas]);
    this.mdiPanel.classList.add(mdiPanelClass.name);
    this.canvas.onpointerup = e => this.tap(e);
    new ResizeObserver(() => this.draw()).observe(preview);

    this.goBtn.classList.add(goClass.name);

    positionChannel.register(() => this.refreshLive(), 'manual-page');
    stateChannel.register(() => this.refreshLive(), 'manual-page');
    unitChannel.register(() => this.selectOp(this.op), 'manual-page');
    window.addEventListener('themechange', () => this.draw());

    const startWithMdi = this.stored.op == MDI;
    this.selectOp(this.op);
    if (startWithMdi) {
      this.selectMdi();
    }
    return panel('manual', pageClass, [panel('', topClass, [ops, preview, this.setup, this.mdiPanel])]);
  }

  // ---- state

  private get values(): Values {
    return withDefaults(this.op, this.stored.values[this.op.name]);
  }

  private setValue(key: string, v: number) {
    this.stored.values[this.op.name] = {...this.values, [key]: v};
    this.changed();
  }

  /** The pattern changed: start again, keeping the selection if it still exists. */
  private changed() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this.stored));
    this.points = this.op.points(this.values);
    this.done.clear();
    this.target = Math.min(this.target, Math.max(0, this.points.length - 1));
    this.buildSetup();
    this.refresh();
  }

  private selectOp(op: ManualOp) {
    this.op = op;
    this.stored.op = op.name;
    this.opButtons.forEach((b, name) => setToggled(b, name == op.name));
    this.showMdi(false);
    this.target = 0;
    this.changed();
  }

  /** The MDI entry: the command lines take the place of the preview, the settings and the action bar. */
  private selectMdi() {
    this.stored.op = MDI;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this.stored));
    this.opButtons.forEach((b, name) => setToggled(b, name == MDI));
    this.showMdi(true);
  }

  private showMdi(mdi: boolean) {
    this.mdiPanel.style.display = mdi ? 'grid' : 'none';  // the list is a grid (one row per line)
    for (const e of [this.preview, this.setup]) {
      if (e) {
        e.style.display = mdi ? 'none' : '';
      }
    }
  }

  private select(i: number) {
    if (i >= 0 && i < this.points.length) {
      this.target = i;
      this.refresh();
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
      this.done.clear();  // all done: going again starts a new round
    }
    commands.reduce((chain, c) => chain.then(() => sendCommandAndGetStatus(c)), Promise.resolve())
        .then(() => {
          this.done.add(index);
          if (index == this.target) {
            this.target = this.nextUndone(index);  // ready for the next Go; tap another point to change it
          }
          this.refresh();
        });
  }

  /** The first point after `i` (going round) that is not done yet, or `i` when all are done. */
  private nextUndone(i: number): number {
    for (let k = 1; k <= this.points.length; k++) {
      const j = (i + k) % this.points.length;
      if (!this.done.has(j)) {
        return j;
      }
    }
    return i;
  }

  // ---- setup panel

  private buildSetup() {
    const rows: HTMLElement[] = [panel('', sectionClass, this.op.title)];
    const v = this.values;
    if (this.op == pointsOp) {
      rows.push(...this.pointRows(v));
    } else {
      for (const p of this.op.params) {
        rows.push(panel('', paramLabelClass, p.label), this.valueButton(p, v[p.key]));
      }
    }
    rows.push(panel('', sectionClass, 'Moves'));
    rows.push(panel('', paramLabelClass, 'Clearance Z'),
        this.numberButton('manual-clearance', fmt(this.stored.clearance), NumpadType.FLOAT, () => '' + this.stored.clearance, x => {
          this.stored.clearance = x;
          this.changed();
        }));
    rows.push(this.goBtn);
    this.setup.replaceChildren(...rows);
  }

  private valueButton(p: Param, value: number): HTMLElement {
    if (p.kind == 'toggle') {
      const b = button('', value ? 'On' : 'Off', p.label, () => this.setValue(p.key, value ? 0 : 1));
      setToggled(b, !!value);
      return b;
    }
    const text = p.kind == 'count' ? '' + Math.round(value) : p.kind == 'angle' ? `${+value.toFixed(2)}\u00b0` : fmt(value);
    return this.numberButton('', text, p.kind == 'count' ? NumpadType.INTEGER : NumpadType.FLOAT, () => '' + value, x => {
      const lo = p.min ?? -1e6, hi = p.max ?? 1e6;
      this.setValue(p.key, Math.min(hi, Math.max(lo, p.kind == 'count' ? Math.round(x) : x)));
    });
  }

  private numberButton(id: string, text: string, type: NumpadType, get: () => string, set: (v: number) => void): HTMLElement {
    return button(id, text, 'Change', () => new Numpad(type, get, s => {
      const x = Number(s);
      if (isFinite(x)) {
        set(x);
      }
    }));
  }

  /** The Points operation: a list of X/Y rows, plus buttons to add one here or by typing. */
  private pointRows(v: Values): HTMLElement[] {
    const n = Math.round(v.n ?? 0);
    const rows: HTMLElement[] = [];
    const save = (values: Values) => {
      this.stored.values[pointsOp.name] = values;
      this.changed();
    };
    for (let i = 0; i < n; i++) {
      const del = button('', iconText(Icon.x, `${i + 1}`), `Remove point ${i + 1}`, () => {
        const pts = pointsOp.points(v).filter((_, k) => k != i);
        save(pointsToValues(pts));
      });
      const coord = (axis: 'x' | 'y') => this.numberButton('', `${axis.toUpperCase()} ${fmt(v[`${axis}${i}`] ?? 0)}`, NumpadType.FLOAT,
          () => '' + (v[`${axis}${i}`] ?? 0), x => save({...v, [`${axis}${i}`]: x}));
      rows.push(panel('', pointRowClass, [del, coord('x'), coord('y')]));
    }
    const add = (p: Point) => save(pointsToValues([...pointsOp.points(v), p]));
    rows.push(panel('', addRowClass, [
        labelledButton('', Icon.crosshair, 'Add here', 'Add the current position as a point', () => {
          const [x, y] = machineXYZ();
          add({x: +x.toFixed(decimals() + 1), y: +y.toFixed(decimals() + 1)});
        }),
        button('', '+ Add', 'Add a point at 0, 0 and type its position', () => add({x: 0, y: 0})),
    ]));
    return rows;
  }

  // ---- live parts: action bar and preview

  private refresh() {
    this.refreshLive();
  }

  private refreshLive() {
    const p = this.points[this.target];
    this.goBtn.disabled = !p || currentState.name != 'Idle';
    this.draw();
  }

  private draw() {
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
    // text in the preview follows the page's text sizes (the canvas works in CSS pixels)
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    const small = 2.08 * rem, label = 2.2 * rem;
    ctx.fillStyle = cssVar('--viewer-bg') || '#fff';
    ctx.fillRect(0, 0, w, h);

    // fit the pattern and its guides (and the work zero, if close) into the view
    const pts = this.points;
    const guide = this.op.guide?.(this.values) ?? {};
    const xs: number[] = pts.map(p => p.x), ys: number[] = pts.map(p => p.y);
    if (guide.circle) {
      xs.push(guide.circle.cx - guide.circle.r, guide.circle.cx + guide.circle.r);
      ys.push(guide.circle.cy - guide.circle.r, guide.circle.cy + guide.circle.r);
    }
    for (const q of [...(guide.polygon ?? []), ...(guide.polyline ?? [])]) {
      xs.push(q.x);
      ys.push(q.y);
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
    const margin = 9 * rem;  // room for the points and their numbers outside them
    const scale = Math.min((w - 2 * margin) / Math.max(x1 - x0, 1e-3), (h - 2 * margin) / Math.max(y1 - y0, 1e-3));
    const ox = w / 2 - (x0 + x1) / 2 * scale, oy = h / 2 + (y0 + y1) / 2 * scale;
    this.view = {scale, ox, oy};
    const X = (x: number) => ox + x * scale, Y = (y: number) => oy - y * scale;

    // point size: a fraction of the closest spacing, readable on a touch screen
    let closest = Infinity;
    for (let i = 1; i < pts.length; i++) {
      closest = Math.min(closest, Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y) * scale);
    }
    const r = this.pointRadius = Math.max(0.7 * rem, Math.min(2.4 * rem, isFinite(closest) ? closest * 0.32 : 2.4 * rem));

    // work zero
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
    if (!pts.some(p => Math.hypot(X(p.x) - X(0), Y(p.y) - Y(0)) < 6 * rem)) {  // unless a point covers it
      ctx.fillText('X0 Y0', X(0) + 8, Y(0) + 6);
    }

    // guides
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
    for (const [line, closed] of [[guide.polygon, true], [guide.polyline, false]] as [Point[] | undefined, boolean][]) {
      if (line && line.length > 1) {
        ctx.beginPath();
        line.forEach((q, i) => i == 0 ? ctx.moveTo(X(q.x), Y(q.y)) : ctx.lineTo(X(q.x), Y(q.y)));
        if (closed) {
          ctx.closePath();
        }
        ctx.stroke();
      }
    }
    ctx.setLineDash([]);

    // the points: done grey, the target blue, the rest open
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
        // the number, above the point
        ctx.fillStyle = isTarget ? TARGET_COLOR : text;
        ctx.font = `bold ${Math.round(Math.max(1.4 * rem, Math.min(label, r)))}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        const ly = py - (isTarget ? r + 3 : r) - 0.4 * rem;
        ctx.lineWidth = 0.6 * rem;  // a halo in the background colour, so guide lines don't cross the number
        ctx.lineJoin = 'round';
        ctx.strokeStyle = cssVar('--viewer-bg') || '#fff';
        ctx.strokeText(`${i + 1}`, px, ly);
        ctx.fillText(`${i + 1}`, px, ly);
      }
    });

    // the machine: a green cross, or an arrow at the edge when it is outside the view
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

  /** A tap on the preview selects the nearest point (it does not move the machine). */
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

const TARGET_COLOR = '#2f74d0';
const MDI = 'mdi';
const MDI_LINES = 10;
const MDI_ICON = '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9 L10 12 L7 15 M12 15 H17"/>';
const MACHINE_COLOR = '#2e9a3a';

function pointsToValues(pts: Point[]): Values {
  const v: Values = {n: pts.length};
  pts.forEach((p, i) => {
    v[`x${i}`] = p.x;
    v[`y${i}`] = p.y;
  });
  return v;
}

export function manualPanel(): HTMLElement {
  return new ManualPage().build();
}

const pageClass = cssClass("manualPage", css`
  display: grid;
  grid-template-rows: minmax(0, 1fr);
  gap: 10px;
  height: 100%;
  min-height: 0;
`)

const topClass = cssClass("manualTop", css`
  display: grid;
  grid-template-columns: 1.15fr 4fr 1.8fr;
  gap: 10px;
  min-height: 0;
`)

const opsClass = cssClass("manualOps", css`
  display: grid;
  grid-auto-rows: 2.25em;
  gap: 10px;
  align-content: start;
  overflow-y: auto;
`)

const opBtnClass = cssClass("manualOpBtn", css`
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.15em;
  font-size: var(--text-small);
`)

const previewClass = cssClass("manualPreview", css`
  position: relative;
  min-height: 0;
  overflow: hidden;
  border: 0.05rem solid var(--border);
`)

cssClass("manualPreview canvas", css`
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  touch-action: manipulation;
`)

const setupClass = cssClass("manualSetup", css`
  display: grid;
  grid-template-columns: 1fr 1.3fr;
  gap: 10px;
  align-content: start;
  overflow-y: auto;
  min-height: 0;
  font-size: var(--text-small);
`)

cssClass("manualSetup .btn", css`
  font-size: var(--text-small);
`)

const sectionClass = cssClass("manualSection", css`
  grid-column: 1 / -1;
  text-align: left;
  font-size: var(--text-normal);
  font-weight: 600;
  border-bottom: 2px solid var(--btn-bg);
  padding-bottom: 2px;
`)

// the Points list: number (tap to remove), X, Y
const pointRowClass = cssClass("manualPointRow", css`
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: 1fr 1.4fr 1.4fr;
  gap: 10px;
`)

const addRowClass = cssClass("manualAddRow", css`
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
`)

const paramLabelClass = cssClass("manualParamLabel", css`
  display: flex;
  align-items: center;
  text-align: left;
`)

const mdiPanelClass = cssClass("manualMdi", css`
  grid-column: 2 / -1;
  min-height: 0;
  font-size: var(--text-normal);
`)

const goClass = cssClass("manualGo", css`
  grid-column: 1 / -1;
  background-color: #2f74d0;  /* TARGET_COLOR, like the running state */
  color: white;
`)
