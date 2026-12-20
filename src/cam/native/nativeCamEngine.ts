import type {StepModel} from '../../step/stepModel';
import type {
  CamGenerateOpPayload, CamGenerateOpResult, CamGenerateRequest, CamGenerateResponse, CamGenerateSetupPayload,
  CamGenerateToolPayload, CamGougeReport, TouchNcCamBridge,
} from '../camGenerator';
import type {CamLeftoverReport} from '../camDeviation';
import {
  assembleNativeProgram, countMotionMoves, estimateLinesCycleTime, getWorkFaces, isHorizontalPlane, loadManifold,
  NativeOpInput, NativeOpResult, NativeOpSuccess,
} from './nativeCamCommon';
import {NativeIpw} from './nativeIpw';
import {seedIpwFromStart} from './nativeStartSolid';
import {jawCollision, jawsMessage} from './nativeJaws';
import {generateNativeAdaptive} from './nativeAdaptive';
import {generateNativeSlot} from './nativeSlot';
import {generateNativeChamfer} from './nativeChamfer';
import {generateNativeDrill} from './nativeDrill';
import {generateNativeBore} from './nativeBore';
import {generateNativeFace} from './nativeFace';
import {generateNativeContour} from './nativeContour';
import {generateNativePocket} from './nativePocket';
import {generateNativeThreadMill} from './nativeThreadMill';
import {generateNativeReam} from './nativeReam';
import {generateNativeEngrave} from './nativeEngrave';
import {generateNativeSurface3d} from './nativeSurface3d';
import {gougeCheckNativeOps} from './nativeGouge';
import {leftoverCheckNativeOps} from './nativeLeftover';
import type {NativeVerifyOp} from './nativeVerifyTypes';
import {feedOptMessage, feedOptOptions, optimizeOpFeeds} from './nativeFeedOpt';

/**
 * Applies the op's load-based feed optimization ([R172]) when it is on: `prior` are the ops
 * already cut in this setup (their removal is simulated first).
 */
export function applyFeedOptimization(
  res: NativeOpSuccess, op: CamGenerateOpPayload, tool: CamGenerateToolPayload, setup: CamGenerateSetupPayload,
  prior: Array<{ tool: CamGenerateToolPayload, lines: string[] }>,
): NativeOpSuccess {
  const opts = feedOptOptions(op);
  if (!opts || op.contextOnly) return res;
  const fo = optimizeOpFeeds(res.gcodeLines, tool, setup, prior, opts);
  const note = feedOptMessage(fo.report, opts.target);
  return {
    ...res,
    gcodeLines: fo.lines,
    moves: countMotionMoves(fo.lines),
    cycleTime: estimateLinesCycleTime(fo.lines),
    message: res.message ? `${res.message} ${note}` : note,
  };
}

/** Whether an operation's toolpath enters the setup's vise keep-out ([R191]). */
function entersJaws(lines: readonly string[], tool: CamGenerateToolPayload, setup: CamGenerateSetupPayload): boolean {
  return !!setup.holding && !!jawCollision(lines, tool.diameterMm / 2, setup.holding);
}

/** Operation types implemented natively in TypeScript + manifold-3d WASM ([R159]). */
export const NATIVE_CAM_OPS = new Set([
  'face', 'adaptive', 'contour', 'pocket', 'slot', 'chamfer', 'drill', 'spot_drill', 'bore',
  'thread_mill', 'ream', 'engrave', 'surface_3d',
]);

export function isNativeOpType(type: string): boolean {
  return NATIVE_CAM_OPS.has(type);
}

/** True when `req` (including optional 3D gouge/leftover checks) can run entirely in TS/WASM without FreeCAD. */
export function canRunRequestNatively(req: CamGenerateRequest): boolean {
  const needChecks = !!(req.gougeCheck || req.deviationCheck);
  const needContext = needChecks || req.operations.some((o, i) => i > 0 && !o.contextOnly && o.restMachining !== false);
  const ops = needContext ? req.operations : req.operations.filter(o => !o.contextOnly);
  return ops.length > 0
      && ops.every(o => NATIVE_CAM_OPS.has(o.type))
      && req.operations.some(o => !o.contextOnly);
}

