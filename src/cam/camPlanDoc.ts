import type {StepModel} from '../step/stepModel';
import type {MachiningPlan} from './machiningPlan';
import {sanitizeStoredPlan} from './camStorage';
import {ModelTool, pickModelToolParams, sanitizeEmbeddedTool, stripPlanForStorage} from './camEmbed';
import {
  matchRefs, modelSignature, ModelSignature, PlanFingerprints, planFingerprints, remapStoredPlan, ReviewItem,
} from './planRefs';

/**
 * The CAM plan file `<stem>.touchnc` ([R240]-[R247], [C7]): building it from the plan, the tool
 * table and the model's fingerprints, and reading it back against the loaded model, re-matching
 * its face and edge references when the model changed. Pure (no DOM, no I/O).
 */

export const PLAN_FILE_FORMAT = 'touchnc-plan';
export const PLAN_FILE_VERSION = 1;
export const PLAN_FILE_EXTENSION = '.touchnc';

export interface PlanFileDocument {
  format: typeof PLAN_FILE_FORMAT
  version: number
  stepFile: string
  model: ModelSignature
  activeSetupName?: string
  plan: MachiningPlan
  tools: ModelTool[]
  refs: PlanFingerprints
}

/** UTF-8 bytes of a string (TextEncoder where available). */
export function utf8Encode(s: string): Uint8Array {
  if (typeof TextEncoder != 'undefined') return new TextEncoder().encode(s);
  const bin = unescape(encodeURIComponent(s));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

/** The string of UTF-8 bytes (TextDecoder where available); throws on invalid UTF-8 in the fallback. */
export function utf8Decode(bytes: Uint8Array): string {
  if (typeof TextDecoder != 'undefined') return new TextDecoder().decode(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return decodeURIComponent(escape(bin));
}

const baseName = (p: string) => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);

/** `<dir>/<stem>.touchnc` for the STEP file `<dir>/<stem>.<ext>` ([R240]). */
export function planFilePath(stepPath: string): string {
  const slash = Math.max(stepPath.lastIndexOf('/'), stepPath.lastIndexOf('\\'));
  const dot = stepPath.lastIndexOf('.');
  const stem = dot > slash + 1 ? stepPath.slice(0, dot) : stepPath;
  return `${stem}${PLAN_FILE_EXTENSION}`;
}

/** `<dir>/<stem> (conflicted copy).touchnc` for the plan file `<dir>/<stem>.touchnc` ([R243]). */
export function conflictedCopyPath(planPath: string): string {
  const stem = planPath.endsWith(PLAN_FILE_EXTENSION) ? planPath.slice(0, -PLAN_FILE_EXTENSION.length) : planPath;
  return `${stem} (conflicted copy)${PLAN_FILE_EXTENSION}`;
}

/** The plan file name for a STEP file name, e.g. `Body.touchnc` for `Body.STEP`. */
export const planFileName = (stepFileName: string) => baseName(planFilePath(stepFileName));

export function buildPlanFileDocument(
    plan: MachiningPlan,
    activeSetupName: string | undefined,
    stepFileName: string,
    tools: ModelTool[],
    model: StepModel,
): PlanFileDocument {
  const stripped = stripPlanForStorage(plan, tools);
  const storedTools = stripped.tools.length > 0
      ? stripped.tools
      : tools.map(t => ({number: t.number, name: t.name, ...pickModelToolParams(t)}));
  return {
    format: PLAN_FILE_FORMAT,
    version: PLAN_FILE_VERSION,
    stepFile: baseName(stepFileName),
    model: modelSignature(model),
    ...(activeSetupName ? {activeSetupName} : {}),
    plan: stripped.plan,
    tools: storedTools,
    refs: planFingerprints(stripped.plan, model),
  };
}

/** The plan file's bytes: UTF-8 JSON, 2-space indented, ending with a line break ([C7]). */
export function encodePlanFile(doc: PlanFileDocument): Uint8Array {
  return utf8Encode(`${JSON.stringify(doc, null, 2)}\n`);
}

export type PlanFileResult =
    | { status: 'invalid', reason: string }
    | {
  status: 'ok'
  plan: MachiningPlan
  activeSetupName?: string
  tools: ModelTool[]
  /** Present when the model changed and the references were re-matched ([R245], [R246]). */
  rematch?: { remapped: number, review: ReviewItem[] }
};

/**
 * Reads a plan file against the loaded model ([R242], [R245]): as saved when the model hash is the
 * same, else with every reference re-matched (lost ones listed for review); validated like [R120].
 */
export function readPlanFile(bytes: Uint8Array, model: StepModel): PlanFileResult {
  let doc: unknown;
  try {
    doc = JSON.parse(utf8Decode(bytes));
  } catch (e) {
    return {status: 'invalid', reason: `bad JSON (${e instanceof Error ? e.message : e})`};
  }
  if (!doc || typeof doc != 'object' || Array.isArray(doc)) return {status: 'invalid', reason: 'not an object'};
  const d = doc as Record<string, unknown>;
  if (d.format != PLAN_FILE_FORMAT || d.version != PLAN_FILE_VERSION) {
    return {status: 'invalid', reason: 'wrong format or version'};
  }
  const storedHash = d.model && typeof d.model == 'object' ? (d.model as Record<string, unknown>).hash : undefined;
  let rawPlan = d.plan;
  let rematch: { remapped: number, review: ReviewItem[] } | undefined;
  if (storedHash !== modelSignature(model).hash) {
    const refs = (d.refs && typeof d.refs == 'object' ? d.refs : {}) as PlanFingerprints;
    const fps: PlanFingerprints = {
      faces: refs.faces && typeof refs.faces == 'object' ? refs.faces : {},
      edges: refs.edges && typeof refs.edges == 'object' ? refs.edges : {},
    };
    const remap = remapStoredPlan(rawPlan, matchRefs(fps, model), fps);
    rawPlan = remap.plan;
    rematch = {remapped: remap.remapped, review: remap.review};
  }
  const restored = sanitizeStoredPlan(rawPlan, d.activeSetupName, model);
  if (!restored) return {status: 'invalid', reason: 'no valid setup'};
  const tools: ModelTool[] = [];
  const seen = new Set<number>();
  for (const raw of Array.isArray(d.tools) ? d.tools : []) {
    const t = sanitizeEmbeddedTool(raw);
    if (t && !seen.has(t.number)) {
      seen.add(t.number);
      tools.push(t);
    }
  }
  return {
    status: 'ok', plan: restored.plan, activeSetupName: restored.activeSetupName, tools,
    ...(rematch ? {rematch} : {}),
  };
}
