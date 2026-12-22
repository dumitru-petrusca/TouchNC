import {element, panel} from '../ui';
import {button, iconText} from '../button';
import {Icon} from '../icons';
import {css, cssClass, setToggled} from '../commonStyles';
import {ConfirmDialog} from '../../dialog/confirmdlg';
import {sendCommandAndGetStatus} from '../../http/http';
import {currentState} from '../../machine/machine';
import {isMmMode, mmToCurrent, mmToDisplay} from '../../machine/modal';
import {evaluateSetup, Vec3} from '../../cam/camSetup';
import {ActiveCamSetup, activeCamSetup, onActiveCamSetupChange} from '../../cam/activeCamSetup';
import {buildProbePlan, describeProbeStep, ProbePlan} from '../../cam/originProbe';
import {originG10, ProbeResult, solveProbedOrigin} from './setupOriginMath';
import {decimals} from './common';

/**
 * Measure tab "Setup origin" mode ([U85], [R186], [R187]): walks the operator through probing the
 * features that define the active CAM setup's work origin, solves the origin in machine
 * coordinates and writes that setup's G5x offset after an explicit confirmation.
 */

const DUPLICATE_TOL_MM = 0.005;
const FACE_FILL = 'rgba(217, 70, 239, 0.22)';
const FACE_STROKE = '#d946ef';
const OTHER_STROKE = 'rgba(141, 151, 161, 0.55)';
const POINT_COLOR = '#e8a838';
const TOUCH_COLOR = '#2f74d0';
const LIVE_COLOR = '#2e9a3a';
const ORIGIN_COLOR = '#e8590c';

const fmt = (mm: number) => mmToDisplay(mm);
const fmtGcode = (mm: number) => Number(mmToCurrent(mm).toFixed(decimals() + 1)).toString();
const unit = () => isMmMode() ? 'mm' : 'in';
const machinePos = (): Vec3 => {
  const m = currentState.mpos ?? [0, 0, 0];
  return [m[0] ?? 0, m[1] ?? 0, m[2] ?? 0];
};

export class SetupOriginPanel {
  readonly el = panel('setup-origin', soRootClass);
  private plan?: ProbePlan;
  private planFor?: object;
  private touches: Vec3[][] = [];
  private active = 0;
  private hint = '';
  private visible = false;
  private readonly headerEl = panel('setup-origin-header', soHeaderClass);
  private readonly stepsEl = panel('setup-origin-steps', soStepsClass);
  private readonly resultEl = panel('setup-origin-result', soResultClass);
  private readonly recordBtn: HTMLButtonElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly writeBtn: HTMLButtonElement;

  constructor(private readonly tipDiaMm: () => number, private readonly onChange: () => void = () => undefined) {
    this.recordBtn = button('setup-origin-record', 'Record', 'Record the machine position in the active step', () => this.record(), '', soRecordBtnClass);
    this.clearBtn = button('setup-origin-clear', 'Clear', 'Clear the touches of the active step', () => this.clearStep(), '', soClearBtnClass);
    this.writeBtn = button('setup-origin-write', iconText(Icon.delete, 'Set G54'), 'Write the measured origin to the setup\'s work offset', () => this.write(), '', soWriteBtnClass);
    this.el.replaceChildren(
        this.headerEl,
        this.stepsEl,
        panel('', soCaptureRowClass, [this.recordBtn, this.clearBtn]),
        this.resultEl,
        panel('', soActionsRowClass, [this.writeBtn]),
    );
    onActiveCamSetupChange(() => {
      if (this.visible) this.render();
    });
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    this.el.style.display = visible ? '' : 'none';
    if (visible) this.render();
  }

  /** The probing plan of the active CAM setup (rebuilt when the setup or model changes). */
  private currentPlan(): ProbePlan | undefined {
    const a = activeCamSetup();
    if (!a) {
      this.plan = undefined;
      this.planFor = undefined;
      return undefined;
    }
    if (this.planFor !== a || !this.plan) {
      const plan = buildProbePlan(a.setup, a.model, a.stock);
      if (!this.plan || plan.key != this.plan.key) {
        // the steps changed: earlier touches no longer apply ([R186])
        this.touches = plan.steps.map(() => []);
        this.active = 0;
        this.hint = '';
      }
      this.plan = plan;
      this.planFor = a;
    }
    return this.plan;
  }

  result(): ProbeResult | undefined {
    const plan = this.currentPlan();
    return plan ? solveProbedOrigin(plan, this.touches, this.tipDiaMm()) : undefined;
  }

