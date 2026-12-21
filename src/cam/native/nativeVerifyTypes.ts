import type {StartSolidMesh} from './nativeStartSolid';
import type {StepModel} from '../../step/stepModel';
import type {
  CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload, CamGougeLocation, CamGougeReport,
} from '../camGenerator';
import type {CamLeftoverReport} from '../camDeviation';
import type {Poly2} from './nativeCamCommon';

/**
 * Shared contract between the native gouge check (`nativeGouge.ts`) and the native leftover check
 * (`nativeLeftover.ts`) ([R124], [R126]-[R130]). All coordinates are work coordinates in mm.
 */

/**
 * Verification metadata a native generator reports with its toolpath: target faces, target minimum
 * Z, chamfer design and fine cone slicing step.
 */
export interface NativeVerifyMeta {
  /**
   * 1-based face ids this op finishes, for the leftover check ([R126]). `undefined` → derived from
   * the op payload; `[]` → no leftover target (e.g. `spot_drill`, which
   * leaves the hole depth for the following drill, [R149]).
   */
  targets?: number[]
  /** Leftover is only expected down to this Z (e.g. ops limited by `depthMm`, holes' final Z). */
  targetZMin?: number
  /**
   * Planned chamfers of sharp edges ([R131]): the gouge check compares the cutter against the part
   * with these wedges removed. `widthMm` is horizontal, `depthMm` vertical
   * (`width / tan(halfAngle)`), both measured from the sharp edge.
   */
  chamferDesign?: Array<{ edgeIds: number[], widthMm: number, depthMm: number }>
  /** Height above a pointed tool's tip (mm) sliced finely in the gouge check (`_coneFineMm`). */
  coneFineMm?: number
}

/**
 * Prism of material removed by one cutter slice: a 2D region (even-odd rings, no repeated closing
 * vertex) extruded over `[zLo, zHi]`. Built with the cutter radius shrunk by the op's tolerance, so
 * a leftover ray enters it `shrinkMm` late and the leftover check subtracts `shrinkMm` from the ray
 * distance. Bands are kept up to 20 mm beyond the
 * part bounds so outside leftover can verify outer walls ([R153]).
 */
export interface SweptBand {
  rings: Poly2[]
  zLo: number
  zHi: number
  shrinkMm: number
  bbox: { xMin: number, yMin: number, xMax: number, yMax: number }
}

/** One operation handed to the checks: its native toolpath plus verification metadata. */
export interface NativeVerifyOp {
  op: CamGenerateOpPayload
  tool: CamGenerateToolPayload
  /** Body G-code of the op from its native generator (absolute mm, `G0`–`G3` with `I`/`J`). */
  gcodeLines: string[]
  verify?: NativeVerifyMeta
  /** Earlier op of the setup sent only as context for the cumulative leftover check ([R126]). */
  contextOnly?: boolean
}

/** Per-operation gouge result. */
export interface NativeOpGougeReport {
  id: number
  name: string
  /** Unrounded gouge volume (mm³). */
  volume: number
  volumeMm3: number
  maxDepthMm: number
  toleranceMm: number
  /** Gouge regions, largest volume first. */
  locations: CamGougeLocation[]
  /** True when the tool holder collided with the finished part ([R262]). */
  holderCollision?: boolean
  /** Gouge volume caused by tool holder collisions (mm³, [R262]). */
  holderVolumeMm3?: number
  /** Max penetration depth of tool holder collisions (mm, [R262]). */
  holderMaxDepthMm?: number
  seconds: number
  context?: boolean
}

export interface NativeGougeOutcome {
  /** Report merged over all operations. */
  report: CamGougeReport
  /** Per-op reports in plan order. */
  operations: NativeOpGougeReport[]
  /** Swept bands per op id, for the leftover check. */
  bands: Map<number, SweptBand[]>
}

/** `nativeGouge.ts` entry point. */
export type NativeGougeCheck = (
  ops: NativeVerifyOp[],
  setup: CamGenerateSetupPayload,
  model: StepModel,
  options?: { budgetSeconds?: number },
) => Promise<NativeGougeOutcome>

/** `nativeLeftover.ts` entry point; `report` is the merged leftover report. */
export type NativeLeftoverCheck = (
  ops: NativeVerifyOp[],
  bands: Map<number, SweptBand[]>,
  setup: CamGenerateSetupPayload,
  model: StepModel,
  options?: {
    planCheck?: boolean, budgetSeconds?: number,
    /** In-process stock ([R190]): the setup's starting solid (work coordinates); rays end where they leave it. */
    startSolid?: StartSolidMesh,
  },
) => Promise<CamLeftoverReport>