/** True when `req` has at least one native op and can split hybrid generation with FreeCAD (no cross-engine checks). */
export function hasNativeOpsToRun(req: CamGenerateRequest): boolean {
  if (req.gougeCheck || req.deviationCheck) return false;
  return req.operations.some(o => !o.contextOnly && NATIVE_CAM_OPS.has(o.type));
}

/**
 * A `slot` is an undercut (Woodruff generator) when it uses a Woodruff cutter, names an entry point or
 * entry face, or targets a downward-facing ceiling; otherwise it is an open slot cut like a pocket
 * (`is_undercut` in touchnc_cam.py, [R118]).
 */
export function isUndercutSlot(input: NativeOpInput): boolean {
  const {op, tool, setup, model} = input;
  if (String(tool.type || '').toUpperCase() == 'WOODRUFF') return true;
  if (op.entryPoint != undefined || op.entryFaceId != undefined) return true;
  if (op.faceIds.length == 0) return false;
  const faces = getWorkFaces(model, setup);
  return op.faceIds.some(id => {
    const f = faces[id - 1];
    return !!f && isHorizontalPlane(f, -1);
  });
}

/** Dispatches a single supported native operation to its TS/WASM generator. */
export async function generateNativeOp(input: NativeOpInput): Promise<NativeOpResult> {
  switch (input.op.type) {
    case 'face':
      return generateNativeFace(input);
    case 'adaptive':
      return generateNativeAdaptive(input);
    case 'contour':
      return generateNativeContour(input);
    case 'pocket':
      return generateNativePocket(input);
    case 'slot':
      // Same dispatch as touchnc_cam.py: undercut slots use the Woodruff generator, open slots the pocket ([R118])
      return isUndercutSlot(input) ? generateNativeSlot(input) : generateNativePocket(input);
    case 'chamfer':
      return generateNativeChamfer(input);
    case 'drill':
    case 'spot_drill':
      return generateNativeDrill(input);
    case 'bore':
      return generateNativeBore(input);
    case 'thread_mill':
      return generateNativeThreadMill(input);
    case 'ream':
      return generateNativeReam(input);
    case 'engrave':
      return generateNativeEngrave(input);
    case 'surface_3d':
      return generateNativeSurface3d(input);
    default:
      return {
        ok: false,
        opId: input.op.id,
        name: input.op.name,
        type: input.op.type,
        error: `Operation type "${input.op.type}" is not yet implemented in the native TS/WASM CAM engine.`,
      };
  }
}

/**
 * Generates FluidNC G-code for every operation in `req` purely in TS/WASM, assembling the result
 * in FluidPost-compatible format ([R116], [R159]), and runs native 3D gouge & leftover checks when
 * `gougeCheck` or `deviationCheck` is requested ([R124], [R126]–[R130]).
 */
