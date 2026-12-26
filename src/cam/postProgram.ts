import type {StepModel} from '../step/stepModel';
import {CamGenerateOutcome, generateContourGCode, setupOperations, setupPlan, setupVerifyKey} from './camGenerator';
import type {SetupStart} from './inProcessStock';
import {MachiningPlan, PlanTool, SUPPORTED_GENERATE_TYPES} from './machiningPlan';
import {setupNeedsReview} from './planRefs';

/**
 * One setup's posted program ([R116]), shared by the `Post` button and the agent's `get_gcode`
 * tool ([R320]): the same blocking checks, the same in-process start and generation call, and a
 * small cache of successful programs keyed by the setup's request identity ([R133]) per model.
 */

/** Distinct unmatched model tools in `setupName` (optionally restricted to supported ops). */
export function uniqueMissingTools(plan: MachiningPlan, setupName: string | undefined, supportedOnly: boolean): PlanTool[] {
  const seen = new Set<string>();
  const out: PlanTool[] = [];
  for (const op of plan.operations) {
    if (setupName != undefined && op.setup != setupName) continue;
    if (supportedOnly && !SUPPORTED_GENERATE_TYPES.has(op.type)) continue;
    if (!op.tool.missing) continue;
    const key = op.tool.modelNumber != undefined ? `m:${op.tool.modelNumber}` : `d:${op.tool.description.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(op.tool);
    }
  }
  return out;
}

/** Why `setupName` cannot be posted ([R116], [R246], [R253], [M63]); undefined when it can. */
export function postBlockReason(plan: MachiningPlan, setupName: string, editsMissing = false): string | undefined {
  if (editsMissing) return 'Model edits not applied: remove them before generating';
  if (setupOperations(plan, setupName).length == 0) return `${setupName} has no supported operations to generate`;
  if (setupNeedsReview(plan, setupName)) return `${setupName} has references to review: set them again before generating`;
  const missing = uniqueMissingTools(plan, setupName, true);
  if (missing.length > 0) return `Create missing tools in the tool table before posting: ${missing.map(t => t.description).join(', ')}`;
  return undefined;
}

const CACHE_SIZE = 4;
const programCache = new WeakMap<StepModel, Map<string, CamGenerateOutcome>>();

/** Clears the posted-program cache of `model` (tests). */
export function clearPostCache(model: StepModel): void {
  programCache.delete(model);
}

/**
 * Generates `setupName`'s program exactly as `Post` does (setup-only plan, in-process start from
 * `start`) and caches it; with `reuse` (default) returns the cached program when the setup's
 * requests are unchanged (`Post` passes `reuse: false`: it always regenerates). Pure: never loads,
 * saves or uploads anything.
 */
export async function generatePostProgram(
    plan: MachiningPlan,
    model: StepModel,
    stepBytes: Uint8Array,
    setupName: string,
    start: () => Promise<SetupStart | undefined>,
    opts: { reuse?: boolean } = {},
): Promise<{ outcome: CamGenerateOutcome, start?: SetupStart, cached: boolean }> {
  const key = setupVerifyKey(plan, model, setupName);
  const cache = programCache.get(model);
  const hit = opts.reuse !== false && key != undefined ? cache?.get(key) : undefined;
  const st = await start();
  if (hit) {
    // most recently used last
    cache!.delete(key!);
    cache!.set(key!, hit);
    return {outcome: hit, ...(st ? {start: st} : {}), cached: true};
  }
  const outcome = await generateContourGCode(setupPlan(plan, setupName), model, stepBytes,
      st?.request ? {startSolid: st.request} : {});
  if (outcome.ok && key != undefined) {
    const m = cache ?? new Map<string, CamGenerateOutcome>();
    m.set(key, outcome);
    while (m.size > CACHE_SIZE) m.delete(m.keys().next().value as string);
    programCache.set(model, m);
  }
  return {outcome, ...(st ? {start: st} : {}), cached: false};
}
