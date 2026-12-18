import {element, panel} from '../ui';
import {button, iconText} from '../button';
import {Icon} from '../icons';
import {NumpadType} from '../numpad';
import {css, cssClass, setToggled} from '../commonStyles';
import {cssVar} from '../theme';
import {ConfirmDialog} from '../../dialog/confirmdlg';
import {sendCommandAndGetStatus} from '../../http/http';
import {currentState} from '../../machine/machine';
import {currentToMm, isMmMode, mmToCurrent, mmToDisplay} from '../../machine/modal';
import {
  CenterFitResult,
  CenterMode,
  CenterPoint,
  DEFAULT_TIP_DIA_MM,
  EdgeMode,
  fitCenter,
  isEdgeMode,
} from './centerMath';
import {decimals, numberButton} from './common';

/**
 * Interactive Measure (Edge & Center Finder) panel for the Manual tab ([U81], [R173]):
 *  - Four center modes: `ID` (bore), `OD` (boss), `Inside` (inner walls / pocket), `Outside`
 *    (outer walls / block).
 *  - Four single-edge modes: `X+`, `X−`, `Y+`, `Y−` (probe moves in that axis/direction into
 *    the wall; material sits on that side; edge position offsets by `±Tip Ø / 2`).
 *  - Configurable edge-finder / probe `Tip Ø` (default 2.54 mm / 0.100").
 *  - Live 2D canvas renders shaded material walls/circles, each recorded touch as a scaled
 *    probe-tip circle tangent to the walls, the live green probe tip, and the measured edge/center.
 *  - Recorded points are independent snapshots of work XY (stored in mm) so editing an axis
 *    in the DRO never shifts previously recorded touches; `Set X0`/`Set Y0`/`Set X0 Y0` shifts
 *    them into the new origin so the measured feature reads `0.00`.
 */

export interface CenterStore {
  centerTipDia?: number;
  centerMode?: CenterMode;
}

export const ALL_CENTER_MODES: readonly CenterMode[] = [
  'id', 'od', 'inside', 'outside', 'edge-x+', 'edge-x-', 'edge-y+', 'edge-y-',
];

const CENTER_MODES: {mode: CenterMode; label: string; title: string}[] = [
  {mode: 'id', label: 'ID', title: 'Inside bore (3+ points around inside wall)'},
  {mode: 'od', label: 'OD', title: 'Outside boss (3+ points around outside wall)'},
  {mode: 'inside', label: 'Inside', title: 'Opposing inner walls / pocket (2 pts single-axis, 4 pts XY)'},
  {mode: 'outside', label: 'Outside', title: 'Opposing outer walls / block (2 pts single-axis, 4 pts XY)'},
];

const EDGE_MODES: {mode: EdgeMode; label: string; title: string; icon: string}[] = [
  {
    mode: 'edge-x+',
    label: 'X+',
    title: 'Touch edge moving +X (material on right, edge = X + R)',
    icon: '<rect x="14" y="3" width="7" height="18" fill="currentColor" opacity="0.32"/><line x1="14" y1="3" x2="14" y2="21" stroke="currentColor" stroke-width="2"/><circle cx="7" cy="12" r="3" stroke="currentColor" stroke-width="1.8" fill="none"/><path d="M10 12 H13" stroke="currentColor" stroke-width="1.8"/>',
  },
  {
    mode: 'edge-x-',
    label: 'X\u2212',
    title: 'Touch edge moving \u2212X (material on left, edge = X \u2212 R)',
    icon: '<rect x="3" y="3" width="7" height="18" fill="currentColor" opacity="0.32"/><line x1="10" y1="3" x2="10" y2="21" stroke="currentColor" stroke-width="2"/><circle cx="17" cy="12" r="3" stroke="currentColor" stroke-width="1.8" fill="none"/><path d="M11 12 H14" stroke="currentColor" stroke-width="1.8"/>',
  },
  {
    mode: 'edge-y+',
    label: 'Y+',
    title: 'Touch edge moving +Y (material in back, edge = Y + R)',
    icon: '<rect x="3" y="3" width="18" height="7" fill="currentColor" opacity="0.32"/><line x1="3" y1="10" x2="21" y2="10" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="17" r="3" stroke="currentColor" stroke-width="1.8" fill="none"/><path d="M12 11 V14" stroke="currentColor" stroke-width="1.8"/>',
  },
  {
    mode: 'edge-y-',
    label: 'Y\u2212',
    title: 'Touch edge moving \u2212Y (material in front, edge = Y \u2212 R)',
    icon: '<rect x="3" y="14" width="18" height="7" fill="currentColor" opacity="0.32"/><line x1="3" y1="14" x2="21" y2="14" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="7" r="3" stroke="currentColor" stroke-width="1.8" fill="none"/><path d="M12 10 V13" stroke="currentColor" stroke-width="1.8"/>',
  },
];

const FIT_COLOR = '#2f74d0';
const WALL_STROKE = '#5ea4f8';
const MATERIAL_FILL = 'rgba(92, 134, 178, 0.24)';
const TIP_FILL = 'rgba(47, 116, 208, 0.28)';
const LIVE_TIP_FILL = 'rgba(46, 154, 58, 0.28)';
const CENTER_COLOR = '#e8590c';
const MACHINE_COLOR = '#2e9a3a';
const WARN_COLOR = '#ffb547';
const ERR_COLOR = '#d94a4a';
const DUPLICATE_TOL_MM = 0.005;

function currentWorkXY(): CenterPoint {
  const wpos = currentState.wpos ?? [0, 0, 0];
  return {x: wpos[0] ?? 0, y: wpos[1] ?? 0};
}

function unitSuffix(): string {
  return isMmMode() ? 'mm' : 'in';
}

function fmtCoord(mm: number): string {
  return mmToDisplay(mm);
}

function fmtErr(mm: number): string {
  const d = isMmMode() ? 3 : 4;
  return mmToCurrent(mm).toFixed(d);
}

function fmtGcode(mm: number): string {
  const d = decimals() + 1;
  return Number(mmToCurrent(mm).toFixed(d)).toString();
}

export class CenterPanel {
  /** The 2D live measurement preview canvas. */
  readonly canvas = document.createElement('canvas');
  /** The right-hand controls & recorded-points panel. */
  readonly setup = panel('center-setup', centerSetupClass);

