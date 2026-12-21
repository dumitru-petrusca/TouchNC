import type {CamGenerateOpResult, CamGougeLocation, CamGougeReport} from './camGenerator';
import {PlanOperation, SUPPORTED_GENERATE_TYPES} from './machiningPlan';

/**
 * Per-operation deviation analysis ("stock vs model" compare, [R126]): combines the gouge
 * check (whole part, [R124]) and the leftover check (the op's target faces, cumulative in plan
 * order) into a verdict per operation.
 */

export const DEFAULT_TOLERANCE_MM = 0.02;

export type DeviationVerdict = 'pass' | 'leftover' | 'gouge' | 'unchecked';

/** Leftover statistics of one target face (mm, sample-based). */
export interface CamLeftoverFace {
  faceId: number
  kind: 'floor' | 'ceiling' | 'wall' | 'slope'
  expectedMm: number
  samples: number
  resolutionMm: number
  /** Raw maximum over all samples (including material left for later operations). */
  maxMm: number
  /** Robust maximum: area-weighted 99th percentile of the samples this operation owns ([R128]). */
  robustMaxMm?: number
  /** Share of the face's samples whose excess a later operation removes ([R129]). */
  leftForLaterPercent?: number
  meanMm: number
  minMm: number
  inTolPercent: number
  overPercent: number
  underPercent: number
  restPercent: number
  undercutPercent: number
  worst?: { xMm: number, yMm: number, zMm: number, leftoverMm: number }
}

/** Leftover result of one operation ([R126], [C6]). */
export interface CamLeftoverOp {
  id: number
  name: string
  toleranceMm: number
  stockToLeaveMm: number
  checked: boolean
  error?: string
  faceCount?: number
  samples?: number
  resolutionMm?: number
  maxMm?: number
  meanMm?: number
  inTolPercent?: number
  overPercent?: number
  underPercent?: number
  restPercent?: number
  undercutPercent?: number
  overOnFloorsPercent?: number
  /** Robust statistics over the samples this operation owns ([R128]). */
  robustMaxMm?: number
  robustExcessMm?: number
  robustUnderMm?: number
  /** Raw worst sample (including material left for later operations). */
  worst?: { faceId?: number, xMm: number, yMm: number, zMm: number, leftoverMm: number }
  /** Over-tolerance material removed by later operations of the setup ([R129]). */
  leftForLater?: CamLeftForLater[]
  /** Set for operations sent only as context. */
  context?: boolean
  faces?: CamLeftoverFace[]
}

export interface CamLeftForLater {
  id: number
  name: string
  percent: number
  robustMaxMm: number
  maxMm: number
  /** Share (% of this op's samples) still over tolerance after the later op cut into them ([R129]). */
  residualPercent?: number
  /** Robust max excess still left after the later op cut into them; counts against that later op. */
  residualMaxMm?: number
}

/** Final in-process stock of all operations vs the union of their target faces ([R130]). */
export type CamPlanLeftover = Omit<CamLeftoverOp, 'id' | 'name' | 'stockToLeaveMm' | 'leftForLater'> & { opIds: number[] };

export interface CamLeftoverReport {
  checked: boolean
  error?: string
  seconds?: number
  operations?: CamLeftoverOp[]
  /** Plan-level result after all operations, when the request set `planCheck` ([R130]). */
  plan?: CamPlanLeftover
}

/** Deviation of one operation: verdict, gouge and leftover measures ([R126]). */
export interface OpDeviation {
  opId: number
  opName: string
  verdict: DeviationVerdict
  reason?: string
  toleranceMm: number
  stockToLeaveMm: number
  gouge?: { maxDepthMm: number, volumeMm3: number, locations: CamGougeLocation[], holderCollision?: boolean }
  leftover?: CamLeftoverOp
  /** Material left for later operations, e.g. `3.70 mm left for op 3 (Cut slots)` ([R129]). */
  note?: string
  /** Residual this operation leaves on earlier operations' faces after cutting into them ([R129]). */
  inherited?: Array<{ opId: number, opName: string, percent: number, residualMaxMm: number }>
}

/** Plan-level verdict of one setup after all its operations ([R130]). */
export interface PlanDeviation {
  setup: string
  verdict: DeviationVerdict
  reason?: string
  toleranceMm: number
  gouge?: { maxDepthMm: number, volumeMm3: number, holderCollision?: boolean }
  leftover?: CamPlanLeftover
}

