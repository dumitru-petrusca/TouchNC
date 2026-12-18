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
import {CenterFitResult, CenterPoint, FeatureSide, fitCenter} from './centerMath';
import {decimals, numberButton} from './common';

/**
 * Interactive 2-point / 3+ point Circle Centering panel for the Manual tab ([U81], [R173]):
 *  - Touch 2 opposite edges -> exact midpoint & span.
 *  - Touch 3 points on a bore or boss -> exact circumcircle center & diameter.
 *  - Touch 4+ points -> geometric least-squares circle fit with RMS / max residual readout
 *    and worst-point highlighting so a bad touch can be spotted and deleted.
 *  - Recorded touches are stored in machine mm coordinates so zeroing the WCS immediately
 *    moves the fitted center to (0, 0) in work coordinates without losing the geometry.
 */

export interface CenterStore {
  centerTipDia?: number;
  centerSide?: FeatureSide;
}

const FIT_COLOR = '#2f74d0';
const CENTER_COLOR = '#e8590c';
const MACHINE_COLOR = '#2e9a3a';
const WARN_COLOR = '#ffb547';
const ERR_COLOR = '#d94a4a';
const DUPLICATE_TOL_MM = 0.005;

function currentMachineXY(): CenterPoint {
  const mpos = currentState.mpos;
  if (mpos && mpos.length >= 2) {
    return {x: mpos[0], y: mpos[1]};
  }
  const wpos = currentState.wpos ?? [0, 0, 0];
  return {x: wpos[0] ?? 0, y: wpos[1] ?? 0};
}

function currentWcoXY(): CenterPoint {
  const wco = currentState.wco;
  if (wco && wco.length >= 2) {
    return {x: wco[0], y: wco[1]};
  }
  const mpos = currentState.mpos ?? [0, 0, 0];
  const wpos = currentState.wpos ?? [0, 0, 0];
  return {x: (mpos[0] ?? 0) - (wpos[0] ?? 0), y: (mpos[1] ?? 0) - (wpos[1] ?? 0)};
}