  private points: CenterPoint[] = [];
  private visible = false;
  private hint = '';

  private readonly modeButtons = new Map<CenterMode, HTMLButtonElement>();
  private readonly recordBtn: HTMLButtonElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly tipHost = panel('', centerTipHostClass);
  private readonly resultEl = panel('center-result', centerResultClass);
  private readonly listEl = panel('center-points', centerListClass);
  private readonly zeroBtn: HTMLButtonElement;
  private readonly goBtn: HTMLButtonElement;

  constructor(private readonly stored: CenterStore, private readonly save: () => void) {
    const centerRow = panel('center-modes', centerModeRowClass, CENTER_MODES.map(m => {
      const b = button(`center-mode-${m.mode}`, m.label, m.title, () => this.setMode(m.mode), '', centerModeBtnClass);
      this.modeButtons.set(m.mode, b);
      return b;
    }));
    const edgeRow = panel('center-edge-modes', centerModeRowClass, EDGE_MODES.map(m => {
      const b = button(`center-mode-${m.mode}`, '', m.title, () => this.setMode(m.mode), '', centerModeBtnClass.plus(centerEdgeBtnClass));
      b.innerHTML = `<svg viewBox="0 0 24 24" width="1.15em" height="1.15em">${m.icon}</svg><span>${m.label}</span>`;
      this.modeButtons.set(m.mode, b);
      return b;
    }));
    const modeGrid = panel('', centerModeGridClass, [centerRow, edgeRow]);

    this.recordBtn = button('center-record', 'Record Point', 'Record current XY position', () => this.recordPoint(), '', centerRecordBtnClass);
    this.clearBtn = button('center-clear', 'Clear', 'Clear all recorded points', () => this.clearPoints(), '', centerClearBtnClass);
    this.zeroBtn = button('center-zero', iconText(Icon.delete, 'Set X0 Y0'), 'Set measured feature as work zero', () => this.setFeatureZero(), '', centerZeroBtnClass);
    this.goBtn = button('center-go', iconText(Icon.gotoZero, 'Go Center'), 'Move to the measured feature at current Z', () => this.goToFeature(), '', centerGoBtnClass);

    const captureRow = panel('', centerCaptureRowClass, [this.recordBtn, this.clearBtn]);
    const tipRow = panel('', centerTipRowClass, [
      element('span', '', centerTipLabelClass, 'Probe / Tip \u00d8'),
      this.tipHost,
    ]);
    const actionsRow = panel('center-actions', centerActionsRowClass, [this.zeroBtn, this.goBtn]);

    this.setup.replaceChildren(modeGrid, tipRow, captureRow, this.resultEl, this.listEl, actionsRow);
    this.renderAll();
  }

  private get mode(): CenterMode {
    const m = this.stored.centerMode;
    return m && ALL_CENTER_MODES.includes(m) ? m : 'id';
  }

  private get tipDiaMm(): number {
    return typeof this.stored.centerTipDia == 'number' && this.stored.centerTipDia >= 0
      ? this.stored.centerTipDia
      : DEFAULT_TIP_DIA_MM;
  }

  private setMode(mode: CenterMode) {
    this.stored.centerMode = mode;
    this.hint = '';
    this.save();
    this.renderAll();
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    this.canvas.style.display = visible ? '' : 'none';
    this.setup.style.display = visible ? '' : 'none';
    if (visible) {
      this.renderAll();
    }
  }

  /** Re-render controls and canvas (e.g. when units or theme change). */
  refresh() {
    this.renderAll();
  }

  /** Machine state or position changed. */
  refreshLive() {
    if (!this.visible) {
      return;
    }
    this.renderAll();
  }

  private fit(): CenterFitResult {
    return fitCenter(this.points, this.tipDiaMm, this.mode);
  }

  private recordPoint() {
    const pos = currentWorkXY();
    if (this.points.some(p => Math.hypot(p.x - pos.x, p.y - pos.y) < DUPLICATE_TOL_MM)) {
      this.hint = 'Same point as an existing touch — move to a new edge first.';
      this.renderAll();
      return;
    }
    if ((this.mode == 'inside' || this.mode == 'outside') && this.points.length >= 4) {
      this.hint = '4 walls already recorded — delete a point or tap Clear to start over.';
      this.renderAll();
      return;
    }
    this.hint = '';
    this.points.push({x: pos.x, y: pos.y});
    this.renderAll();
  }

  private removePoint(index: number) {
    this.hint = '';
    this.points.splice(index, 1);
    this.renderAll();
  }

  private clearPoints() {
    this.hint = '';
    this.points = [];
    this.renderAll();
  }

  private setFeatureZero() {
    const res = this.fit();
    if (currentState.name != 'Idle') return;
    const cur = currentWorkXY();
    if (res.kind == 'circle' || res.kind == 'rect') {
      sendCommandAndGetStatus(`G10 L20 P0 X${fmtGcode(cur.x - res.cx)} Y${fmtGcode(cur.y - res.cy)}`);
      this.points = this.points.map(p => ({x: p.x - res.cx, y: p.y - res.cy}));
      this.renderAll();
    } else if (res.kind == 'planes') {
      if (res.pair.axis == 'x') {
        sendCommandAndGetStatus(`G10 L20 P0 X${fmtGcode(cur.x - res.pair.center)}`);
        this.points = this.points.map(p => ({x: p.x - res.pair.center, y: p.y}));
      } else {
        sendCommandAndGetStatus(`G10 L20 P0 Y${fmtGcode(cur.y - res.pair.center)}`);
        this.points = this.points.map(p => ({x: p.x, y: p.y - res.pair.center}));
      }
      this.renderAll();
    } else if (res.kind == 'edge') {
      if (res.axis == 'x') {
        sendCommandAndGetStatus(`G10 L20 P0 X${fmtGcode(cur.x - res.position)}`);
        this.points = this.points.map(p => ({x: p.x - res.position, y: p.y}));
      } else {
        sendCommandAndGetStatus(`G10 L20 P0 Y${fmtGcode(cur.y - res.position)}`);
        this.points = this.points.map(p => ({x: p.x, y: p.y - res.position}));
      }
      this.renderAll();
    }
  }