/** Share of samples (%) outside tolerance tolerated as isolated outliers ([R128]). */
export const OUTLIER_PERCENT = 1;

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Merges per-setup leftover reports. */
export function mergeLeftoverReports(reports: CamLeftoverReport[]): CamLeftoverReport | undefined {
  if (reports.length == 0) return undefined;
  if (reports.length == 1) return reports[0];
  const failed = reports.find(r => !r.checked);
  return {
    checked: !failed,
    ...(failed?.error ? {error: failed.error} : {}),
    seconds: Math.round(reports.reduce((s, r) => s + (r.seconds ?? 0), 0) * 100) / 100,
    operations: reports.flatMap(r => r.operations ?? []),
  };
}

/** Robust leftover rule shared by operations and the plan ([R128]). */
function leftoverRule(l: {
  overPercent?: number, underPercent?: number, robustExcessMm?: number, robustUnderMm?: number,
  restPercent?: number, undercutPercent?: number, overOnFloorsPercent?: number,
}, tol: number): string | undefined {
  const over = l.overPercent ?? 0;
  const under = l.underPercent ?? 0;
  // older reports without robust statistics: any sample outside the tolerance counts
  const excess = l.robustExcessMm ?? (over > 0 ? Infinity : 0);
  const deficit = l.robustUnderMm ?? (under > 0 ? -Infinity : 0);
  const outlierLimit = l.robustExcessMm == undefined ? 0 : OUTLIER_PERCENT;
  if (over > outlierLimit && excess > tol) {
    if ((l.restPercent ?? 0) + (l.undercutPercent ?? 0) >= 90) {
      return (l.undercutPercent ?? 0) >= (l.restPercent ?? 0)
          ? 'rest material under an overhang (needs an undercut/slot cutter)'
          : 'rest material this cutter cannot reach (corners, narrow areas, fillets or slopes: use a smaller or shaped tool)';
    }
    if ((l.overOnFloorsPercent ?? 0) >= 50) return 'too shallow: material left on floors';
    return 'material left on walls: check side, offset, depth or stock to leave';
  }
  if (under > (l.robustUnderMm == undefined ? 0 : OUTLIER_PERCENT) && deficit < -tol) {
    return 'less material than stock to leave on walls';
  }
  return undefined;
}

const fmt = (mm: number) => mm.toFixed(2);

/**
 * The verdict of one operation: `gouge` (any penetration of the part deeper than the tolerance; wins
 * over leftover), `leftover` (robust rule [R128]: more than 1% of its own samples outside stock to
 * leave ± tolerance AND the 99th-percentile excess beyond the tolerance; material that a later
 * operation removes is excluded and noted as "left for op N", [R129]), `pass`, or `unchecked` (stub
 * type, no toolpath, no targets, check failed or timed out).
 */