export async function generateNativeRequest(
  req: CamGenerateRequest,
  model: StepModel,
): Promise<CamGenerateResponse> {
  const t0 = Date.now();
  const needChecks = !!(req.gougeCheck || req.deviationCheck);
  const hasRestConsumers = req.operations.some((o, i) => i > 0 && !o.contextOnly && o.restMachining !== false);
  const toolByNum = new Map(req.tools.map(t => [t.number, t]));
  const opResults: CamGenerateOpResult[] = [];
  const okOps: NativeOpSuccess[] = [];
  const verifyOps: NativeVerifyOp[] = [];
  const wasm = await loadManifold();
  const ipw = new NativeIpw(wasm, req.setup.workStockBounds.max[2]);
  if (req.startSolid) seedIpwFromStart(wasm, ipw, req.startSolid);  // in-process stock ([R190])
  const prior: Array<{ tool: CamGenerateToolPayload, lines: string[] }> = [];

  try {
    for (const op of req.operations) {
      if (op.contextOnly && !needChecks && !hasRestConsumers) continue;
      const ctx = op.contextOnly ? {context: true as const} : {};
      const tool = toolByNum.get(op.toolNumber);
      if (!tool) {
        opResults.push({
          id: op.id, name: op.name, type: op.type, status: 'error', ...ctx,
          message: `Tool T${op.toolNumber} is missing from the request.`,
        });
        continue;
      }
      const opT0 = Date.now();
      const gen = await generateNativeOp({op, tool, setup: req.setup, model, ipw, ...(req.startSolid ? {startSolid: req.startSolid} : {})});
      if (!gen.ok) {
        const opSec = Math.round(((Date.now() - opT0) / 1000) * 1000) / 1000;
        opResults.push({id: op.id, name: op.name, type: op.type, status: 'error', ...ctx, message: gen.error, seconds: opSec});
        continue;
      }
      const res = gen.moves > 0 ? applyFeedOptimization(gen, op, tool, req.setup, prior) : gen;
      const opSec = Math.round(((Date.now() - opT0) / 1000) * 1000) / 1000;
      if (res.moves == 0) {
        opResults.push({
          id: op.id, name: op.name, type: op.type, status: 'empty', ...ctx,
          message: res.message || 'Native CAM produced no cutting moves.', seconds: opSec,
        });
        continue;
      }
      if (!op.contextOnly && entersJaws(res.gcodeLines, tool, req.setup)) {
        opResults.push({id: op.id, name: op.name, type: op.type, status: 'error', message: jawsMessage(req.setup.name), seconds: opSec});
        continue;
      }
      ipw.recordOp(res.gcodeLines, tool, req.setup);
      prior.push({tool, lines: res.gcodeLines});
      if (!op.contextOnly) okOps.push(res);
      if (needChecks) {
        verifyOps.push({
          op, tool, gcodeLines: res.gcodeLines, verify: res.verify,
          ...(op.contextOnly ? {contextOnly: true} : {}),
        });
      }
      opResults.push({
        id: op.id, name: op.name, type: op.type, status: 'ok', ...ctx,
        moves: res.moves, cycleTime: res.cycleTime, seconds: opSec,
        ...(res.message ? {message: res.message} : {}),
      });
    }
  } finally {
    ipw.dispose();
  }

  const failed = opResults.find(o => !o.context && (o.status == 'error' || o.status == 'empty'));
  if (okOps.length == 0 || failed) {
    const seconds = Math.round(((Date.now() - t0) / 1000) * 1000) / 1000;
    return {
      ok: false,
      gcode: '',
      operations: opResults,
      error: failed ? `${failed.name}: ${failed.message}` : 'Native CAM produced no G-code.',
      seconds,
    };
  }

  const gcode = assembleNativeProgram(req.setup, req.tools, okOps, req.startSolid);
  let gouge: CamGougeReport | undefined;
  let leftover: CamLeftoverReport | undefined;
  if (needChecks) {
    const gougeOut = await gougeCheckNativeOps(verifyOps, req.setup, model);
    gouge = gougeOut.report;
    if (req.deviationCheck) {
      leftover = await leftoverCheckNativeOps(verifyOps, gougeOut.bands, req.setup, model, {
        planCheck: !!req.planCheck,
        ...(req.startSolid ? {startSolid: req.startSolid} : {}),
      });
    }
  }

  const seconds = Math.round(((Date.now() - t0) / 1000) * 1000) / 1000;
  return {
    ok: true,
    gcode,
    operations: opResults,
    seconds,
    ...(gouge ? {gouge} : {}),
    ...(leftover ? {leftover} : {}),
  };
}

/**
 * Extracts per-operation body lines from a FluidPost-formatted FreeCAD program (stripping header,
 * tool-change blocks, spindle start/dwell, and end footer) so native and FreeCAD ops can be
 * assembled together in original plan order without duplicate tool changes.
 */