  private goToFeature() {
    const res = this.fit();
    if (currentState.name != 'Idle') return;
    const u = unitSuffix();
    if (res.kind == 'circle' || res.kind == 'rect') {
      const label = `X${fmtCoord(res.cx)} Y${fmtCoord(res.cy)} ${u}`;
      new ConfirmDialog(
        `Move XY to center (${label}) at current Z? Make sure the tool is clear.`,
        () => {
          sendCommandAndGetStatus(`G90 G0 X${fmtGcode(res.cx)} Y${fmtGcode(res.cy)}`);
        },
      );
    } else if (res.kind == 'planes') {
      const isX = res.pair.axis == 'x';
      const targetMm = res.pair.center;
      const axisU = isX ? 'X' : 'Y';
      const label = `${axisU}${fmtCoord(targetMm)} ${u}`;
      new ConfirmDialog(
        `Move ${axisU} to center (${label}) at current Z? Make sure the tool is clear.`,
        () => {
          sendCommandAndGetStatus(`G90 G0 ${axisU}${fmtGcode(targetMm)}`);
        },
      );
    } else if (res.kind == 'edge') {
      const isX = res.axis == 'x';
      const targetMm = res.position;
      const axisU = isX ? 'X' : 'Y';
      const label = `${axisU}${fmtCoord(targetMm)} ${u}`;
      new ConfirmDialog(
        `Move ${axisU} to edge (${label}) at current Z? Make sure the tool is clear.`,
        () => {
          sendCommandAndGetStatus(`G90 G0 ${axisU}${fmtGcode(targetMm)}`);
        },
      );
    }
  }

  private renderAll() {
    const res = this.fit();
    const idle = currentState.name == 'Idle';
    const hasFeature = res.kind == 'circle' || res.kind == 'planes' || res.kind == 'rect' || res.kind == 'edge';

    this.modeButtons.forEach((b, m) => setToggled(b, m == this.mode));

    const tipText = `${fmtCoord(this.tipDiaMm)} ${unitSuffix()}`;
    const tipRaw = fmtCoord(this.tipDiaMm);
    const tipBtn = numberButton('center-tip', tipText, NumpadType.FLOAT, () => tipRaw, v => {
      this.stored.centerTipDia = Math.max(0, currentToMm(v));
      this.save();
      this.renderAll();
    });
    tipBtn.classList.add(centerTipBtnClass.name);
    this.tipHost.replaceChildren(tipBtn);

    if (res.kind == 'edge') {
      const axisU = res.axis.toUpperCase();
      this.zeroBtn.replaceChildren(...iconText(Icon.delete, `Set ${axisU}0`));
      this.goBtn.replaceChildren(...iconText(Icon.gotoZero, `Go ${axisU} Edge`));
    } else if (res.kind == 'planes') {
      const axisU = res.pair.axis.toUpperCase();
      this.zeroBtn.replaceChildren(...iconText(Icon.delete, `Set ${axisU}0`));
      this.goBtn.replaceChildren(...iconText(Icon.gotoZero, `Go ${axisU}`));
    } else if (isEdgeMode(this.mode)) {
      const axisU = this.mode == 'edge-x+' || this.mode == 'edge-x-' ? 'X' : 'Y';
      this.zeroBtn.replaceChildren(...iconText(Icon.delete, `Set ${axisU}0`));
      this.goBtn.replaceChildren(...iconText(Icon.gotoZero, `Go ${axisU} Edge`));
    } else {
      this.zeroBtn.replaceChildren(...iconText(Icon.delete, 'Set X0 Y0'));
      this.goBtn.replaceChildren(...iconText(Icon.gotoZero, 'Go Center'));
    }

    this.clearBtn.disabled = this.points.length == 0;
    this.zeroBtn.disabled = !hasFeature || !idle;
    this.goBtn.disabled = !hasFeature || !idle;

    this.renderResult(res);
    this.renderPointsList(res);
    if (this.visible) {
      this.draw(res);
    }
  }