export function deviationVerdict(
    op: PlanOperation,
    opResult: CamGenerateOpResult | undefined,
    gouge: CamGougeReport | undefined,
    leftover: CamLeftoverReport | undefined,
    positionOf: (id: number) => number | undefined = () => undefined,
): OpDeviation {
  const tol = op.toleranceMm ?? DEFAULT_TOLERANCE_MM;
  const base = {opId: op.id, opName: op.name, toleranceMm: tol, stockToLeaveMm: op.stockToLeaveMm ?? 0};
  const unchecked = (reason: string, extra: Partial<OpDeviation> = {}): OpDeviation =>
    ({...base, verdict: 'unchecked', reason, ...extra});
  if (!SUPPORTED_GENERATE_TYPES.has(op.type)) {
    return unchecked(`"${op.type}" operations are stubs without toolpaths`);
  }
  if (opResult && opResult.status != 'ok') {
    return unchecked(`no toolpath (${opResult.status}${opResult.message ? `: ${opResult.message}` : ''})`);
  }
  if (!gouge) return unchecked('not checked against the part');
  if (!gouge.checked) return unchecked(gouge.error ? `gouge check failed: ${gouge.error}` : 'gouge check failed');

  const gOp = gouge.operations?.find(o => o.id == op.id);
  const locations = (gouge.locations ?? []).filter(l => l.opId == op.id).slice(0, 3);
  const volume = gOp?.volumeMm3 ?? 0;
  const depth = gOp?.maxDepthMm ?? (volume > 1e-3 ? Math.max(0, ...locations.map(l => l.depthMm ?? 0)) : 0);
  const holderHit = !!gOp?.holderCollision || locations.some(l => l.holder);
  const g = {maxDepthMm: r3(depth), volumeMm3: volume, locations, ...(holderHit ? {holderCollision: true} : {})};
  const lOp = leftover?.operations?.find(o => o.id == op.id);
  const later = lOp?.leftForLater ?? [];
  const note = later.length > 0
      ? later.map(l => {
        const pos = positionOf(l.id);
        const rest = (l.residualMaxMm ?? 0) > tol ? `, ${fmt(l.residualMaxMm!)} mm still left after it` : '';
        return `${fmt(l.robustMaxMm)} mm left for op ${pos ?? l.id} (${l.name})${rest}`;
      }).join('; ')
      : undefined;
  // residual this op leaves where it cut into earlier ops' faces ([R129])
  const inherited = (leftover?.operations ?? []).flatMap(o => o.id == op.id ? [] : (o.leftForLater ?? [])
      .filter(l => l.id == op.id && (l.residualPercent ?? 0) > OUTLIER_PERCENT && (l.residualMaxMm ?? 0) > tol)
      .map(l => ({opId: o.id, opName: o.name, percent: l.residualPercent!, residualMaxMm: l.residualMaxMm!})));
  const extra = {gouge: g, ...(lOp ? {leftover: lOp} : {}), ...(note ? {note} : {}), ...(inherited.length ? {inherited} : {})};

  if (volume > 1e-3 && depth > tol) {
    const cutterHit = locations.some(l => !l.holder) || (!holderHit && volume > 1e-3);
    const reason = holderHit && !cutterHit
        ? `tool holder collides with the part ${depth.toFixed(3)} mm deep (${volume.toFixed(2)} mm³)`
        : holderHit
            ? `gouges the part and tool holder collides ${depth.toFixed(3)} mm deep (${volume.toFixed(2)} mm³)`
            : `gouges the part ${depth.toFixed(3)} mm deep (${volume.toFixed(2)} mm³)`;
    return {...base, verdict: 'gouge', reason, ...extra};
  }
  if (!leftover) return unchecked('leftover not measured', {gouge: g});
  if (!lOp) return unchecked(leftover.error ? `leftover not measured: ${leftover.error}` : 'leftover not measured', {gouge: g});
  if (!lOp.checked && op.type == 'chamfer' && /no target faces/i.test(lOp.error ?? '')) {
    // A chamfer of sharp edges has no modelled face to measure; gouge-free is the meaningful check ([R131])
    return {...base, verdict: 'pass', reason: 'leftover not measured (no modelled chamfer face)', ...extra};
  }
  if (!lOp.checked) return unchecked(`leftover not measured: ${lOp.error ?? 'no samples'}`, extra);

  const reason = leftoverRule(lOp, tol);
  if (reason) return {...base, verdict: 'leftover', reason, ...extra};
  if (inherited.length > 0) {
    const worst = inherited.reduce((a, b) => b.residualMaxMm > a.residualMaxMm ? b : a);
    const pos = positionOf(worst.opId);
    return {
      ...base, verdict: 'leftover', ...extra,
      reason: `leaves ${fmt(worst.residualMaxMm)} mm on faces of op ${pos ?? worst.opId} (${worst.opName}) where it cuts (rest material: use a smaller or shaped tool)`,
    };
  }
  return {...base, verdict: 'pass', ...extra};
}

/** Deviation of every operation simulated together ([R126]); `planOps` numbers "op N" by plan position. */
export function buildDeviations(
    ops: PlanOperation[],
    opResults: CamGenerateOpResult[] | undefined,
    gouge: CamGougeReport | undefined,
    leftover: CamLeftoverReport | undefined,
    planOps: PlanOperation[] = ops,
): OpDeviation[] {
  const positionOf = (id: number) => {
    const i = planOps.findIndex(o => o.id == id);
    return i >= 0 ? i + 1 : undefined;
  };
  return ops.map(op => deviationVerdict(op, opResults?.find(r => r.id == op.id), gouge, leftover, positionOf));
}

/**
 * Plan-level verdict of a setup after all its operations ([R130]): `gouge` when any operation gouges
 * deeper than its tolerance, else the robust leftover rule on the final stock vs the union of all
 * target faces (expected = stock to leave of the last operation finishing each face).
 */