export function extractFreeCadOpBodies(
  gcode: string,
  expectedOps: CamGenerateOpPayload[],
): string[][] {
  const rawLines = gcode.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  // Strip trailing footer (G90 G0 Z..., M9, M5, M30)
  while (rawLines.length > 0 && /^(M30|M5|M9|G90\s+G0\s+Z)/.test(rawLines[rawLines.length - 1])) {
    rawLines.pop();
  }
  // Split at (OP ...) or tool-change comments while ignoring preamble & M6/M3/G4 wrapper lines
  const bodies: string[][] = [];
  let cur: string[] | null = null;
  let inBody = false;

  const isHeaderOrTc = (s: string) =>
    /^\(STOCK\b/i.test(s)
    || /^\(TOOL\b/i.test(s)
    || /^G0\s+G5[4-9]\s+G17\b/.test(s)
    || /^G90\s+G0\s+Z/.test(s)
    || /^G90\s+G5[4-9]$/.test(s)
    || /^T\d+\s+M0?6\b/.test(s)
    || /^M0?6\s+T\d+\b/.test(s)
    || /^M0?[3459]\b/.test(s)
    || /^G4\s+P/.test(s);

  for (let i = 0; i < rawLines.length; i++) {
    const s = rawLines[i];
    if (/^\(OP\b/i.test(s)) {
      cur = [s];
      bodies.push(cur);
      inBody = true;
      continue;
    }
    if (isHeaderOrTc(s)) {
      // If a FreeCAD op had no leading (OP ...) comment, M6/M3 ends any previous body before next op
      if (/^T\d+\s+M0?6\b|^M0?6\s+T\d+\b/.test(s)) {
        inBody = false;
      }
      continue;
    }
    // Skip standalone tool-label comment right before (TOOL ...)
    if (s.startsWith('(') && s.endsWith(')') && i + 1 < rawLines.length && /^\(TOOL\b/i.test(rawLines[i + 1])) {
      continue;
    }
    if (!inBody) {
      cur = [];
      bodies.push(cur);
      inBody = true;
    }
    cur!.push(s);
  }

  if (bodies.length == expectedOps.length) {
    return bodies;
  }
  if (expectedOps.length == 1) {
    return [bodies.flat()];
  }
  // Fallback: pad/merge to match expectedOps length
  const merged = bodies.flat();
  return expectedOps.map((_, idx) => idx == 0 ? merged : []);
}

/**
 * Runs native TS/WASM ops locally and delegates only non-native ops to the FreeCAD reference
 * bridge, then reassembles all operations in original plan order.
 */
export async function generateHybridRequest(
  req: CamGenerateRequest,
  model: StepModel,
  bridge: TouchNcCamBridge,
): Promise<CamGenerateResponse> {
  const t0 = Date.now();
  const activeOps = req.operations.filter(o => !o.contextOnly);
  const toolByNum = new Map(req.tools.map(t => [t.number, t]));

  const nativeSlots = new Map<number, { result: CamGenerateOpResult, ok?: NativeOpSuccess }>();
  const freecadOps: CamGenerateOpPayload[] = [];
  const wasm = await loadManifold();
  const ipw = new NativeIpw(wasm, req.setup.workStockBounds.max[2]);
  if (req.startSolid) seedIpwFromStart(wasm, ipw, req.startSolid);  // in-process stock ([R190])
  const prior: Array<{ tool: CamGenerateToolPayload, lines: string[] }> = [];

  try {
    for (const op of activeOps) {
      if (NATIVE_CAM_OPS.has(op.type)) {
        const tool = toolByNum.get(op.toolNumber);
        if (!tool) {
          nativeSlots.set(op.id, {
            result: {id: op.id, name: op.name, type: op.type, status: 'error', message: `Tool T${op.toolNumber} is missing.`},
          });
          continue;
        }
        const opT0 = Date.now();
        const gen = await generateNativeOp({op, tool, setup: req.setup, model, ipw, ...(req.startSolid ? {startSolid: req.startSolid} : {})});
        const res = gen.ok && gen.moves > 0 ? applyFeedOptimization(gen, op, tool, req.setup, prior) : gen;
        const opSec = Math.round(((Date.now() - opT0) / 1000) * 1000) / 1000;
        if (!res.ok) {
          nativeSlots.set(op.id, {
            result: {id: op.id, name: op.name, type: op.type, status: 'error', message: res.error, seconds: opSec},
          });
        } else if (res.moves == 0) {
          nativeSlots.set(op.id, {
            result: {id: op.id, name: op.name, type: op.type, status: 'empty', message: res.message || 'No cutting moves.', seconds: opSec},
          });
        } else if (entersJaws(res.gcodeLines, tool, req.setup)) {
          nativeSlots.set(op.id, {
            result: {id: op.id, name: op.name, type: op.type, status: 'error', message: jawsMessage(req.setup.name), seconds: opSec},
          });
        } else {
          ipw.recordOp(res.gcodeLines, tool, req.setup);
          prior.push({tool, lines: res.gcodeLines});
          nativeSlots.set(op.id, {
            ok: res,
            result: {
              id: op.id, name: op.name, type: op.type, status: 'ok',
              moves: res.moves, cycleTime: res.cycleTime, seconds: opSec,
              ...(res.message ? {message: res.message} : {}),
            },
          });
        }
      } else {
        freecadOps.push(op);
      }
    }
  } finally {
    ipw.dispose();
  }

  // Run any FreeCAD-only ops one per request only if needed (batch in one FreeCAD call)
  const freecadSlots = new Map<number, { result: CamGenerateOpResult, ok?: NativeOpSuccess }>();
  if (freecadOps.length > 0) {
    const fcRes = await bridge.generateGCode({...req, operations: freecadOps});
    if (!fcRes.ok || !fcRes.gcode.trim()) {
      const allRes = activeOps.map(op =>
        nativeSlots.get(op.id)?.result
        ?? fcRes.operations.find(r => r.id == op.id)
        ?? {id: op.id, name: op.name, type: op.type, status: 'error' as const, message: fcRes.error || 'FreeCAD failed.'},
      );
      return {
        ok: false,
        gcode: '',
        operations: allRes,
        error: fcRes.error || 'FreeCAD produced no G-code.',
        seconds: Math.round(((Date.now() - t0) / 1000) * 1000) / 1000,
      };
    }
    const fcBodies = extractFreeCadOpBodies(fcRes.gcode, freecadOps);
    freecadOps.forEach((op, idx) => {
      const r = fcRes.operations.find(o => o.id == op.id) ?? fcRes.operations[idx];
      const body = fcBodies[idx] ?? [];
      const moves = r?.moves ?? countMotionMoves(body);
      const cycleTime = r?.cycleTime ?? estimateLinesCycleTime(body);
      const fcTool = toolByNum.get(op.toolNumber);
      if (fcTool && entersJaws(body, fcTool, req.setup)) {
        freecadSlots.set(op.id, {result: {id: op.id, name: op.name, type: op.type, status: 'error', message: jawsMessage(req.setup.name)}});
        return;
      }
      freecadSlots.set(op.id, {
        result: r ?? {id: op.id, name: op.name, type: op.type, status: 'ok', moves, cycleTime},
        ok: {
          ok: true,
          opId: op.id,
          name: op.name,
          type: op.type,
          toolNumber: op.toolNumber,
          spindleRpm: op.spindleRpm ?? 12000,
          gcodeLines: body,
          moves,
          cycleTime,
        },
      });
    });
  }

  const orderedResults: CamGenerateOpResult[] = [];
  const orderedOk: NativeOpSuccess[] = [];
  for (const op of activeOps) {
    const entry = nativeSlots.get(op.id) ?? freecadSlots.get(op.id);
    if (!entry) continue;
    orderedResults.push(entry.result);
    if (entry.ok) orderedOk.push(entry.ok);
  }

  const seconds = Math.round(((Date.now() - t0) / 1000) * 1000) / 1000;
  const failed = orderedResults.find(o => o.status == 'error' || o.status == 'empty');
  if (orderedOk.length == 0 || failed) {
    return {
      ok: false,
      gcode: '',
      operations: orderedResults,
      error: failed ? `${failed.name}: ${failed.message}` : 'CAM produced no G-code.',
      seconds,
    };
  }

  const gcode = assembleNativeProgram(req.setup, req.tools, orderedOk, req.startSolid);
  return {ok: true, gcode, operations: orderedResults, seconds};
}