  private renderResult(res: CenterFitResult) {
    const rows: HTMLElement[] = [];
    const u = unitSuffix();
    if (res.kind == 'need-points') {
      const remaining = res.needed - res.count;
      const desc = res.mode == 'id'
        ? `Touch ${remaining} more point${remaining == 1 ? '' : 's'} on the inside bore wall.`
        : res.mode == 'od'
        ? `Touch ${remaining} more point${remaining == 1 ? '' : 's'} around the outside boss.`
        : res.mode == 'inside'
        ? `Touch ${remaining} more opposing inner wall${remaining == 1 ? '' : 's'} (or 4 for XY).`
        : res.mode == 'outside'
        ? `Touch ${remaining} more opposing outer wall${remaining == 1 ? '' : 's'} (or 4 for XY).`
        : res.mode == 'edge-x+'
        ? 'Touch wall moving +X (material on right) and tap Record Point.'
        : res.mode == 'edge-x-'
        ? 'Touch wall moving \u2212X (material on left) and tap Record Point.'
        : res.mode == 'edge-y+'
        ? 'Touch wall moving +Y (material in back) and tap Record Point.'
        : 'Touch wall moving \u2212Y (material in front) and tap Record Point.';
      rows.push(element('div', '', centerHintClass, desc));
    } else if (res.kind == 'collinear') {
      rows.push(element('div', '', centerWarnClass, 'Points are nearly collinear — spread touches around the circle.'));
    } else if (res.kind == 'edge') {
      const axisU = res.axis.toUpperCase();
      const signStr = res.materialSign > 0 ? '+' : '\u2212';
      rows.push(
        this.kvRow(`Edge ${axisU}`, `${axisU} ${fmtCoord(res.position)} ${u}`),
        this.kvRow('Tip Offset', `${signStr}${fmtCoord(this.tipDiaMm / 2)} ${u}`),
      );
      if (this.points.length >= 2) {
        const spEl = this.kvRow('Spread', `${fmtErr(res.spread)} ${u} (${this.points.length} pts)`);
        if (res.spread > 0.05) {
          spEl.classList.add(centerErrTextClass.name);
        } else if (res.spread > 0.02) {
          spEl.classList.add(centerWarnTextClass.name);
        } else {
          spEl.classList.add(centerOkTextClass.name);
        }
        rows.push(spEl);
      } else {
        rows.push(element('div', '', centerSubNoteClass, 'Optional: record more points along the edge to average & check skew.'));
      }
    } else if (res.kind == 'planes') {
      const isX = res.pair.axis == 'x';
      const axisU = isX ? 'X' : 'Y';
      const label = res.mode == 'inside' ? `Inside ${axisU}` : `Outside ${axisU}`;
      rows.push(
        this.kvRow(`${axisU} Center`, `${axisU} ${fmtCoord(res.pair.center)} ${u}`),
        this.kvRow(label, `${fmtCoord(res.pair.featureWidth)} ${u}`),
      );
      if (res.pair.tipTooLarge) {
        rows.push(element('div', '', centerWarnClass, 'Touch span is smaller than Tip \u00d8.'));
      } else if (res.warning == 'same-axis') {
        rows.push(element('div', '', centerWarnClass, `P3 & P4 are also on ${axisU} — touch the ${isX ? 'Y' : 'X'} walls for 2D center.`));
      } else {
        rows.push(element('div', '', centerSubNoteClass, `Optional: touch 2 ${isX ? 'Y' : 'X'} walls to also find ${isX ? 'Y' : 'X'} center.`));
      }
    } else if (res.kind == 'rect') {
      const label = res.mode == 'inside' ? 'Pocket' : 'Block';
      rows.push(
        this.kvRow('Center', `X ${fmtCoord(res.cx)}   Y ${fmtCoord(res.cy)}`),
        this.kvRow(label, `${fmtCoord(res.widthX)} \u00d7 ${fmtCoord(res.widthY)} ${u}`),
      );
      if (res.tipTooLarge) {
        rows.push(element('div', '', centerWarnClass, 'Touch span is smaller than Tip \u00d8.'));
      }
    } else {
      const diaLabel = res.mode == 'id' ? 'ID \u00d8' : 'OD \u00d8';
      rows.push(
        this.kvRow('Center', `X ${fmtCoord(res.cx)}   Y ${fmtCoord(res.cy)}`),
        this.kvRow(diaLabel, `${fmtCoord(res.featureDiameter)} ${u}  (${Math.round(res.arcSpanDeg)}\u00b0)`),
      );
      if (this.points.length >= 4) {
        const errEl = this.kvRow('Fit Error', `max ${fmtErr(res.maxError)} · rms ${fmtErr(res.rmsError)} ${u}`);
        if (res.maxError > 0.05) {
          errEl.classList.add(centerErrTextClass.name);
        } else if (res.maxError > 0.02) {
          errEl.classList.add(centerWarnTextClass.name);
        } else {
          errEl.classList.add(centerOkTextClass.name);
        }
        rows.push(errEl);
      } else {
        rows.push(element('div', '', centerSubNoteClass, 'Exact 3-pt circle — add a 4th touch to check fit error.'));
      }
      if (res.tipTooLarge) {
        rows.push(element('div', '', centerWarnClass, 'Fitted radius is smaller than Tip radius.'));
      } else if (res.narrowArc) {
        rows.push(element('div', '', centerWarnClass, `Narrow arc (${Math.round(res.arcSpanDeg)}\u00b0) — spread touches wider.`));
      }
    }
    if (this.hint) {
      rows.push(element('div', '', centerWarnClass, this.hint));
    }
    this.resultEl.replaceChildren(...rows);
  }

  private kvRow(key: string, val: string): HTMLElement {
    return panel('', centerKvRowClass, [
      element('span', '', centerKvKeyClass, key),
      element('span', '', centerKvValClass, val),
    ]);
  }

  private renderPointsList(res: CenterFitResult) {
    const items = this.points.map((pt, i) => {
      const isWorst = res.kind == 'circle' && this.points.length >= 4 && i == res.worstIndex && res.maxError > 0.02;
      let errText = '';
      if (res.kind == 'circle' && this.points.length >= 4) {
        errText = `${res.residuals[i] >= 0 ? '+' : ''}${fmtErr(res.residuals[i])}`;
      } else if (res.kind == 'edge' && this.points.length >= 2) {
        errText = `${res.residuals[i] >= 0 ? '+' : ''}${fmtErr(res.residuals[i])}`;
      }
      const del = button(`center-del-${i}`, '\u00d7', `Remove point P${i + 1}`, () => this.removePoint(i), '', centerDelBtnClass);
      const row = panel('', centerPointRowClass, [
        element('span', '', centerPointIdxClass, `P${i + 1}`),
        element('span', '', centerPointCoordClass, `X ${fmtCoord(pt.x)}`),
        element('span', '', centerPointCoordClass, `Y ${fmtCoord(pt.y)}`),
        element('span', '', centerPointErrClass, errText),
        del,
      ]);
      if (isWorst) {
        row.classList.add(centerPointWorstClass.name);
      }
      return row;
    });
    this.listEl.replaceChildren(...items);
  }