export function planDeviation(
    setup: string,
    gouge: CamGougeReport | undefined,
    leftover: CamLeftoverReport | undefined,
): PlanDeviation {
  const plan = leftover?.plan;
  const tol = plan?.toleranceMm ?? DEFAULT_TOLERANCE_MM;
  const base = {setup, toleranceMm: tol};
  if (!gouge || !gouge.checked) {
    return {...base, verdict: 'unchecked', reason: gouge?.error ? `gouge check failed: ${gouge.error}` : 'not checked against the part'};
  }
  const gougeOps = (gouge.operations ?? []).filter(o => (o.volumeMm3 ?? 0) > 1e-3 && (o.maxDepthMm ?? 0) > (o.toleranceMm ?? DEFAULT_TOLERANCE_MM));
  const anyHolder = !!gouge.holderCollision || gougeOps.some(o => o.holderCollision);
  const g = {
    maxDepthMm: r3(Math.max(0, ...(gouge.operations ?? []).map(o => o.maxDepthMm ?? 0))),
    volumeMm3: gouge.volumeMm3 ?? 0,
    ...(anyHolder ? {holderCollision: true} : {}),
  };
  if (gougeOps.length > 0) {
    const holderNote = anyHolder ? ' (includes tool holder collision)' : '';
    return {...base, verdict: 'gouge', reason: `${gougeOps.map(o => o.name).join(', ')} gouge the part ${g.maxDepthMm.toFixed(3)} mm deep${holderNote}`, gouge: g, ...(plan ? {leftover: plan} : {})};
  }
  if (!leftover || !leftover.checked || !plan || !plan.checked) {
    return {...base, verdict: 'unchecked', reason: leftover?.error ? `leftover not measured: ${leftover.error}` : 'leftover after all operations not measured', gouge: g};
  }
  const reason = leftoverRule(plan, tol);
  return reason ? {...base, verdict: 'leftover', reason, gouge: g, leftover: plan} : {...base, verdict: 'pass', gouge: g, leftover: plan};
}

function leftoverForAgent(l: CamLeftoverOp | CamPlanLeftover): Record<string, unknown> {
  if (!l.checked) return {checked: false, error: l.error};
  return {
    ...('stockToLeaveMm' in l ? {expectedWallMm: (l as CamLeftoverOp).stockToLeaveMm} : {}),
    robustMaxMm: l.robustMaxMm ?? l.maxMm, maxMm: l.maxMm, ...(l.worst ? {worst: l.worst} : {}),
    meanMm: l.meanMm, inTolPercent: l.inTolPercent,
    overPercent: l.overPercent, underPercent: l.underPercent, restPercent: l.restPercent,
    undercutPercent: l.undercutPercent, samples: l.samples, resolutionMm: l.resolutionMm,
    ...('leftForLater' in l && (l as CamLeftoverOp).leftForLater?.length ? {leftForLater: (l as CamLeftoverOp).leftForLater} : {}),
    faces: (l.faces ?? []).slice(0, 4).map(f => ({
      faceId: f.faceId, kind: f.kind, expectedMm: f.expectedMm, robustMaxMm: f.robustMaxMm ?? f.maxMm, maxMm: f.maxMm,
      meanMm: f.meanMm, inTolPercent: f.inTolPercent, ...(f.restPercent > 0 ? {restPercent: f.restPercent} : {}),
      ...(f.undercutPercent > 0 ? {undercutPercent: f.undercutPercent} : {}),
      ...(f.leftForLaterPercent ? {leftForLaterPercent: f.leftForLaterPercent} : {}),
      ...(f.worst && f.inTolPercent < 100 ? {worst: f.worst} : {}),
    })),
  };
}

/** Compact form for the agent: worst faces only, rounded. */
export function deviationForAgent(d: OpDeviation): Record<string, unknown> {
  return {
    verdict: d.verdict,
    ...(d.reason ? {reason: d.reason} : {}),
    ...(d.note ? {note: d.note} : {}),
    ...(d.inherited ? {leftOnEarlierOpsFaces: d.inherited} : {}),
    toleranceMm: d.toleranceMm,
    ...(d.gouge ? {
      gouge: {
        maxDepthMm: d.gouge.maxDepthMm,
        volumeMm3: d.gouge.volumeMm3,
        ...(d.gouge.holderCollision ? {holderCollision: true} : {}),
        locations: d.gouge.locations,
      },
    } : {}),
    ...(d.leftover ? {leftover: leftoverForAgent(d.leftover)} : {}),
  };
}

/** Compact plan-level result for the agent ([R130]). */
export function planDeviationForAgent(p: PlanDeviation): Record<string, unknown> {
  return {
    verdict: p.verdict,
    ...(p.reason ? {reason: p.reason} : {}),
    toleranceMm: p.toleranceMm,
    ...(p.gouge ? {gouge: p.gouge} : {}),
    ...(p.leftover ? {leftover: leftoverForAgent(p.leftover)} : {}),
  };
}
