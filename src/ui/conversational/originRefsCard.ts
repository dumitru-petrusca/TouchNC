import {panel} from '../ui';
import {button} from '../button';
import {css, cssClass} from '../commonStyles';
import type {StepModel} from '../../step/stepModel';
import {
  CamSetup, describeOrigin, describeOriginXY, describeOriginZ, EvaluatedSetup, isRoundStock, Vec3,
} from '../../cam/camSetup';
import {describeOriginOffset, describeOriginRefs, WorkAxis} from '../../cam/originRefs';
import {buildProbePlan, describeProbeStep} from '../../cam/originProbe';

/**
 * Read-only origin references in the CAM `Setup` tab and the 3D view ([R185]): a one-line
 * description, the offset and reason, numbered probing steps and `Clear references`.
 */

/** Work axes fixed by the setup's (solvable) references. */
export function referencedAxes(setup: CamSetup, ev: EvaluatedSetup): Set<WorkAxis> {
  if (!setup.originRefs || ev.originRefError) return new Set();
  return new Set(setup.originRefs.refs.flatMap(r => r.axes));
}

/** The references block of the work origin card, or undefined without references. */
export function originRefsBlock(
    setup: CamSetup, model: StepModel, ev: EvaluatedSetup, inches: boolean, onClear: () => void,
): HTMLElement | undefined {
  const refs = setup.originRefs;
  // references lost in a model change show their error even when none is left ([R246])
  if ((!refs || refs.refs.length == 0) && !ev.originRefError) return undefined;
  const rows: HTMLElement[] = [];
  if (ev.originRefError || !refs) {
    rows.push(panel('cam-origin-refs', refsWarnClass,
        `Origin references do not solve: ${ev.originRefError} Using ${describeOrigin(setup, ev.stock.stock.shape)}.`));
  } else {
    const xy = describeOriginXY(isRoundStock(ev.stock.stock.shape) ? 'centre' : setup.originXY);
    rows.push(panel('cam-origin-refs', refsLineClass, describeOriginRefs(refs, model, xy, describeOriginZ(setup), inches)));
    const offset = describeOriginOffset(refs, inches);
    if (offset) rows.push(panel('', refsNoteClass, offset[0].toUpperCase() + offset.slice(1)));
    if (refs.reason) rows.push(panel('cam-origin-refs-reason', refsNoteClass, refs.reason));
    const plan = buildProbePlan(setup, model, ev.stock.stock);
    rows.push(panel('cam-origin-refs-steps', refsStepsClass, plan.error
        ? [panel('', refsWarnClass, plan.error)]
        : plan.steps.map((s, i) => panel('', refsStepClass, `${i + 1}. ${describeProbeStep(s)}`))));
  }
  rows.push(button('cam-origin-refs-clear', 'Clear references', 'Remove the origin references and use the stock origin', onClear, '', refsClearBtnClass));
  return panel('', refsBlockClass, rows);
}

/** Faces, edges and suggested touch points (model coordinates) to mark in the 3D view. */
export function originRefOverlay(setup: CamSetup, model: StepModel, ev: EvaluatedSetup):
    { faceIds: number[], edgeIds: number[], points: Vec3[] } | undefined {
  const refs = setup.originRefs;
  if (!refs || refs.refs.length == 0 || ev.originRefError) return undefined;
  const faceIds = refs.refs.filter(r => r.kind == 'face').map(r => r.id);
  const edgeIds = refs.refs.filter(r => r.kind != 'face').map(r => r.id);
  const plan = buildProbePlan(setup, model, ev.stock.stock);
  const points = plan.steps.flatMap(s => s.suggested).map(p => ev.workToModel(p));
  return {faceIds, edgeIds, points};
}

const refsBlockClass = cssClass('camOriginRefs', css`
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 10px 12px;
  border: none;
  border-radius: 10px;
  background: rgba(217, 70, 239, 0.12);
  text-align: left;
`);
const refsLineClass = cssClass('camOriginRefsLine', css`
  font-weight: 700;
  font-size: 1.45rem;
  line-height: 1.3;
`);
const refsNoteClass = cssClass('camOriginRefsNote', css`
  font-size: 1.3rem;
  color: var(--muted);
  line-height: 1.3;
`);
const refsWarnClass = cssClass('camOriginRefsWarn', css`
  font-size: 1.35rem;
  color: var(--msg-warning);
  line-height: 1.3;
`);
const refsStepsClass = cssClass('camOriginRefsSteps', css`
  display: flex;
  flex-direction: column;
  gap: 2px;
`);
const refsStepClass = cssClass('camOriginRefsStep', css`
  font-size: 1.3rem;
  line-height: 1.3;
`);
const refsClearBtnClass = cssClass('camOriginRefsClear', css`
  align-self: flex-start;
  height: 34px;
  padding: 0 12px;
  margin-top: 2px;
  font-size: 1.35rem;
  font-weight: 600;
  border: none;
  border-radius: 8px;
  background: var(--card-bg);
  color: var(--text);
`);