  /** Draws the schematic (when 0 pts) or live physical walls/circle/edge, tangent probe tips, and live tip. */
  draw(res: CenterFitResult = this.fit()) {
    const canvas = this.canvas;
    const holder = canvas.parentElement;
    if (!holder) return;
    const dpr = window.devicePixelRatio || 1;
    const w = holder.clientWidth, h = holder.clientHeight;
    if (w == 0 || h == 0) return;
    if (canvas.width != Math.round(w * dpr) || canvas.height != Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const bg = cssVar('--viewer-bg') || '#1e2227';
    const text = cssVar('--text') || '#e8e8e8';
    const muted = cssVar('--muted') || '#8d97a1';
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    if (this.points.length == 0) {
      this.drawSchematic(ctx, w, h, rem, text, muted);
      return;
    }

    const wPts = this.points;
    const liveW = currentWorkXY();
    const tipR = this.tipDiaMm / 2;
    const xs: number[] = [];
    const ys: number[] = [];
    const addCircleBounds = (cx: number, cy: number, r: number) => {
      xs.push(cx - r, cx + r);
      ys.push(cy - r, cy + r);
    };

    for (const p of wPts) {
      addCircleBounds(p.x, p.y, Math.max(tipR, 0.5));
    }
    addCircleBounds(liveW.x, liveW.y, Math.max(tipR, 0.5));

    let previewCircle: Extract<CenterFitResult, {kind: 'circle'}> | undefined;
    if (res.kind == 'need-points' && (this.mode == 'id' || this.mode == 'od') && this.points.length == 2) {
      const cand = fitCenter([...this.points, liveW], this.tipDiaMm, this.mode);
      if (cand.kind == 'circle' && cand.wallRadius < 5000) {
        previewCircle = cand;
        const br = Math.max(cand.wallRadius, cand.centerRadius + tipR);
        addCircleBounds(cand.cx, cand.cy, br);
      }
    }

    if (res.kind == 'circle') {
      const br = Math.max(res.wallRadius, res.centerRadius + tipR);
      addCircleBounds(res.cx, res.cy, br);
    } else if (res.kind == 'planes') {
      if (res.pair.axis == 'x') {
        xs.push(res.pair.wallLo, res.pair.wallHi);
      } else {
        ys.push(res.pair.wallLo, res.pair.wallHi);
      }
    } else if (res.kind == 'rect') {
      xs.push(res.xMin, res.xMax);
      ys.push(res.yMin, res.yMax);
    } else if (res.kind == 'edge') {
      const pad = Math.max(this.tipDiaMm * 2.5, 4);
      if (res.axis == 'x') {
        xs.push(res.position - pad, res.position + pad);
      } else {
        ys.push(res.position - pad, res.position + pad);
      }
    }

    let x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const span = Math.max(x1 - x0, y1 - y0, Math.max(this.tipDiaMm * 4, 4));
    if (x1 - x0 < span * 0.25) {
      const mid = (x0 + x1) / 2;
      x0 = mid - span * 0.35;
      x1 = mid + span * 0.35;
    }
    if (y1 - y0 < span * 0.25) {
      const mid = (y0 + y1) / 2;
      y0 = mid - span * 0.35;
      y1 = mid + span * 0.35;
    }
    if (Math.hypot(Math.max(x0, Math.min(0, x1)), Math.max(y0, Math.min(0, y1))) < span * 0.5) {
      x0 = Math.min(x0, 0); x1 = Math.max(x1, 0);
      y0 = Math.min(y0, 0); y1 = Math.max(y1, 0);
    }

    const margin = 4.8 * rem;
    const scale = Math.min((w - 2 * margin) / Math.max(x1 - x0, 1e-3), (h - 2 * margin) / Math.max(y1 - y0, 1e-3));
    const ox = w / 2 - (x0 + x1) / 2 * scale;
    const oy = h / 2 + (y0 + y1) / 2 * scale;
    const X = (x: number) => ox + x * scale;
    const Y = (y: number) => oy - y * scale;
    const tipPx = tipR > 0 ? Math.max(5, tipR * scale) : 6;

    // 1. Render physical part geometry (material fill + walls)
    if (res.kind == 'circle') {
      const cxPx = X(res.cx), cyPx = Y(res.cy);
      const wallPx = res.wallRadius * scale;
      if (res.mode == 'id') {
        this.fillMaterialWithHole(ctx, w, h, () => {
          ctx.arc(cxPx, cyPx, wallPx, 0, 2 * Math.PI);
        });
      } else {
        ctx.beginPath();
        ctx.arc(cxPx, cyPx, wallPx, 0, 2 * Math.PI);
        ctx.fillStyle = MATERIAL_FILL;
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(cxPx, cyPx, wallPx, 0, 2 * Math.PI);
      ctx.strokeStyle = WALL_STROKE;
      ctx.lineWidth = 2.5;
      ctx.stroke();

      if (tipR > 0) {
        ctx.setLineDash([5, 5]);
        ctx.beginPath();
        ctx.arc(cxPx, cyPx, res.centerRadius * scale, 0, 2 * Math.PI);
        ctx.strokeStyle = muted;
        ctx.lineWidth = 1.25;
        ctx.stroke();
        ctx.setLineDash([]);
      }
      this.drawCenterCross(ctx, cxPx, cyPx, rem, `${res.mode.toUpperCase()} \u00d8 ${fmtCoord(res.featureDiameter)}`);
    } else if (previewCircle) {
      ctx.setLineDash([6, 6]);
      ctx.beginPath();
      ctx.arc(X(previewCircle.cx), Y(previewCircle.cy), previewCircle.wallRadius * scale, 0, 2 * Math.PI);
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1.8;
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (res.kind == 'edge') {
      ctx.fillStyle = MATERIAL_FILL;
      if (res.axis == 'x') {
        const xEdge = X(res.position);
        if (res.materialSign > 0) {
          ctx.fillRect(xEdge, 0, Math.max(0, w - xEdge), h);
        } else {
          ctx.fillRect(0, 0, Math.max(0, xEdge), h);
        }
        ctx.strokeStyle = CENTER_COLOR;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(xEdge, 0); ctx.lineTo(xEdge, h);
        ctx.stroke();
        this.drawDimTag(ctx, xEdge, 2.2 * rem, `Edge X = ${fmtCoord(res.position)} ${unitSuffix()}`, rem, CENTER_COLOR, bg);
      } else {
        const yEdge = Y(res.position);
        if (res.materialSign > 0) {
          // +Y is UP on screen
          ctx.fillRect(0, 0, w, Math.max(0, yEdge));
        } else {
          ctx.fillRect(0, yEdge, w, Math.max(0, h - yEdge));
        }
        ctx.strokeStyle = CENTER_COLOR;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(0, yEdge); ctx.lineTo(w, yEdge);
        ctx.stroke();
        this.drawDimTag(ctx, w / 2, yEdge - 1.2 * rem, `Edge Y = ${fmtCoord(res.position)} ${unitSuffix()}`, rem, CENTER_COLOR, bg);
      }
    } else if (res.kind == 'planes') {
      const isX = res.pair.axis == 'x';
      const loW = res.pair.wallLo;
      const hiW = res.pair.wallHi;
      const cW = res.pair.center;
      if (isX) {
        const xLo = X(loW), xHi = X(hiW), xC = X(cW);
        ctx.fillStyle = MATERIAL_FILL;
        if (res.mode == 'inside') {
          ctx.fillRect(0, 0, Math.max(0, xLo), h);
          ctx.fillRect(xHi, 0, Math.max(0, w - xHi), h);
        } else {
          ctx.fillRect(xLo, 0, Math.max(0, xHi - xLo), h);
        }
        ctx.strokeStyle = WALL_STROKE;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(xLo, 0); ctx.lineTo(xLo, h);
        ctx.moveTo(xHi, 0); ctx.lineTo(xHi, h);
        ctx.stroke();

        ctx.setLineDash([7, 5]);
        ctx.strokeStyle = CENTER_COLOR;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(xC, 0); ctx.lineTo(xC, h);
        ctx.stroke();
        ctx.setLineDash([]);

        this.drawDimTag(ctx, xC, 2.2 * rem, `X = ${fmtCoord(cW)}  (${fmtCoord(res.pair.featureWidth)} ${unitSuffix()})`, rem, CENTER_COLOR, bg);
      } else {
        const yLo = Y(loW), yHi = Y(hiW), yC = Y(cW);
        const topPx = Math.min(yLo, yHi), botPx = Math.max(yLo, yHi);
        ctx.fillStyle = MATERIAL_FILL;
        if (res.mode == 'inside') {
          ctx.fillRect(0, 0, w, Math.max(0, topPx));
          ctx.fillRect(0, botPx, w, Math.max(0, h - botPx));
        } else {
          ctx.fillRect(0, topPx, w, Math.max(0, botPx - topPx));
        }
        ctx.strokeStyle = WALL_STROKE;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(0, topPx); ctx.lineTo(w, topPx);
        ctx.moveTo(0, botPx); ctx.lineTo(w, botPx);
        ctx.stroke();

        ctx.setLineDash([7, 5]);
        ctx.strokeStyle = CENTER_COLOR;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(0, yC); ctx.lineTo(w, yC);
        ctx.stroke();
        ctx.setLineDash([]);

        this.drawDimTag(ctx, w / 2, yC - 1.4 * rem, `Y = ${fmtCoord(cW)}  (${fmtCoord(res.pair.featureWidth)} ${unitSuffix()})`, rem, CENTER_COLOR, bg);
      }
    } else if (res.kind == 'rect') {
      const leftPx = X(res.xMin);
      const rightPx = X(res.xMax);
      const topPx = Y(res.yMax);
      const botPx = Y(res.yMin);
      const rw = Math.max(0, rightPx - leftPx);
      const rh = Math.max(0, botPx - topPx);
      if (res.mode == 'inside') {
        this.fillMaterialWithHole(ctx, w, h, () => {
          ctx.rect(leftPx, topPx, rw, rh);
        });
      } else {
        ctx.fillStyle = MATERIAL_FILL;
        ctx.fillRect(leftPx, topPx, rw, rh);
      }
      ctx.strokeStyle = WALL_STROKE;
      ctx.lineWidth = 2.5;
      ctx.strokeRect(leftPx, topPx, rw, rh);

      this.drawCenterCross(ctx, X(res.cx), Y(res.cy), rem, `${fmtCoord(res.widthX)} \u00d7 ${fmtCoord(res.widthY)}`);
    }

    // Guide line from last point to live tip while collecting touches
    if (res.kind == 'need-points' || (res.kind == 'planes' && this.points.length == 3)) {
      const last = wPts[wPts.length - 1];
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(X(last.x), Y(last.y));
      ctx.lineTo(X(liveW.x), Y(liveW.y));
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 2. Work origin X0 Y0 marker
    ctx.strokeStyle = muted;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(X(0) - 8, Y(0)); ctx.lineTo(X(0) + 8, Y(0));
    ctx.moveTo(X(0), Y(0) - 8); ctx.lineTo(X(0), Y(0) + 8);
    ctx.stroke();
    ctx.fillStyle = muted;
    ctx.font = `${1.45 * rem}px sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('X0 Y0', X(0) + 6, Y(0) + 4);

    // 3. Recorded touch points drawn as actual probe-tip circles
    wPts.forEach((p, i) => {
      const px = X(p.x), py = Y(p.y);
      const isWorst = res.kind == 'circle' && this.points.length >= 4 && i == res.worstIndex && res.maxError > 0.02;
      this.drawTipCircle(ctx, px, py, tipPx, isWorst ? ERR_COLOR : FIT_COLOR, isWorst ? 'rgba(217,74,74,0.32)' : TIP_FILL);
      ctx.fillStyle = isWorst ? WARN_COLOR : text;
      ctx.font = `bold ${1.55 * rem}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(`P${i + 1}`, px, py - tipPx - 4);
    });

    // 4. Live probe tip circle + green crosshair
    const mx = X(liveW.x), my = Y(liveW.y);
    this.drawTipCircle(ctx, mx, my, tipPx, MACHINE_COLOR, LIVE_TIP_FILL, true);
  }

  /** Draws an illustrative schematic when 0 points are recorded so every mode is immediately clear. */
  private drawSchematic(ctx: CanvasRenderingContext2D, w: number, h: number, rem: number, text: string, muted: string) {
    const cx = w / 2;
    const cy = h / 2 - 0.8 * rem;
    const r = Math.min(w, h) * 0.27;
    const tipR = Math.max(9, Math.min(18, r * 0.22));
    const mode = this.mode;

    if (mode == 'id' || mode == 'od') {
      if (mode == 'id') {
        this.fillMaterialWithHole(ctx, w, h, () => {
          ctx.arc(cx, cy, r, 0, 2 * Math.PI);
        });
      } else {
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, 2 * Math.PI);
        ctx.fillStyle = MATERIAL_FILL;
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, 2 * Math.PI);
      ctx.strokeStyle = WALL_STROKE;
      ctx.lineWidth = 2.5;
      ctx.stroke();

      const touchR = mode == 'id' ? r - tipR : r + tipR;
      const angles = [-30, 90, 210];
      angles.forEach((deg, i) => {
        const a = deg * Math.PI / 180;
        const px = cx + touchR * Math.cos(a);
        const py = cy - touchR * Math.sin(a);
        this.drawTipCircle(ctx, px, py, tipR, i == 0 ? MACHINE_COLOR : FIT_COLOR, i == 0 ? LIVE_TIP_FILL : TIP_FILL, i == 0);
        ctx.fillStyle = muted;
        ctx.font = `bold ${1.4 * rem}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(`P${i + 1}`, px, py - tipR - 3);
      });
      this.drawCenterCross(ctx, cx, cy, rem);
    } else if (mode == 'inside') {
      const half = r * 0.85;
      ctx.fillStyle = MATERIAL_FILL;
      ctx.fillRect(0, 0, Math.max(0, cx - half), h);
      ctx.fillRect(cx + half, 0, Math.max(0, w - (cx + half)), h);
      ctx.strokeStyle = WALL_STROKE;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(cx - half, 0); ctx.lineTo(cx - half, h);
      ctx.moveTo(cx + half, 0); ctx.lineTo(cx + half, h);
      ctx.stroke();

      ctx.setLineDash([7, 5]);
      ctx.strokeStyle = CENTER_COLOR;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx, 0); ctx.lineTo(cx, h);
      ctx.stroke();
      ctx.setLineDash([]);

      this.drawTipCircle(ctx, cx - half + tipR, cy, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
      this.drawTipCircle(ctx, cx + half - tipR, cy, tipR, FIT_COLOR, TIP_FILL);
      ctx.fillStyle = muted;
      ctx.font = `bold ${1.4 * rem}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText('P1', cx - half + tipR, cy - tipR - 3);
      ctx.fillText('P2', cx + half - tipR, cy - tipR - 3);
    } else if (mode == 'outside') {
      const half = r * 0.78;
      ctx.fillStyle = MATERIAL_FILL;
      ctx.fillRect(cx - half, 0, half * 2, h);
      ctx.strokeStyle = WALL_STROKE;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(cx - half, 0); ctx.lineTo(cx - half, h);
      ctx.moveTo(cx + half, 0); ctx.lineTo(cx + half, h);
      ctx.stroke();

      ctx.setLineDash([7, 5]);
      ctx.strokeStyle = CENTER_COLOR;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx, 0); ctx.lineTo(cx, h);
      ctx.stroke();
      ctx.setLineDash([]);

      this.drawTipCircle(ctx, cx - half - tipR, cy, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
      this.drawTipCircle(ctx, cx + half + tipR, cy, tipR, FIT_COLOR, TIP_FILL);
      ctx.fillStyle = muted;
      ctx.font = `bold ${1.4 * rem}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText('P1', cx - half - tipR, cy - tipR - 3);
      ctx.fillText('P2', cx + half + tipR, cy - tipR - 3);
    } else {
      // Single-edge schematics: material on the active side, crisp orange edge line, green probe kissing it
      ctx.fillStyle = MATERIAL_FILL;
      ctx.strokeStyle = CENTER_COLOR;
      ctx.lineWidth = 3;
      if (mode == 'edge-x+') {
        ctx.fillRect(cx, 0, Math.max(0, w - cx), h);
        ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, h); ctx.stroke();
        this.drawTipCircle(ctx, cx - tipR, cy, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
        this.drawApproachArrow(ctx, cx - tipR * 3.4, cy, cx - tipR * 1.4, cy);
      } else if (mode == 'edge-x-') {
        ctx.fillRect(0, 0, Math.max(0, cx), h);
        ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, h); ctx.stroke();
        this.drawTipCircle(ctx, cx + tipR, cy, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
        this.drawApproachArrow(ctx, cx + tipR * 3.4, cy, cx + tipR * 1.4, cy);
      } else if (mode == 'edge-y+') {
        ctx.fillRect(0, 0, w, Math.max(0, cy));
        ctx.beginPath(); ctx.moveTo(0, cy); ctx.lineTo(w, cy); ctx.stroke();
        this.drawTipCircle(ctx, cx, cy + tipR, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
        this.drawApproachArrow(ctx, cx, cy + tipR * 3.4, cx, cy + tipR * 1.4);
      } else {
        ctx.fillRect(0, cy, w, Math.max(0, h - cy));
        ctx.beginPath(); ctx.moveTo(0, cy); ctx.lineTo(w, cy); ctx.stroke();
        this.drawTipCircle(ctx, cx, cy - tipR, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
        this.drawApproachArrow(ctx, cx, cy - tipR * 3.4, cx, cy - tipR * 1.4);
      }
    }

    const u = unitSuffix();
    const tipStr = `Tip \u00d8 ${fmtCoord(this.tipDiaMm)} ${u}`;
    const caption = mode == 'id'
      ? `ID Bore · ${tipStr} · Touch 3+ points inside`
      : mode == 'od'
      ? `OD Boss · ${tipStr} · Touch 3+ points outside`
      : mode == 'inside'
      ? `Inside Walls · ${tipStr} · Touch 2 inner walls (4 for XY)`
      : mode == 'outside'
      ? `Outside Walls · ${tipStr} · Touch 2 outer walls (4 for XY)`
      : mode == 'edge-x+'
      ? `Edge X+ · ${tipStr} · Touch moving +X (Edge = X + R)`
      : mode == 'edge-x-'
      ? `Edge X\u2212 · ${tipStr} · Touch moving \u2212X (Edge = X \u2212 R)`
      : mode == 'edge-y+'
      ? `Edge Y+ · ${tipStr} · Touch moving +Y (Edge = Y + R)`
      : `Edge Y\u2212 · ${tipStr} · Touch moving \u2212Y (Edge = Y \u2212 R)`;
    ctx.fillStyle = text;
    ctx.font = `600 ${1.55 * rem}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(caption, w / 2, h - 1.0 * rem);
  }

  private drawApproachArrow(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number) {
    const dx = x1 - x0, dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 1) return;
    const ux = dx / len, uy = dy / len;
    ctx.strokeStyle = MACHINE_COLOR;
    ctx.fillStyle = MACHINE_COLOR;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x1 - ux * 9 - uy * 5, y1 - uy * 9 + ux * 5);
    ctx.lineTo(x1 - ux * 9 + uy * 5, y1 - uy * 9 - ux * 5);
    ctx.closePath();
    ctx.fill();
  }

  private fillMaterialWithHole(ctx: CanvasRenderingContext2D, w: number, h: number, drawHole: () => void) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    drawHole();
    ctx.fillStyle = MATERIAL_FILL;
    ctx.fill('evenodd');
    ctx.restore();
  }

  private drawTipCircle(
    ctx: CanvasRenderingContext2D,
    px: number,
    py: number,
    radiusPx: number,
    stroke: string,
    fill: string,
    crosshair = false,
  ) {
    ctx.beginPath();
    ctx.arc(px, py, radiusPx, 0, 2 * Math.PI);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2;
    ctx.stroke();

    if (crosshair) {
      const arm = Math.max(8, radiusPx + 4);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px - arm, py); ctx.lineTo(px + arm, py);
      ctx.moveTo(px, py - arm); ctx.lineTo(px, py + arm);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(px, py, 2.5, 0, 2 * Math.PI);
      ctx.fillStyle = stroke;
      ctx.fill();
    }
  }