function toWorkXY(m: CenterPoint): CenterPoint {
  const wco = currentWcoXY();
  return {x: m.x - wco.x, y: m.y - wco.y};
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
  /** The 2D live centering preview canvas. */
  readonly canvas = document.createElement('canvas');
  /** The right-hand controls & recorded-points panel. */
  readonly setup = panel('center-setup', centerSetupClass);

  private points: CenterPoint[] = [];
  private visible = false;
  private hint = '';

  private readonly recordBtn: HTMLButtonElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly idBtn: HTMLButtonElement;
  private readonly odBtn: HTMLButtonElement;
  private readonly tipHost = panel('', centerTipHostClass);
  private readonly resultEl = panel('center-result', centerResultClass);
  private readonly listEl = panel('center-points', centerListClass);
  private readonly zeroBtn: HTMLButtonElement;
  private readonly goBtn: HTMLButtonElement;

  constructor(private readonly stored: CenterStore, private readonly save: () => void) {
    this.recordBtn = button('center-record', 'Record Point', 'Record current XY position', () => this.recordPoint(), '', centerRecordBtnClass);
    this.clearBtn = button('center-clear', 'Clear', 'Clear all recorded points', () => this.clearPoints(), '', centerClearBtnClass);
    this.idBtn = button('center-id', 'ID Bore', 'Inside diameter (adds tip diameter)', () => this.setSide('id'), '', centerSideBtnClass);
    this.odBtn = button('center-od', 'OD Boss', 'Outside diameter (subtracts tip diameter)', () => this.setSide('od'), '', centerSideBtnClass);
    this.zeroBtn = button('center-zero', iconText(Icon.delete, 'Set X0 Y0'), 'Set fitted center as work X0 Y0', () => this.setCenterZero(), '', centerZeroBtnClass);
    this.goBtn = button('center-go', iconText(Icon.gotoZero, 'Go Center'), 'Move XY to the fitted center at current Z', () => this.goToCenter(), '', centerGoBtnClass);

    const captureRow = panel('', centerCaptureRowClass, [this.recordBtn, this.clearBtn]);
    const featureRow = panel('', centerFeatureRowClass, [
      this.idBtn,
      this.odBtn,
      panel('', centerTipWrapClass, [element('span', '', centerTipLabelClass, 'Tip \u00d8'), this.tipHost]),
    ]);
    const actionsRow = panel('center-actions', centerActionsRowClass, [this.zeroBtn, this.goBtn]);

    this.setup.replaceChildren(captureRow, featureRow, this.resultEl, this.listEl, actionsRow);
    this.renderAll();
  }

  private get side(): FeatureSide {
    return this.stored.centerSide == 'od' ? 'od' : 'id';
  }

  private get tipDiaMm(): number {
    return typeof this.stored.centerTipDia == 'number' && this.stored.centerTipDia >= 0 ? this.stored.centerTipDia : 0;
  }

  private setSide(side: FeatureSide) {
    this.stored.centerSide = side;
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
    return fitCenter(this.points, this.tipDiaMm, this.side);
  }

  private recordPoint() {
    const pos = currentMachineXY();
    if (this.points.some(p => Math.hypot(p.x - pos.x, p.y - pos.y) < DUPLICATE_TOL_MM)) {
      this.hint = 'Same point as an existing touch — move to a new edge first.';
      this.renderAll();
      return;
    }
    this.hint = '';
    this.points.push(pos);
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

  private setCenterZero() {
    const res = this.fit();
    if ((res.kind != 'circle' && res.kind != 'midpoint') || currentState.name != 'Idle') {
      return;
    }
    // Current position relative to the fitted center becomes the new work coordinate:
    // G10 L20 P0 sets the current point's work coordinates to (curM - centerM), making centerM = (0, 0).
    const cur = currentMachineXY();
    const newWx = cur.x - res.cx;
    const newWy = cur.y - res.cy;
    sendCommandAndGetStatus(`G10 L20 P0 X${fmtGcode(newWx)} Y${fmtGcode(newWy)}`);
  }

  private goToCenter() {
    const res = this.fit();
    if ((res.kind != 'circle' && res.kind != 'midpoint') || currentState.name != 'Idle') {
      return;
    }
    const w = toWorkXY({x: res.cx, y: res.cy});
    const label = `X${fmtCoord(w.x)} Y${fmtCoord(w.y)} ${unitSuffix()}`;
    new ConfirmDialog(
      `Move XY to center (${label}) at current Z? Make sure the tool is clear.`,
      () => {
        sendCommandAndGetStatus(`G90 G0 X${fmtGcode(w.x)} Y${fmtGcode(w.y)}`);
      },
    );
  }

  private renderAll() {
    const res = this.fit();
    const idle = currentState.name == 'Idle';
    const hasCenter = res.kind == 'circle' || res.kind == 'midpoint';

    setToggled(this.idBtn, this.side == 'id');
    setToggled(this.odBtn, this.side == 'od');

    const tipText = fmtCoord(this.tipDiaMm);
    const tipBtn = numberButton('center-tip', tipText, NumpadType.FLOAT, () => tipText, v => {
      this.stored.centerTipDia = Math.max(0, currentToMm(v));
      this.save();
      this.renderAll();
    });
    tipBtn.classList.add(centerTipBtnClass.name);
    this.tipHost.replaceChildren(tipBtn);

    this.clearBtn.disabled = this.points.length == 0;
    this.zeroBtn.disabled = !hasCenter || !idle;
    this.goBtn.disabled = !hasCenter || !idle;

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
      const msg = res.count == 0
        ? 'Touch an edge and tap Record Point (2 pts = midpoint, 3+ pts = circle).'
        : '1 point recorded — touch 1 more edge for midpoint, or 2+ more for a circle.';
      rows.push(element('div', '', centerHintClass, msg));
    } else if (res.kind == 'collinear') {
      rows.push(element('div', '', centerWarnClass, 'Points are nearly collinear — spread touches around the circle.'));
    } else if (res.kind == 'midpoint') {
      const w = toWorkXY({x: res.cx, y: res.cy});
      rows.push(
        this.kvRow('Midpoint', `X ${fmtCoord(w.x)}   Y ${fmtCoord(w.y)}`),
        this.kvRow(this.tipDiaMm > 0 ? (this.side == 'id' ? 'ID Span' : 'OD Span') : 'Span', `${fmtCoord(res.featureSpan)} ${u}`),
        element('div', '', centerSubNoteClass, 'Record a 3rd point for full circle center & diameter.'),
      );
    } else {
      const w = toWorkXY({x: res.cx, y: res.cy});
      const diaLabel = this.tipDiaMm > 0 ? (this.side == 'id' ? 'ID \u00d8' : 'OD \u00d8') : 'Circle \u00d8';
      rows.push(
        this.kvRow('Center', `X ${fmtCoord(w.x)}   Y ${fmtCoord(w.y)}`),
        this.kvRow(diaLabel, `${fmtCoord(res.featureDiameter)} ${u}  (${Math.round(res.arcSpanDeg)}\u00b0 arc)`),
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
        rows.push(element('div', '', centerSubNoteClass, 'Exact 3-pt circle — add a 4th point to check fit error.'));
      }
      if (res.narrowArc) {
        rows.push(element('div', '', centerWarnClass, `Narrow arc (${Math.round(res.arcSpanDeg)}\u00b0) — spread touches wider for accuracy.`));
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
      const w = toWorkXY(pt);
      const isWorst = res.kind == 'circle' && this.points.length >= 4 && i == res.worstIndex && res.maxError > 0.02;
      const errText = res.kind == 'circle' && this.points.length >= 4
        ? `${res.residuals[i] >= 0 ? '+' : ''}${fmtErr(res.residuals[i])}`
        : '';
      const del = button(`center-del-${i}`, '\u00d7', `Remove point P${i + 1}`, () => this.removePoint(i), '', centerDelBtnClass);
      const row = panel('', centerPointRowClass, [
        element('span', '', centerPointIdxClass, `P${i + 1}`),
        element('span', '', centerPointCoordClass, `X ${fmtCoord(w.x)}`),
        element('span', '', centerPointCoordClass, `Y ${fmtCoord(w.y)}`),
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

  /** Draws recorded points, fitted circle/midpoint, work origin, and live machine crosshair. */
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

    const wPts = this.points.map(toWorkXY);
    const liveW = toWorkXY(currentMachineXY());
    const xs: number[] = wPts.map(p => p.x);
    const ys: number[] = wPts.map(p => p.y);

    if (res.kind == 'circle') {
      const wc = toWorkXY({x: res.cx, y: res.cy});
      xs.push(wc.x - res.radius, wc.x + res.radius);
      ys.push(wc.y - res.radius, wc.y + res.radius);
    } else if (res.kind == 'midpoint') {
      const wc = toWorkXY({x: res.cx, y: res.cy});
      xs.push(wc.x);
      ys.push(wc.y);
    }
    xs.push(liveW.x);
    ys.push(liveW.y);

    if (xs.length <= 1) {
      xs.push(liveW.x - 10, liveW.x + 10);
      ys.push(liveW.y - 10, liveW.y + 10);
    }

    let x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const span = Math.max(x1 - x0, y1 - y0, 1);
    if (Math.hypot(Math.max(x0, Math.min(0, x1)), Math.max(y0, Math.min(0, y1))) < span * 0.6) {
      x0 = Math.min(x0, 0); x1 = Math.max(x1, 0);
      y0 = Math.min(y0, 0); y1 = Math.max(y1, 0);
    }
    const margin = 5.5 * rem;
    const scale = Math.min((w - 2 * margin) / Math.max(x1 - x0, 1e-3), (h - 2 * margin) / Math.max(y1 - y0, 1e-3));
    const ox = w / 2 - (x0 + x1) / 2 * scale;
    const oy = h / 2 + (y0 + y1) / 2 * scale;
    const X = (x: number) => ox + x * scale;
    const Y = (y: number) => oy - y * scale;

    // Work origin X0 Y0 marker
    ctx.strokeStyle = muted;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(X(0) - 9, Y(0)); ctx.lineTo(X(0) + 9, Y(0));
    ctx.moveTo(X(0), Y(0) - 9); ctx.lineTo(X(0), Y(0) + 9);
    ctx.stroke();
    ctx.fillStyle = muted;
    ctx.font = `${1.6 * rem}px sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('X0 Y0', X(0) + 7, Y(0) + 5);

    // Fitted geometry
    if (res.kind == 'midpoint') {
      const wc = toWorkXY({x: res.cx, y: res.cy});
      ctx.setLineDash([6, 6]);
      ctx.strokeStyle = FIT_COLOR;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(X(wPts[0].x), Y(wPts[0].y));
      ctx.lineTo(X(wPts[1].x), Y(wPts[1].y));
      ctx.stroke();
      ctx.setLineDash([]);
      this.drawCenterCross(ctx, X(wc.x), Y(wc.y), rem);
    } else if (res.kind == 'circle') {
      const wc = toWorkXY({x: res.cx, y: res.cy});
      ctx.strokeStyle = FIT_COLOR;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(X(wc.x), Y(wc.y), res.radius * scale, 0, 2 * Math.PI);
      ctx.stroke();
      this.drawCenterCross(ctx, X(wc.x), Y(wc.y), rem);
    }

    // Recorded touch points
    wPts.forEach((p, i) => {
      const px = X(p.x), py = Y(p.y);
      const isWorst = res.kind == 'circle' && this.points.length >= 4 && i == res.worstIndex && res.maxError > 0.02;
      ctx.beginPath();
      ctx.arc(px, py, 7, 0, 2 * Math.PI);
      ctx.fillStyle = isWorst ? ERR_COLOR : FIT_COLOR;
      ctx.fill();
      ctx.strokeStyle = text;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = isWorst ? WARN_COLOR : text;
      ctx.font = `bold ${1.7 * rem}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(`P${i + 1}`, px, py - 10);
    });

    // Live machine crosshair
    const mx = X(liveW.x), my = Y(liveW.y);
    ctx.strokeStyle = MACHINE_COLOR;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(mx - 13, my); ctx.lineTo(mx + 13, my);
    ctx.moveTo(mx, my - 13); ctx.lineTo(mx, my + 13);
    ctx.stroke();
  }

  private drawCenterCross(ctx: CanvasRenderingContext2D, cx: number, cy: number, rem: number) {
    ctx.strokeStyle = CENTER_COLOR;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(cx - 12, cy); ctx.lineTo(cx + 12, cy);
    ctx.moveTo(cx, cy - 12); ctx.lineTo(cx, cy + 12);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, 4, 0, 2 * Math.PI);
    ctx.fillStyle = CENTER_COLOR;
    ctx.fill();
    ctx.fillStyle = CENTER_COLOR;
    ctx.font = `bold ${1.6 * rem}px sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText('Center', cx + 8, cy - 6);
  }
}

const centerSetupClass = cssClass("centerSetup", css`
  display: grid;
  grid-template-rows: auto auto auto minmax(0, 1fr) auto;
  gap: 8px;
  min-height: 0;
  height: 100%;
`)

const centerCaptureRowClass = cssClass("centerCaptureRow", css`
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 7px;
`)

const centerRecordBtnClass = cssClass("centerRecordBtn", css`
  height: 48px;
  font-size: 2.05rem;
  font-weight: 600;
  background-color: #2f74d0;
  color: #ffffff;
  border-radius: 4px;
`)

const centerClearBtnClass = cssClass("centerClearBtn", css`
  height: 48px;
  width: auto;
  padding: 0 14px;
  font-size: 1.85rem;
  border-radius: 4px;
`)

const centerFeatureRowClass = cssClass("centerFeatureRow", css`
  display: grid;
  grid-template-columns: 1fr 1fr 1.35fr;
  gap: 6px;
  align-items: center;
`)

const centerSideBtnClass = cssClass("centerSideBtn", css`
  height: 38px;
  font-size: 1.75rem;
  padding: 0 6px;
  white-space: nowrap;
  border-radius: 4px;
`)

const centerTipWrapClass = cssClass("centerTipWrap", css`
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
`)

const centerTipLabelClass = cssClass("centerTipLabel", css`
  font-size: 1.55rem;
  color: var(--muted);
  white-space: nowrap;
`)

const centerTipHostClass = cssClass("centerTipHost", css`
  flex: 1 1 auto;
  min-width: 0;
`)

const centerTipBtnClass = cssClass("centerTipBtn", css`
  height: 38px;
  font-size: 1.85rem;
  font-variant-numeric: tabular-nums;
  padding: 0 8px;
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
  font-size: 1.65rem;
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
