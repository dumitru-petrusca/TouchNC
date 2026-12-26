import type {StepModel} from '../../step/stepModel';
import {camModelFor} from '../../step/camModel';
import type {
  CamGenerateOpPayload, CamGenerateOpResult, CamGenerateRequest, CamGenerateResponse, CamGenerateSetupPayload,
  CamGenerateToolPayload, CamGougeReport,
} from '../camGenerator';
import type {CamLeftoverReport} from '../camDeviation';
import {
  assembleNativeProgram, countMotionMoves, estimateLinesCycleTime, getWorkFaces, isHorizontalPlane, loadManifold,
  NativeOpInput, NativeOpResult, NativeOpSuccess,
} from './nativeCamCommon';
import {NativeIpw} from './nativeIpw';
import {seedIpwFromStart} from './nativeStartSolid';
import {holderJawsMessage, jawCollision, JawHit, JawHolderProfile, jawsMessage} from './nativeJaws';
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

/** Checks whether an operation's cutter or tool holder enters the setup's vise keep-out ([R191], [R262]). */
function checkJaws(lines: readonly string[], tool: CamGenerateToolPayload, setup: CamGenerateSetupPayload): JawHit | undefined {
  if (!setup.holding) return undefined;
  // The caller resolves holderId against the editable library ([R286]); an unresolved ID is no holder.
  const segs = tool.holderSegments && tool.holderSegments.length > 0 ? tool.holderSegments : undefined;
  let holder: JawHolderProfile | undefined;
  if (tool.stickoutMm && tool.stickoutMm > 0 && segs && segs.length > 0) {
    holder = {
      stickoutMm: tool.stickoutMm,
      segments: segs,
      ...(tool.shankDiameterMm != undefined ? {shankDiameterMm: tool.shankDiameterMm} : {}),
      ...(tool.fluteLengthMm != undefined ? {fluteLengthMm: tool.fluteLengthMm} : {}),
    };
  } else if (tool.shankDiameterMm && tool.fluteLengthMm && tool.shankDiameterMm > tool.diameterMm) {
    holder = {
      stickoutMm: Infinity,
      segments: [],
      shankDiameterMm: tool.shankDiameterMm,
      fluteLengthMm: tool.fluteLengthMm,
    };
  }
  return jawCollision(lines, tool.diameterMm / 2, setup.holding, holder);
}

/**
 * A `slot` is an undercut (Woodruff generator) when it uses a Woodruff cutter, names an entry point or
 * entry face, or targets a downward-facing ceiling; otherwise it is an open slot cut like a pocket
 * ([R118]).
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
      // Undercut slots use the Woodruff generator, open slots the pocket ([R118])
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
 * in TouchNC's program layout ([R116], [R159]), and runs native 3D gouge & leftover checks when
 * `gougeCheck` or `deviationCheck` is requested ([R124], [R126]–[R130]).
 */
export async function generateNativeRequest(
  req: CamGenerateRequest,
  displayModel: StepModel,
): Promise<CamGenerateResponse> {
  const t0 = Date.now();
  // toolpaths and verification follow the fine CAM tessellation when the model has one ([R352])
  const model = await camModelFor(displayModel);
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
      const jawHit = op.contextOnly ? undefined : checkJaws(res.gcodeLines, tool, req.setup);
      if (jawHit) {
        const kind = req.setup.holding?.fixtureKind;
        const message = jawHit.kind == 'holder' ? holderJawsMessage(req.setup.name, kind) : jawsMessage(req.setup.name, kind);
        opResults.push({id: op.id, name: op.name, type: op.type, status: 'error', message, seconds: opSec});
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
    // verification checks the toolpaths against the same fine surfaces they follow ([R352])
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