  private drawCenterCross(ctx: CanvasRenderingContext2D, cx: number, cy: number, rem: number, label?: string) {
    ctx.strokeStyle = CENTER_COLOR;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(cx - 12, cy); ctx.lineTo(cx + 12, cy);
    ctx.moveTo(cx, cy - 12); ctx.lineTo(cx, cy + 12);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, 3.5, 0, 2 * Math.PI);
    ctx.fillStyle = CENTER_COLOR;
    ctx.fill();
    if (label) {
      ctx.fillStyle = CENTER_COLOR;
      ctx.font = `bold ${1.55 * rem}px sans-serif`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(label, cx + 8, cy - 6);
    }
  }

  private drawDimTag(ctx: CanvasRenderingContext2D, x: number, y: number, text: string, rem: number, color: string, bg: string) {
    ctx.font = `bold ${1.55 * rem}px sans-serif`;
    const tw = ctx.measureText(text).width;
    const padX = 8, padY = 4;
    const rx = Math.max(padX, Math.min(ctx.canvas.clientWidth - tw - padX, x - tw / 2));
    ctx.fillStyle = bg;
    ctx.fillRect(rx - padX, y - 1.55 * rem - padY, tw + padX * 2, 1.55 * rem + padY * 2);
    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(text, rx, y);
  }
}