  selectStep(i: number) {
    const plan = this.currentPlan();
    if (!plan || i < 0 || i >= plan.steps.length) return;
    this.active = i;
    this.hint = '';
    this.render();
  }

  record() {
    const plan = this.currentPlan();
    if (!plan || plan.error || plan.steps.length == 0) return;
    const p = machinePos();
    const list = this.touches[this.active];
    if (list.some(q => Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) < DUPLICATE_TOL_MM)) {
      this.hint = 'Same point as an existing touch \u2014 move to a new point first.';
      this.render();
      return;
    }
    this.hint = '';
    list.push(p);
    if (list.length >= plan.steps[this.active].touches) {
      const next = plan.steps.findIndex((s, i) => i != this.active && this.touches[i].length < s.touches);
      if (next >= 0) this.active = next;
    }
    this.render();
  }

  clearStep() {
    if (!this.plan) return;
    this.touches[this.active] = [];
    this.hint = '';
    this.render();
  }

  private write() {
    const plan = this.currentPlan();
    const res = this.result();
    if (!plan || !res?.ok || !res.origin || currentState.name != 'Idle') return;
    const o = res.origin;
    const text = `Set ${plan.wcs} origin for ${plan.setupName} to machine X${fmt(o[0])} Y${fmt(o[1])} Z${fmt(o[2])}? This overwrites the ${plan.wcs} work offset.`;
    new ConfirmDialog(text, () => {
      // the state may have changed while the dialog was open ([R187])
      if (currentState.name != 'Idle') return;
      sendCommandAndGetStatus(originG10(plan.wcs, o, machinePos(), fmtGcode));
    }, {title: `Set ${plan.wcs}`, danger: true});
  }

  render() {
    if (!this.visible) return;
    const plan = this.currentPlan();
    const a = activeCamSetup();
    const idle = currentState.name == 'Idle';
    if (!plan || !a) {
      this.headerEl.replaceChildren(element('div', '', soHintClass, 'Open the model in the CAM tab to probe a setup origin.'));
      this.stepsEl.replaceChildren();
      this.resultEl.replaceChildren();
      this.recordBtn.disabled = this.clearBtn.disabled = this.writeBtn.disabled = true;
      this.writeBtn.replaceChildren(...iconText(Icon.delete, 'Set G5x'));
      this.onChange();
      return;
    }
    this.headerEl.replaceChildren(
        element('div', '', soTitleClass, `${plan.setupName} (${plan.wcs}) \u00b7 ${a.model.fileName}`),
        element('div', 'setup-origin-desc', soHintClass, `Zero: ${zeroText(a)}`),
    );
    this.writeBtn.replaceChildren(...iconText(Icon.delete, `Set ${plan.wcs}`));
    if (plan.error) {
      this.stepsEl.replaceChildren(element('div', '', soWarnClass, plan.error));
      this.resultEl.replaceChildren();
      this.recordBtn.disabled = this.clearBtn.disabled = this.writeBtn.disabled = true;
      this.onChange();
      return;
    }
    const res = solveProbedOrigin(plan, this.touches, this.tipDiaMm());
    this.stepsEl.replaceChildren(...plan.steps.map((s, i) => {
      const n = this.touches[i].length;
      const fit = res.fits[i];
      const done = fit?.ok;
      const b = button(`setup-origin-step-${i}`, '', 'Probe this step', () => this.selectStep(i), '', soStepBtnClass);
      b.replaceChildren(
          element('span', '', soStepTextClass, `${i + 1}. ${describeProbeStep(s)}`),
          element('span', '', done ? soOkTextClass : soMutedClass, `${n}/${s.touches}${done ? ' \u2713' : ''}`),
      );
      setToggled(b, i == this.active);
      return b;
    }));

    const rows: HTMLElement[] = [];
    const u = unit();
    plan.steps.forEach((s, i) => {
      const f = res.fits[i];
      if (!f?.ok) return;
      if (s.kind == 'plane' && f.angleDevDeg != undefined) {
        rows.push(kv(s.label, `slope ${f.slopeDeg!.toFixed(2)}\u00b0 (CAD ${f.cadSlopeDeg!.toFixed(2)}\u00b0, \u0394 ${signed(f.slopeDeg! - f.cadSlopeDeg!, 2)}\u00b0)`));
      } else if (s.kind == 'plane' && f.spread != undefined) {
        rows.push(kv(s.label, `spread ${mmToCurrent(f.spread).toFixed(isMmMode() ? 3 : 4)} ${u}`));
      } else if (s.kind == 'circle') {
        rows.push(kv(s.label, `\u00d8${fmt(f.diameter!)} (CAD ${fmt(f.cadDiameter!)}, \u0394 ${signed(mmToCurrent(f.diameter! - f.cadDiameter!), isMmMode() ? 3 : 4)})${f.fitMaxErr != undefined ? ` \u00b7 fit ${mmToCurrent(f.fitMaxErr).toFixed(isMmMode() ? 3 : 4)}` : ''}`));
      }
    });
    if (res.ok && res.origin) {
      const o = res.origin;
      rows.unshift(kv('Origin (machine)', `X${fmt(o[0])} Y${fmt(o[1])} Z${fmt(o[2])} ${u}`));
    } else {
      const step = plan.steps[this.active];
      const fit = res.fits[this.active];
      rows.unshift(element('div', '', soHintClass, fit && !fit.ok && fit.error ? fit.error : `Touch ${step.label}.`));
    }
    for (const f of res.fits) for (const w of f.warnings) rows.push(element('div', '', soWarnClass, w));
    if (this.hint) rows.push(element('div', '', soWarnClass, this.hint));
    this.resultEl.replaceChildren(...rows);

    this.recordBtn.disabled = false;
    this.clearBtn.disabled = this.touches[this.active].length == 0;
    this.writeBtn.disabled = !res.ok || !idle;
    this.onChange();
  }

  /** Top view (work XY) of the active step, suggested and recorded touches and the live tip ([R186]). */
  draw(ctx: CanvasRenderingContext2D, w: number, h: number, rem: number, text: string, muted: string) {
    const plan = this.currentPlan();
    if (!plan || plan.error || plan.steps.length == 0) {
      ctx.fillStyle = muted;
      ctx.font = `${1.6 * rem}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(plan?.error ? 'This setup origin cannot be probed' : 'Open the model in the CAM tab', w / 2, h / 2);
      return;
    }
    const res = solveProbedOrigin(plan, this.touches, this.tipDiaMm());
    // machine → work: the solved origin when known, else the active work offset
    const wco: Vec3 = res.ok && res.origin ? res.origin : (() => {
      const m = machinePos();
      const wp = currentState.wpos ?? [0, 0, 0];
      return [m[0] - (wp[0] ?? 0), m[1] - (wp[1] ?? 0), m[2] - (wp[2] ?? 0)] as Vec3;
    })();
    const toWork = (p: Vec3): Vec3 => [p[0] - wco[0], p[1] - wco[1], p[2] - wco[2]];
    const step = plan.steps[this.active];
    const xs = [plan.modelMin[0], plan.modelMax[0], 0];
    const ys = [plan.modelMin[1], plan.modelMax[1], 0];
    for (const loop of step.outline) for (const p of loop) { xs.push(p[0]); ys.push(p[1]); }
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const margin = 4 * rem;
    const scale = Math.min((w - 2 * margin) / Math.max(x1 - x0, 1), (h - 2 * margin) / Math.max(y1 - y0, 1));
    const ox = w / 2 - (x0 + x1) / 2 * scale, oy = h / 2 + (y0 + y1) / 2 * scale;
    const X = (x: number) => ox + x * scale, Y = (y: number) => oy - y * scale;

    // part outline
    ctx.setLineDash([6, 5]);
    ctx.strokeStyle = muted;
    ctx.lineWidth = 1.25;
    ctx.strokeRect(X(plan.modelMin[0]), Y(plan.modelMax[1]), (plan.modelMax[0] - plan.modelMin[0]) * scale, (plan.modelMax[1] - plan.modelMin[1]) * scale);
    ctx.setLineDash([]);
    // other steps faint, the active step highlighted
    plan.steps.forEach((s, i) => {
      for (const loop of s.outline) {
        if (loop.length < 2) continue;
        ctx.beginPath();
        ctx.moveTo(X(loop[0][0]), Y(loop[0][1]));
        for (const p of loop.slice(1)) ctx.lineTo(X(p[0]), Y(p[1]));
        ctx.closePath();
        if (i == this.active) {
          ctx.fillStyle = FACE_FILL;
          ctx.fill();
          ctx.strokeStyle = FACE_STROKE;
          ctx.lineWidth = 0.5;
          ctx.stroke();
        } else {
          ctx.strokeStyle = OTHER_STROKE;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
    });
    // CAD origin
    ctx.strokeStyle = ORIGIN_COLOR;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(X(0) - 10, Y(0)); ctx.lineTo(X(0) + 10, Y(0));
    ctx.moveTo(X(0), Y(0) - 10); ctx.lineTo(X(0), Y(0) + 10);
    ctx.stroke();
    // suggested touch points (numbered)
    ctx.font = `bold ${1.4 * rem}px sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    step.suggested.forEach((p, k) => {
      ctx.beginPath();
      ctx.arc(X(p[0]), Y(p[1]), 5, 0, 2 * Math.PI);
      ctx.fillStyle = POINT_COLOR;
      ctx.fill();
      ctx.fillText(String(k + 1), X(p[0]) + 7, Y(p[1]) - 4);
    });
    // recorded touches and the live tip
    const tipPx = Math.max(4, this.tipDiaMm() / 2 * scale);
    for (const t of this.touches[this.active]) {
      const q = toWork(t);
      ctx.beginPath();
      ctx.arc(X(q[0]), Y(q[1]), tipPx, 0, 2 * Math.PI);
      ctx.strokeStyle = TOUCH_COLOR;
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    const live = toWork(machinePos());
    ctx.beginPath();
    ctx.arc(X(live[0]), Y(live[1]), tipPx, 0, 2 * Math.PI);
    ctx.strokeStyle = LIVE_COLOR;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = text;
    ctx.font = `${1.35 * rem}px sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(`${this.active + 1}. ${step.label} \u2014 top view`, 0.8 * rem, 0.8 * rem);
  }

  /** Suggested touch points of the active step in work coordinates (for tests and the 3D view). */
  activeSuggestions(): Vec3[] {
    return this.currentPlan()?.steps[this.active]?.suggested ?? [];
  }
}

function zeroText(a: ActiveCamSetup): string {
  return evaluateSetup(a.setup, a.model, a.stock).zeroAt;
}

function signed(v: number, digits: number): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;
}

function kv(key: string, val: string): HTMLElement {
  return panel('', soKvRowClass, [element('span', '', soKvKeyClass, key), element('span', '', soKvValClass, val)]);
}

const soRootClass = cssClass('soRoot', css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
  overflow-y: auto;
`);
const soHeaderClass = cssClass('soHeader', css`
  display: flex;
  flex-direction: column;
  gap: 2px;
  text-align: left;
`);
const soTitleClass = cssClass('soTitle', css`
  font-size: 1.7rem;
  font-weight: 700;
`);
const soHintClass = cssClass('soHint', css`
  font-size: 1.5rem;
  color: var(--muted);
  line-height: 1.3;
`);
const soWarnClass = cssClass('soWarn', css`
  font-size: 1.5rem;
  color: var(--msg-warning);
  line-height: 1.25;
`);
const soStepsClass = cssClass('soSteps', css`
  display: flex;
  flex-direction: column;
  gap: 4px;
`);
const soStepBtnClass = cssClass('soStepBtn', css`
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  min-height: var(--ctrl-sm);
  padding: 2px 8px;
  font-size: 1.5rem;
  text-align: left;
  border-radius: var(--radius-sm);
`);
const soStepTextClass = cssClass('soStepText', css`
  overflow: hidden;
  text-overflow: ellipsis;
`);
const soMutedClass = cssClass('soMuted', css`
  color: var(--muted);
  white-space: nowrap;
`);
const soOkTextClass = cssClass('soOkText', css`
  color: var(--msg-info);
  white-space: nowrap;
`);
const soCaptureRowClass = cssClass('soCaptureRow', css`
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 7px;
`);
const soRecordBtnClass = cssClass('soRecordBtn', css`
  height: 46px;
  font-size: 2.0rem;
  font-weight: 600;
  background-color: var(--accent);
  color: #ffffff;
  border-radius: var(--radius-sm);
`);
const soClearBtnClass = cssClass('soClearBtn', css`
  height: 46px;
  width: auto;
  padding: 0 14px;
  font-size: 1.8rem;
  border-radius: var(--radius-sm);
`);
const soResultClass = cssClass('soResult', css`
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-md);
  text-align: left;
`);
const soKvRowClass = cssClass('soKvRow', css`
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 1.5rem;
  line-height: 1.25;
`);
const soKvKeyClass = cssClass('soKvKey', css`
  color: var(--muted);
  white-space: nowrap;
`);
const soKvValClass = cssClass('soKvVal', css`
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  text-align: right;
`);
const soActionsRowClass = cssClass('soActionsRow', css`
  display: grid;
  grid-template-columns: 1fr;
  padding-top: 4px;
  border-top: 1px solid var(--row-sep);
`);
const soWriteBtnClass = cssClass('soWriteBtn', css`
  height: 46px;
  font-size: 1.9rem;
  font-weight: 600;
  background-color: var(--btn-on-bg);
  color: var(--text);
  border-radius: var(--radius-sm);
`);