const centerSetupClass = cssClass("centerSetup", css`
  display: grid;
  grid-template-rows: auto auto auto auto minmax(0, 1fr) auto;
  gap: 7px;
  min-height: 0;
  height: 100%;
`)

const centerModeGridClass = cssClass("centerModeGrid", css`
  display: flex;
  flex-direction: column;
  gap: 5px;
`)

const centerModeRowClass = cssClass("centerModeRow", css`
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 5px;
`)

const centerModeBtnClass = cssClass("centerModeBtn", css`
  height: 38px;
  font-size: 1.7rem;
  font-weight: 600;
  padding: 0 4px;
  white-space: nowrap;
  border-radius: 4px;
`)

const centerEdgeBtnClass = cssClass("centerEdgeBtn", css`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
`)

const centerTipRowClass = cssClass("centerTipRow", css`
  display: grid;
  grid-template-columns: 1fr 1.1fr;
  align-items: center;
  gap: 8px;
`)

const centerTipLabelClass = cssClass("centerTipLabel", css`
  font-size: 1.7rem;
  color: var(--muted);
  text-align: left;
  white-space: nowrap;
`)

const centerTipHostClass = cssClass("centerTipHost", css`
  min-width: 0;
`)

const centerTipBtnClass = cssClass("centerTipBtn", css`
  height: 38px;
  font-size: 1.85rem;
  font-variant-numeric: tabular-nums;
  padding: 0 8px;
  border-radius: 4px;
`)

const centerCaptureRowClass = cssClass("centerCaptureRow", css`
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 7px;
`)

const centerRecordBtnClass = cssClass("centerRecordBtn", css`
  height: 46px;
  font-size: 2.0rem;
  font-weight: 600;
  background-color: #2f74d0;
  color: #ffffff;
  border-radius: 4px;
`)

const centerClearBtnClass = cssClass("centerClearBtn", css`
  height: 46px;
  width: auto;
  padding: 0 14px;
  font-size: 1.8rem;
  border-radius: 4px;
`)

const centerResultClass = cssClass("centerResult", css`
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 6px;
  text-align: left;
`)

const centerKvRowClass = cssClass("centerKvRow", css`
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 1.85rem;
  line-height: 1.25;
`)

const centerKvKeyClass = cssClass("centerKvKey", css`
  font-size: 1.55rem;
  color: var(--muted);
  white-space: nowrap;
`)

const centerKvValClass = cssClass("centerKvVal", css`
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
`)

const centerHintClass = cssClass("centerHint", css`
  font-size: 1.6rem;
  color: var(--muted);
  line-height: 1.3;
`)

const centerSubNoteClass = cssClass("centerSubNote", css`
  font-size: 1.45rem;
  color: var(--muted);
  line-height: 1.25;
`)

const centerWarnClass = cssClass("centerWarn", css`
  font-size: 1.55rem;
  color: var(--msg-warning);
  line-height: 1.25;
`)

const centerOkTextClass = cssClass("centerOkText", css`
  color: var(--msg-info);
`)

const centerWarnTextClass = cssClass("centerWarnText", css`
  color: var(--msg-warning);
`)

const centerErrTextClass = cssClass("centerErrText", css`
  color: var(--msg-error);
`)

const centerListClass = cssClass("centerList", css`
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  min-height: 0;
`)

const centerPointRowClass = cssClass("centerPointRow", css`
  display: grid;
  grid-template-columns: 32px 1fr 1fr auto 34px;
  align-items: center;
  gap: 6px;
  padding: 3px 6px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 4px;
  font-size: 1.65rem;
  font-variant-numeric: tabular-nums;
`)

const centerPointWorstClass = cssClass("centerPointWorst", css`
  border-color: var(--msg-warning);
`)

const centerPointIdxClass = cssClass("centerPointIdx", css`
  font-weight: 700;
  color: var(--muted);
  text-align: left;
`)

const centerPointCoordClass = cssClass("centerPointCoord", css`
  text-align: right;
  white-space: nowrap;
`)

const centerPointErrClass = cssClass("centerPointErr", css`
  font-size: 1.4rem;
  color: var(--muted);
  text-align: right;
  min-width: 50px;
  white-space: nowrap;
`)

const centerDelBtnClass = cssClass("centerDelBtn", css`
  height: 30px;
  width: 34px;
  font-size: 2.0rem;
  line-height: 1;
  background: transparent;
  color: var(--muted);
  border-radius: 4px;
`)

const centerActionsRowClass = cssClass("centerActionsRow", css`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 7px;
  padding-top: 4px;
  border-top: 1px solid var(--row-sep);
`)

const centerZeroBtnClass = cssClass("centerZeroBtn", css`
  height: 46px;
  font-size: 1.9rem;
  font-weight: 600;
  background-color: var(--btn-on-bg);
  color: var(--text);
  border-radius: 4px;
`)

const centerGoBtnClass = cssClass("centerGoBtn", css`
  height: 46px;
  font-size: 1.9rem;
  font-weight: 600;
  background-color: #c86a14;
  color: #ffffff;
  border-radius: 4px;
`)
