import {currentState} from '../machine/machine';
import {getFixtures} from './fixtureLibrary';
import {planReviewItems} from './planRefs';
import {isOffline} from '../http/connection';
import {currentModal, isInchMode} from '../machine/modal';
import {
  addTool, cleanName, effectiveToolParams, getToolHolder, getToolHolders, hasToolParams, isEmpty, isMeasured,
  isProbeTool, refreshTools, sanitizeToolParams, TOOL_COUNT, TOOL_TYPE_OPTIONS, toolDisplayName, ToolParams, tools,
  toolTypeFromName, updateTool,
} from '../machine/tools';

const CAM_TOOL_TYPE_VALUES = TOOL_TYPE_OPTIONS.filter(o => o.value != 'PROBE').map(o => o.value);
import {detectFlange, holderMaxDiameter, holderTotalHeight} from '../machine/toolHolders';
import {suggestFeedsSpeeds} from './feedsSpeeds';
import {getMachineProfile} from './machineProfile';
import {
  describeNormal, formatStepArea, formatStepLength, measureEntities, MeasureTarget, StepEdge, StepFace, StepModel,
} from '../step/stepModel';
import type {StepViewName} from '../step/stepViewer3d';
import {
  describeOrientation, describeOrigin, evaluateSetup, MAX_TILT_DEG, ORIGIN_XY_OPTIONS, ORIGIN_Z_OPTIONS, ROTATION_DEGS, STOCK_MODES,
  STOCK_SHAPES, TILT_AXES, UP_AXES,
} from './camSetup';
import {
  addOperation, CONTOUR_SIDES, CUT_DIRECTIONS, MachiningPlan, moveOperation, OPERATION_TYPES,
  PlanEnvironment, PlanOperation, PlanResult, planForAgent, removeOperation, removeSetup, setOrigin, setPlan, SUPPORTED_GENERATE_TYPES,
  describeStock, setSetup, setStock, setupForAgent, setupsForAgent, updateOperation, updatePlanInfo,
} from './machiningPlan';
import {describeHolding} from './camHolding';
import type {CamGenerateOutcome, OpSimOutcome} from './camGenerator';
import {operationLineRanges, summarizeGcode} from './gcodeSummary';
import {describeEdit, editFaceIds, EditRequest, FailedEdit, formatEditFaces, MAX_DIAMETER_MM, MAX_MOVE_MM, ModelEdit} from '../step/modelEdits';

export {toolTypeFromName};

/**
 * Internal tool declarations and execution for the CAM AI assistant ([R101], [R102]).
 * Tools expose B-rep geometry/topology inspection, measurements, machine/tool-table context,
 * and interactive 3D viewport selection/camera control (never exposing API keys or secrets).
 */

export interface CamToolDeclaration {
  type: 'function'
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface CamAgentContext {
  model: StepModel | undefined
  selectedFaceIds: number[]
  selectedEdgeIds: number[]
  partVisible: boolean[]
  showEdges: boolean
  showAxes: boolean
  selectFaces(ids: number[], mode: 'replace' | 'add' | 'remove', focus: boolean): number[]
  selectEdges(ids: number[], mode: 'replace' | 'add' | 'remove', focus: boolean): number[]
  clearSelection(): void
  setView(opts: {
    view?: StepViewName | 'fit' | 'selection'
    showEdges?: boolean
    showAxes?: boolean
    partVisibility?: Array<{ partIndex: number, visible: boolean }>
  }): void
  captureViewport(view?: StepViewName | 'fit' | 'selection'): string | undefined
  /** The machining plan ([R106]) and how to store an edited one (the UI re-renders). */
  plan: MachiningPlan
  commitPlan(plan: MachiningPlan): void
  /** Currently selected setup name in the Setup tab ([R111], [R112]). */
  activeSetupName?: string
  selectSetup?(name: string): void
  /**
   * Generates + simulates the given supported operations of ONE setup, sharing the op-card
   * stock-preview cache ([R119], [R123]). Undefined while no STEP file is loaded.
   */
  simulateOperations?(ops: PlanOperation[], opts: { gougeCheck: boolean, deviationCheck?: boolean, signal?: AbortSignal }): Promise<OpSimOutcome>
  /**
   * Silently renders a simulated stock (optionally with toolpath lines) from a preset angle and
   * returns a base64 PNG, leaving the live viewport, camera and selection unchanged ([R123]).
   */
  captureSimulation?(outcome: Extract<OpSimOutcome, { ok: true }>, opts: { view: StepViewName, showToolpath: boolean }): string | undefined
  /**
   * Generates one setup's program exactly as `Post` does ([R116], [R320]) without loading, saving or
   * uploading it. Undefined while no STEP file is loaded.
   */
  generateProgram?(setupName: string): Promise<CamGenerateOutcome | { ok: false, error: string }>
  /** The model edit list and the edits the shown model lacks ([R254], [R256]). */
  modelEdits?: { edits: ModelEdit[], failed: FailedEdit[] }
  /** Sets or clears one face's model edit like the Edit button ([R250], [R256]). */
  setModelEdit?(req: EditRequest | { faceId: number, clear: true }): Promise<{ edits: ModelEdit[] } | { error: string }>
}

export interface CamToolOutput {
  data: Record<string, unknown>
  imagePngBase64?: string
  /** More PNG images after `imagePngBase64` (e.g. one per simulated setup, [R123]). */
  extraImagesPngBase64?: string[]
  isError?: boolean
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const rVec = (v: [number, number, number]) => [r3(v[0]), r3(v[1]), r3(v[2])];

function formatBounds(b: { min: [number, number, number], max: [number, number, number] }) {
  return {
    minMm: rVec(b.min),
    maxMm: rVec(b.max),
    sizeMm: [r3(b.max[0] - b.min[0]), r3(b.max[1] - b.min[1]), r3(b.max[2] - b.min[2])],
  };
}

function summarizeFace(face: StepFace, includeTopology: boolean) {
  const out: Record<string, unknown> = {
    id: face.id,
    partIndex: face.meshIndex,
    partName: face.meshName,
    surfaceType: face.surfaceType,
    areaMm2: r2(face.area),
    centroidMm: rVec(face.centroid),
    bounds: formatBounds(face.bounds),
  };
  if (face.normal) {
    out.normal = rVec(face.normal);
    out.normalAxis = describeNormal(face.normal);
  }
  if (face.surfaceType == 'cylindrical' && face.radius != undefined && face.axis && face.center) {
    out.radiusMm = r3(face.radius);
    out.diameterMm = r3(face.radius * 2);
    out.axis = rVec(face.axis);
    out.axisLabel = describeNormal(face.axis);
    out.centerMm = rVec(face.center);
  }
  if (includeTopology) {
    out.edgeIds = face.edgeIds;
    out.adjacentFaceIds = face.adjacentFaceIds;
    out.triangleCount = face.triangleCount;
  } else {
    out.edgeIds = face.edgeIds;
  }
  return out;
}

function summarizeEdge(edge: StepEdge, includeBounds: boolean) {
  const out: Record<string, unknown> = {
    id: edge.id,
    partIndex: edge.meshIndex,
    partName: edge.meshName,
    kind: edge.kind,
    closed: edge.closed,
    lengthMm: r3(edge.length),
    faceIds: edge.faceIds,
    startMm: rVec(edge.start),
    endMm: rVec(edge.end),
  };
  if (edge.direction) {
    out.direction = rVec(edge.direction);
    out.directionAxis = describeNormal(edge.direction);
  }
  if (edge.kind == 'circular' && edge.radius != undefined && edge.center && edge.axis) {
    out.radiusMm = r3(edge.radius);
    out.diameterMm = r3(edge.radius * 2);
    out.centerMm = rVec(edge.center);
    out.axis = rVec(edge.axis);
    out.axisLabel = describeNormal(edge.axis);
  }
  if (includeBounds) {
    out.bounds = formatBounds(edge.bounds);
  }
  return out;
}

/** The fields of one plan operation, shared by set_plan, add_operation and update_operation. */
function operationProperties(): Record<string, unknown> {
  return {
    name: {type: 'string', description: 'Short operation name, e.g. "Face top", "Rough pocket", "Drill 4x M5 holes".'},
    type: {type: 'string', enum: OPERATION_TYPES.map(o => o.value), description: 'Operation type.'},
    setup: {type: 'string', description: 'Name of the setup this operation is machined in (see get_setups), e.g. "Setup 2". Required for new operations when the plan has more than one setup.'},
    toolNumber: {type: 'integer', description: 'A USED global tool-table slot (see get_tool_table); its cutting geometry is stored as a model tool and matched dynamically to the global tool table.'},
    toolDescription: {type: 'string', description: 'A model tool description like "6mm ball 2FL" or "3mm drill" (matched geometrically against the global tool table, or flagged missing if no global tool matches). Use instead of toolNumber.'},
    toolType: {type: 'string', enum: CAM_TOOL_TYPE_VALUES, description: 'Optional standard cutter type (FLAT, BALL, BULL, DRILL, CHAMFER, etc.) for model tools.'},
    toolDiameterMm: {type: 'number', description: 'Optional explicit cutter diameter in mm (> 0), if not parseable from the tool name.'},
    toolFluteLengthMm: {type: 'number', description: 'Optional cutter flute height / Woodruff thickness in mm (> 0), e.g. 4 for a "12mm woodruff 4mm" cutter.'},
    toolShankDiameterMm: {type: 'number', description: 'Optional shank diameter in mm (> 0) for narrow-neck / Woodruff cutters (default min(D/2, 8)).'},
    toolCornerRadiusMm: {type: 'number', description: 'Optional corner radius in mm (>= 0) for bullnose endmills.'},
    toolFlutes: {type: 'integer', description: 'Optional flute count (1-32).'},
    toolTipAngleDeg: {type: 'number', description: 'Optional included tip angle in degrees (1-179) for drills, chamfers, and V-bits.'},
    toolTaperAngleDeg: {type: 'number', description: 'Optional side taper angle per side in degrees (0-89) for tapered endmills.'},
    faceIds: {type: 'array', items: {type: 'integer'}, description: '1-based B-rep face ids this operation machines (for face, pass horizontal top planar face(s) or omit/leave empty to face the whole stock top down to model top; for pockets/adaptive inside, pass the horizontal floor face(s) or vertical wall faces for through-pockets without a floor; for adaptive outside, pass a top/boss face or outer walls; for edge-driven contours, put the contour loop in edgeIds and depth in depthMm, using any lower floor face only as a depth reference; for drill/spot_drill/bore, pass the cylindrical hole wall face(s)).'},
    edgeIds: {type: 'array', items: {type: 'integer'}, description: '1-based B-rep edge ids this operation machines (e.g. a contour edge loop, closed pocket/adaptive rim loop when no faces are selected, chamfered edges, circular hole-rim edges for drill/spot_drill/bore, or undercut slot edges).'},
    side: {type: 'string', enum: [...CONTOUR_SIDES], description: 'Cut side: for contour defaults to outside; for adaptive defaults to inside (pocket clearing) or outside (rough around a boss/perimeter from stock boundary).'},
    cutDirection: {type: 'string', enum: [...CUT_DIRECTIONS], description: 'Cut direction: climb (default), conventional, or both (adaptive only: bidirectional/mixed roughing with a climb final profile pass; faster in wood, plastics, and aluminum).'},
    entryPoint: {type: 'array', items: {type: 'number'}, description: 'Optional clear [x, y] plunge/retract coordinate in work mm for undercut/Woodruff slots.'},
    entryFaceId: {type: 'integer', description: 'Optional 1-based face ID of an open bore/pocket where a Woodruff/undercut cutter can plunge and retract safely.'},
    depthMm: {type: 'number', description: 'Total depth of cut in mm.'},
    stepdownMm: {type: 'number', description: 'Axial depth per pass in mm.'},
    stepoverPercent: {type: 'number', description: 'Radial stepover as % of tool diameter (1-100; adaptive clearing typically uses 10-25%, default 20%).'},
    stockToLeaveMm: {type: 'number', description: 'Stock left for a later finishing operation, mm (axial above final Z for face; radial on walls for pocket/adaptive/contour/slot/bore).'},
    toleranceMm: {type: 'number', description: 'Optional verification tolerance in mm (0.001-5, default 0.02) for the gouge and leftover checks of simulate_operations.'},
    chamferWidthMm: {type: 'number', description: 'Chamfer operations: chamfer width in mm (0.01-100) measured on the top face from the sharp edge. Required for chamfering sharp edges; omit when targeting a chamfer face modelled in the part (its width is used).'},
    extraDepthMm: {type: 'number', description: 'Chamfer operations: how far the chamfer tool tip goes below the chamfer, mm (0-10, default 0.1) so the point does not rub.'},
    peckDepthMm: {type: 'number', description: 'Drill operations: peck increment in mm (0.05-1000) for chip-breaking peck drilling; omit for a single plunge.'},
    startZ: {type: 'number', description: 'Drill/spot drill operations: work Z in mm where plunging/pecking starts, overriding the automatic start (the top of each hole, i.e. the highest point of its targeted faces or rim, or the setup\'s starting stock over the hole when that is lower). Omit normally; set it only when the automatic start is wrong, e.g. to start higher over material the model does not show, or lower when an earlier operation already removed material above the hole. Must be above the hole bottom. Starting below the material means the first peck (or plunge) cuts from the material top, deeper than peckDepthMm. Pass null to clear.'},
    threadPitchMm: {type: 'number', description: 'Thread mill operations: thread pitch in mm (0.1-25, e.g. 1.25 for M8x1.25). Required for thread_mill.'},
    threadMajorDiameterMm: {type: 'number', description: 'Thread mill operations: nominal major diameter in mm (0.5-500, e.g. 8 for M8 in a Ø6.8 tap-drill hole); defaults to cylinder diameter when omitted.'},
    threadHand: {type: 'string', enum: ['right', 'left'], description: 'Thread mill operations: right-hand (default) or left-hand thread.'},
    threadDirection: {type: 'string', enum: ['bottom_up', 'top_down'], description: 'Thread mill operations: bottom_up (default, climb for internal RH) or top_down.'},
    surfaceAngleDeg: {type: 'number', description: '3D surface operations: parallel raster angle in degrees (-360 to 360); auto-aligned to longest axis when omitted.'},
    keepToolDown: {type: 'boolean', description: 'Face/pocket/contour/adaptive/engrave/surface_3d: stay at depth between passes and Z levels when the link move is collision-free (default true, fewer retracts). false retracts to the safe height after every pass.'},
    restMachining: {type: 'boolean', description: 'Same-setup rest machining (in-process stock tracking): default true — adaptive, pocket and face automatically skip material and Z levels already removed by earlier operations in the same setup (and contour skips fully cleared upper Z levels while always keeping its final continuous wall pass). Set false to machine the full target ignoring prior operations.'},
    cornerPeel: {type: 'boolean', description: 'Undercut slot operations only (default false): morphologically round concave corners on main radial passes and peel each remaining concave corner locally at constant engagement to reduce corner load spikes. Leave false for smooth concentric arcs.'},
    finishPass: {type: 'boolean', description: 'Adaptive operations only (default true): run the final perimeter finishing profile around the clearing region. Set false when a separate contour finishes the walls, or to avoid a loop around walls that need no finishing.'},
    feedOptimize: {type: 'boolean', description: 'Load-based feed optimization (default false; only when the user asks): keeps the toolpath but splits cutting moves into ≤1 mm segments, estimates each segment\'s spindle power from a stock simulation and slows heavy segments to the target power (F × clamp(target / P, min, max)). Smooths load spikes (chatter, ringing) at the cost of cycle time; the load chart shows the optimized feeds.'},
    feedOptTarget: {type: 'string', enum: ['median', 'p75'], description: 'Feed optimization target: the operation\'s time-weighted median or 75th-percentile (default) segment power.'},
    feedOptTargetW: {type: 'number', description: 'Feed optimization target power in watts (0.1-100000); overrides feedOptTarget.'},
    feedOptMinPercent: {type: 'number', description: 'Feed optimization: lowest feed as % of the programmed feed (5-100, default 50).'},
    feedOptMaxPercent: {type: 'number', description: 'Feed optimization: highest feed as % (100-300, default 100 = reduce only). Above 100 also speeds up lightly loaded segments — only when the user explicitly opts in.'},
    spindleRpm: {type: 'number', description: 'Suggested spindle speed.'},
    feedMmPerMin: {type: 'number', description: 'Suggested cutting feed in mm/min.'},
    notes: {type: 'string', description: 'Anything else worth knowing (strategy, cautions).'},
  };
}

function planToolDeclarations(): CamToolDeclaration[] {
  const op = operationProperties();
  return [
    {
      type: 'function',
      name: 'get_plan',
      description: 'Return the current machining plan: name, material, the shared stock (settings and resolved size), notes, setups, the selected setup (activeSetup), the operations grouped by setup in machining order (id, position = op number within its setup, type, setup, tool, targets, parameters) and the tools required (flagging tools the table lacks). Op numbers restart at 1 in every setup: "op 2" means op 2 of the selected setup unless another setup is named.',
      parameters: {type: 'object', properties: {}},
    },
    {
      type: 'function',
      name: 'set_plan',
      description: 'Replace the whole machining plan in one call (all or nothing). Use this to create a plan: operations in machining order, each with a type, a tool (toolNumber for a used tool-table slot, else toolDescription), the faces/edges it machines, and suggested parameters. Plans only: no toolpaths or G-code are produced.',
      parameters: {
        type: 'object',
        properties: {
          name: {type: 'string', description: 'Plan name, e.g. "Bracket - op 1".'},
          material: {type: 'string', description: 'Workpiece material, e.g. "6061 aluminium".'},
          stockNote: {type: 'string', description: 'Free-text stock note, e.g. "6061-T6 saw-cut bar" (shape and size are set with set_stock).'},
          notes: {type: 'string', description: 'Plan-level notes (workholding, assumptions).'},
          operations: {type: 'array', items: {type: 'object', properties: op, required: ['type']}},
        },
        required: ['operations'],
      },
    },
    {
      type: 'function',
      name: 'update_plan_info',
      description: 'Change the plan name, material, stock note or notes (the stock shape and size are set with set_stock).',
      parameters: {
        type: 'object',
        properties: {
          name: {type: 'string'}, material: {type: 'string'}, stockNote: {type: 'string'}, notes: {type: 'string'},
        },
      },
    },
    {
      type: 'function',
      name: 'add_operation',
      description: 'Add one operation to the plan, at an optional 1-based position within its setup (default: the end of that setup). Name its setup (required when the plan has more than one setup).',
      parameters: {
        type: 'object',
        properties: {...op, position: {type: 'integer', description: '1-based op number within the operation\'s setup.'}},
        required: ['type'],
      },
    },
    {
      type: 'function',
      name: 'update_operation',
      description: 'Change fields of an existing operation (by its id from get_plan); fields left out keep their values.',
      parameters: {
        type: 'object',
        properties: {id: {type: 'integer', description: 'Operation id (not its position).'}, ...op},
        required: ['id'],
      },
    },
    {
      type: 'function',
      name: 'remove_operation',
      description: 'Remove an operation from the plan by its id.',
      parameters: {type: 'object', properties: {id: {type: 'integer'}}, required: ['id']},
    },
    {
      type: 'function',
      name: 'move_operation',
      description: 'Move an operation (by id) to a new 1-based position (op number) within its own setup. It never moves an operation to another setup (use update_operation setup for that).',
      parameters: {
        type: 'object',
        properties: {
          id: {type: 'integer', description: 'Operation id (not its number).'},
          position: {type: 'integer', description: '1-based op number within the operation\'s setup.'},
          setup: {type: 'string', description: 'Optional: the setup the operation is in (a different setup is refused).'},
        },
        required: ['id', 'position'],
      },
    },
  ];
}

function setupToolDeclarations(): CamToolDeclaration[] {
  return [
    {
      type: 'function',
      name: 'set_stock',
      description: 'Set the one stock all setups share (no confirmation required), in model coordinates: a box aligned with the model axes, or a cylinder/tube along a model axis. Every setup turns this same stock into its own orientation. Fields left out keep their values; giving a size switches to fixed mode. Changing the stock invalidates every setup\'s verification and simulation results.',
      parameters: {
        type: 'object',
        properties: {
          shape: {type: 'string', enum: [...STOCK_SHAPES], description: 'box, cylinder, or tube.'},
          mode: {type: 'string', enum: [...STOCK_MODES], description: 'auto (model bounding box, or enclosing circle for round stock, plus margins) or fixed sizes.'},
          axis: {type: 'string', enum: ['X', 'Y', 'Z', ...UP_AXES], description: 'Model direction of the stock top: height (and the axis of cylinder/tube stock) runs along it; usually Setup 1\'s up axis. Default +Z.'},
          marginSideMm: {type: 'number', description: 'Side/radial margin in mm (>= 0).'},
          marginTopMm: {type: 'number', description: 'Margin above the model along axis, mm (>= 0); also positions a fixed size.'},
          marginBottomMm: {type: 'number', description: 'Margin below the model along axis, mm (>= 0, auto mode).'},
          lengthMm: {type: 'number', description: 'Fixed box size across the axis in mm (> 0): along model X for axis Z or Y, along model Z for axis X.'},
          widthMm: {type: 'number', description: 'Fixed box size across the axis in mm (> 0): along model Y for axis Z or X, along model Z for axis Y.'},
          diameterMm: {type: 'number', description: 'Fixed cylinder or tube outer diameter in mm (> 0).'},
          innerDiameterMm: {type: 'number', description: 'Fixed tube bore diameter in mm (> 0, smaller than the outer diameter).'},
          heightMm: {type: 'number', description: 'Fixed height along axis in mm (> 0).'},
        },
      },
    },
    {
      type: 'function',
      name: 'get_setups',
      description: 'Return the shared stock and all machining setups (up axis or face, rotation, tilt, work origin, the shared stock as placed in the setup and its bounds and the model bounds in work coordinates, origin references and probing steps, workholding) and which setup is active.',
      parameters: {type: 'object', properties: {}},
    },
    {
      type: 'function',
      name: 'set_setup',
      description: 'Create or update a machining setup by name (no confirmation required): how the shared stock (set_stock) is turned and zeroed on the machine. At most 6 setups; every setup\'s program runs in work offset G54, which the operator zeroes again for each setup. Specify upAxis (+Z/-Z/+X/-X/+Y/-Y) or upFaceId (a planar face whose outward normal becomes +Z and whose plane becomes Z0), rotationDeg (0/90/180/270), optional tiltAxis/tiltDeg (part clamped at an angle, e.g. on a sine plate), optionally originXY/originZ, and holding (how the part is clamped: vise jaws on two opposite faces, or another method). Takes no stock parameters (use set_stock).',
      parameters: {
        type: 'object',
        properties: {
          name: {type: 'string', description: 'Setup name, e.g. "Setup 1" or "Setup 2".'},
          upAxis: {type: 'string', enum: [...UP_AXES], description: 'Model axis pointing up (+Z). Mutually exclusive with upFaceId.'},
          upFaceId: {type: 'integer', description: '1-based planar face ID whose outward normal becomes +Z and whose plane becomes Z0. Mutually exclusive with upAxis.'},
          rotationDeg: {type: 'integer', enum: [...ROTATION_DEGS], description: 'Rotation about the up axis in degrees.'},
          tiltAxis: {type: 'string', enum: [...TILT_AXES], description: 'Axis of the setup frame (after up and rotation) the part is tilted about in the vise: X or Y. Required with a non-zero tiltDeg unless the setup already has a tilt axis.'},
          tiltDeg: {type: 'number', description: `Free tilt in degrees (-${MAX_TILT_DEG} to ${MAX_TILT_DEG}, decimals allowed, 0 = no tilt): the part is turned by this angle about tiltAxis (right-hand rule), as when clamped on a sine plate or angle vise. Use it when angled faces or holes (e.g. an end face slanted 10° with holes parallel to it) should become vertical or horizontal so a normal contour/drill/bore/pocket cuts them. A direction (x, y, z) of the untilted setup frame becomes, for Y: (x·cos + z·sin, y, −x·sin + z·cos); for X: (x, y·cos − z·sin, y·sin + z·cos); e.g. a hole axis (−sin 10°, 0, cos 10°) becomes +Z with tiltAxis Y, tiltDeg 10. The shared stock is turned with the part (its bounding box sets the stock-box origins). The G-code has no G68: the tilt is in the toolpath, and the operator must clamp the part at the same angle.`},
          originXY: {type: 'string', enum: [...ORIGIN_XY_OPTIONS], description: 'Optional XY origin on the placed stock\'s bounding box (as set_origin xy).'},
          originZ: {type: 'string', enum: [...ORIGIN_Z_OPTIONS], description: 'Optional Z0 plane (as set_origin z).'},
          holding: {
            type: 'object',
            description: 'How the part is held in this setup ({kind: "none"} clears it). Vise: {kind: "vise", fixture, clampFaces: [a, b], jawHeightMm, optional jawOffsetMm}: fixture is a vise from list_fixtures (id or name; the old preset "kurt-4" / "kurt-6" picks the library entry with that id, "custom" or no fixture means plain jaw blocks sized by optional jawWidthMm / jawDepthMm); clampFaces are two opposite planar faces the jaws grip, each a model face id or a side of the placed stock in this setup (stock:+X, stock:-X, stock:+Y, stock:-Y); their normals must be horizontal in this setup and opposite within 1 degree, facing away from each other, and their span must fit the vise\'s maxOpeningMm; jawHeightMm is the gripped height above the bottom of the setup\'s stock (> 0 and below the part\'s height in this setup); jawOffsetMm shifts the part laterally along the jaws (positive toward +X for ±Y jaws / +Y for ±X jaws, letting that end overhang the vise jaws to clear side contours or slanted cuts). Chuck: {kind: "chuck", fixture, jawHeightMm, optional gripDiameterMm, angleOffsetDeg}: fixture is a chuck from list_fixtures (3-jaw for round/tube stock or 4-jaw for round or square/rectangular stock; without fixture, jawCount and chuckDiameterMm pick the matching chuck); the grip diameter must be smaller than the chuck body diameter. Below the jaw top the jaws (and chuck body below the stock bottom) are keep-out: an operation whose toolpath or tool holder enters them is refused. Other: {kind: "other", note} (e.g. "double-sided tape", "soft jaws", "fixture plate with 2 M6 screws").',
            properties: {
              kind: {type: 'string', enum: ['vise', 'chuck', 'other', 'none']},
              fixture: {type: 'string', description: 'For kind "vise" or "chuck": a library fixture id or name from list_fixtures, e.g. "kurt-4" or "3-jaw 100mm".'},
              preset: {type: 'string', enum: ['kurt-4', 'kurt-6', 'custom'], description: 'Deprecated, for kind "vise" without fixture: library vise kurt-4 / kurt-6, or custom jaw blocks.'},
              clampFaces: {type: 'array', items: {type: 'string'}, description: 'For kind "vise": exactly two face ids (e.g. "3") or stock sides (stock:+X, stock:-X, stock:+Y, stock:-Y).'},
              jawCount: {type: 'integer', enum: [3, 4], description: 'For kind "chuck" without fixture: 3-jaw or 4-jaw chuck.'},
              chuckDiameterMm: {type: 'number', description: 'For kind "chuck" without fixture: outer chuck body diameter in mm (default 100).'},
              jawHeightMm: {type: 'number', description: 'Jaw height gripping the part, mm, from the bottom of the setup\'s stock.'},
              jawWidthMm: {type: 'number', description: 'Only for custom vise jaw blocks (or a chuck without fixture): jaw width, mm.'},
              jawDepthMm: {type: 'number', description: 'Only for custom vise jaw blocks (or a chuck without fixture): jaw thickness / radial depth, mm.'},
              jawOffsetMm: {type: 'number', description: 'For kind "vise" (requires a library vise or jawWidthMm): part shift along the vise jaws in mm (0 = centered; positive shifts the part toward +X for ±Y jaws or +Y for ±X jaws so that end can overhang the vise jaws to clear side contours or slanted cuts; negative shifts toward -X/-Y).'},
              gripDiameterMm: {type: 'number', description: 'For kind "chuck": optional gripped diameter in mm (defaults to placed stock diameter or XY span).'},
              angleOffsetDeg: {type: 'number', description: 'For kind "chuck": optional angular rotation of jaw #1 from +X in degrees (default 0).'},
              note: {type: 'string', description: 'For kind "other": how the part is held.'},
            },
          },
        },
        required: ['name'],
      },
    },
    {
      type: 'function',
      name: 'set_origin',
      description: 'Set the work coordinate origin (X0 Y0 Z0) of a setup. Box stock allows any corner (front-left, front-right, back-left, back-right), any edge centre (back, front, left, right: the middle of that stock side) or centre; cylinder and tube stock allow centre only. Z0 is stock-top, model-top or stock-bottom (unless up is a face, which fixes Z0 to that face). '
          + 'Origin references (refs) instead tie X0/Y0/Z0 to model features the operator can probe: use them for the second and later setups, referencing faces and holes an earlier setup has already machined (the raw stock is gone by then). '
          + 'A planar face (any angle, also tilted) fixes 1 axis along its normal; a hole/boss (cylindrical faceId) or circular edge fixes the 2 axes across its axis (e.g. X0 Y0 = hole centre); a straight edge fixes 2, a vertex (edgeId + vertex) 3. Axes without a reference keep xy/z. '
          + 'Prefer large flat faces and accurate (reamed, bored or finished) holes; avoid sharp edges and vertices (they cannot be probed directly; the operator must touch both faces instead). References must be at least 20 degrees from parallel to each other and to the axis they fix. '
          + 'Always give a short reason and explain the choice in your reply. The result lists the probing steps.',
      parameters: {
        type: 'object',
        properties: {
          setup: {type: 'string', description: 'Setup name (default: active setup).'},
          xy: {type: 'string', enum: [...ORIGIN_XY_OPTIONS], description: 'XY origin on the stock (corners and edge centres only for box stock; centre for box, cylinder, or tube).'},
          z: {type: 'string', enum: [...ORIGIN_Z_OPTIONS], description: 'Z0 reference plane (not allowed when up is a planar face).'},
          refs: {
            type: 'array',
            description: 'Origin references (replaces any previous ones). Each fixes the listed work axes, at most once per axis.',
            items: {
              type: 'object',
              properties: {
                axes: {type: 'string', description: 'Work axes this feature fixes: "X", "Y", "Z", "XY", "XZ", "YZ" or "XYZ" (a plane fixes 1, a hole/edge 2, a vertex 3).'},
                faceId: {type: 'integer', description: '1-based planar face (fixes 1 axis) or cylindrical hole/boss face (fixes 2 axes).'},
                edgeId: {type: 'integer', description: '1-based straight or circular edge (2 axes), or the edge whose end is the vertex.'},
                vertex: {type: 'string', enum: ['start', 'end'], description: 'With edgeId: use that end of the edge as a vertex (3 axes).'},
              },
              required: ['axes'],
            },
          },
          offsetMm: {
            type: 'object',
            description: 'Optional offset of X0 Y0 Z0 from the references\' intersection, along the work axes, in mm (e.g. {"z": -1}).',
            properties: {x: {type: 'number'}, y: {type: 'number'}, z: {type: 'number'}},
          },
          reason: {type: 'string', description: 'Why these references (shown to the operator), e.g. "Ø6 H7 hole and top face finished in Setup 1".'},
          clearRefs: {type: 'boolean', description: 'true removes the origin references (back to xy/z on the stock).'},
        },
      },
    },
    {
      type: 'function',
      name: 'remove_setup',
      description: 'Remove a setup by name. Refused if it is the last setup or if any operation uses it.',
      parameters: {
        type: 'object',
        properties: {name: {type: 'string', description: 'Setup name to remove.'}},
        required: ['name'],
      },
    },
  ];
}

export const CAM_TOOL_DECLARATIONS: CamToolDeclaration[] = [
  {
    type: 'function',
    name: 'get_model_summary',
    description:
        'Return the loaded STEP model file name, source, overall dimensions and bounds in mm, part list (with visibility, face/edge/triangle counts), total faces/edges, and currently selected face/edge IDs.',
    parameters: {type: 'object', properties: {}},
  },
  {
    type: 'function',
    name: 'list_faces',
    description:
        'List or filter 1-based B-rep faces of the loaded STEP model. Use filters to find top/bottom/side faces, cylindrical holes/fillets, or faces at specific Z heights or areas.',
    parameters: {
      type: 'object',
      properties: {
        partIndex: {type: 'integer', description: 'Optional 0-based part index to filter by.'},
        surfaceType: {
          type: 'string',
          enum: ['planar', 'cylindrical', 'curved'],
          description: 'Filter by face surface classification.',
        },
        normalAxis: {
          type: 'string',
          enum: ['+X', '-X', '+Y', '-Y', '+Z', '-Z'],
          description: 'Filter planar faces whose outward normal aligns with this axis (e.g. "+Z" for upward faces).',
        },
        minZ: {type: 'number', description: 'Minimum face Z bound in mm.'},
        maxZ: {type: 'number', description: 'Maximum face Z bound in mm.'},
        minArea: {type: 'number', description: 'Minimum face area in mm².'},
        maxArea: {type: 'number', description: 'Maximum face area in mm².'},
        limit: {type: 'integer', description: 'Maximum faces to return (default 50, max 200).'},
      },
    },
  },
  {
    type: 'function',
    name: 'get_face_details',
    description:
        'Return full geometry and topology (surface type, normal or cylinder radius/axis/center, area, centroid, bounds, bounding edge IDs, adjacent face IDs) for specific 1-based face IDs.',
    parameters: {
      type: 'object',
      properties: {
        faceIds: {
          type: 'array',
          items: {type: 'integer'},
          description: '1-based face IDs to inspect.',
        },
      },
      required: ['faceIds'],
    },
  },
  {
    type: 'function',
    name: 'list_edges',
    description:
        'List or filter 1-based B-rep edges of the loaded STEP model. Use filters to find straight edges, circular arcs/holes, closed loops, edges bordering a face, or edges at a Z level.',
    parameters: {
      type: 'object',
      properties: {
        partIndex: {type: 'integer', description: 'Optional 0-based part index.'},
        kind: {
          type: 'string',
          enum: ['straight', 'circular', 'curved'],
          description: 'Filter by edge geometry kind.',
        },
        closed: {type: 'boolean', description: 'Filter by whether the edge is a closed loop (e.g. hole rim).'},
        faceId: {type: 'integer', description: 'Only return edges incident to this 1-based face ID.'},
        minLength: {type: 'number', description: 'Minimum edge length in mm.'},
        maxLength: {type: 'number', description: 'Maximum edge length in mm.'},
        minRadius: {type: 'number', description: 'Minimum radius in mm (circular edges only).'},
        maxRadius: {type: 'number', description: 'Maximum radius in mm (circular edges only).'},
        zLevel: {type: 'number', description: 'Only return edges lying within 0.05 mm of this Z elevation (mm).'},
        limit: {type: 'integer', description: 'Maximum edges to return (default 50, max 200).'},
      },
    },
  },
  {
    type: 'function',
    name: 'get_edge_details',
    description:
        'Return full geometry (kind, closed, length, direction or circle center/radius/diameter/axis, start/end points, bounds, incident face IDs) for specific 1-based edge IDs.',
    parameters: {
      type: 'object',
      properties: {
        edgeIds: {
          type: 'array',
          items: {type: 'integer'},
          description: '1-based edge IDs to inspect.',
        },
      },
      required: ['edgeIds'],
    },
  },
  {
    type: 'function',
    name: 'measure_distance',
    description:
        'Measure minimum distance, center-to-center distance, ΔX/ΔY/ΔZ offset (mm), and normal/axis angle (degrees) between any two entities (face, edge, or 3D point in mm).',
    parameters: {
      type: 'object',
      properties: {
        fromKind: {type: 'string', enum: ['face', 'edge', 'point'], description: 'Kind of the first entity.'},
        fromId: {type: 'integer', description: '1-based face or edge ID when fromKind is face or edge.'},
        fromPoint: {
          type: 'array',
          items: {type: 'number'},
          description: '[x, y, z] in mm when fromKind is point.',
        },
        toKind: {type: 'string', enum: ['face', 'edge', 'point'], description: 'Kind of the second entity.'},
        toId: {type: 'integer', description: '1-based face or edge ID when toKind is face or edge.'},
        toPoint: {
          type: 'array',
          items: {type: 'number'},
          description: '[x, y, z] in mm when toKind is point.',
        },
      },
      required: ['fromKind', 'toKind'],
    },
  },
  {
    type: 'function',
    name: 'get_machine_context',
    description:
        'Return current CNC controller context for CAM planning: display units (mm/in), work/machine position, active tool, and configured tool table entries (numbers, names, offsets, parsed diameters).',
    parameters: {type: 'object', properties: {}},
  },
  {
    type: 'function',
    name: 'get_tool_table',
    description:
        'Return the CNC tool table (T1-T15): name (null when empty), structured CAM geometry from tools.json (falling back to name parsing: type, diameterMm, fluteLengthMm, shankDiameterMm, cornerRadiusMm, flutes, tipAngleDeg, taperAngleDeg, material, stickoutMm, holderId, holderName, holderMaxDiameterMm), length offset relative to T1 (mm), measured flag, active flag, and emptySlots.',
    parameters: {type: 'object', properties: {}},
  },
  {
    type: 'function',
    name: 'list_tool_holders',
    description:
        'Return every tool holder in the user\'s editable holder library from tools.json (seeded with defaults such as ER11–ER32, TG100, Weldon and drill chucks, which the user may have edited or deleted) with id, name, style, spindle flange (CAT40/BT40/CAT30/BT30), maxDiameterMm, totalHeightMm, and bottom-up revolved segments (including the flange and gauge neck).',
    parameters: {type: 'object', properties: {}},
  },
  {
    type: 'function',
    name: 'list_fixtures',
    description:
        'Return the workholding fixture library from fixtures.json (seeded with Kurt 4" and Kurt 6" vises and 3-jaw / 4-jaw 100 mm chucks, which the user may have edited, renamed or deleted), sorted by name: id, name, kind (vise | chuck) and sizes in mm (vise: style, jawWidthMm, jawHeightMm = jaw plate height, jawThicknessMm, maxOpeningMm, bodyLengthMm, bodyWidthMm, bodyHeightMm, baseWidthMm, baseHeightMm; chuck: jawCount, bodyDiameterMm, bodyHeightMm, jawWidthMm, jawHeightMm and jawDepthMm when not Auto, jawSteps). Pass a fixture id or name as set_setup holding.fixture.',
    parameters: {type: 'object', properties: {}},
  },
  {
    type: 'function',
    name: 'suggest_feeds_speeds',
    description:
        'Compute spindle RPM, cut feed, plunge feed, stepdown, stepover %, and drill peck depth for a tool and operation from the machine cutting profile (rigidity, spindle power, max RPM/feed, plus any per-material overrides in Feeds & Speeds / machine.json) for the plan\'s workpiece material (or an explicit material override).',
    parameters: {
      type: 'object',
      properties: {
        toolNumber: {type: 'integer', description: 'Optional 1–15 slot in the global tool table.'},
        type: {type: 'string', description: 'Optional tool type (FLAT, BALL, BULL, FACE, DRILL, CHAMFER, V, WOODRUFF, THREAD_MILL, ...).'},
        diameterMm: {type: 'number', description: 'Tool diameter in mm (inferred from toolNumber when omitted).'},
        flutes: {type: 'integer', description: 'Flute count (inferred from toolNumber when omitted).'},
        fluteLengthMm: {type: 'number', description: 'Flute length in mm (caps axial stepdown).'},
        cutterMaterial: {type: 'string', description: 'Cutter material (Carbide, HSS, Cobalt).'},
        opType: {type: 'string', description: 'Operation type (adaptive, pocket, contour, face, slot, drill, spot_drill, chamfer, bore, thread_mill, surface_3d).'},
        material: {type: 'string', description: 'Workpiece material name (defaults to plan.material, or the first configured material).'},
      },
    },
  },
  {
    type: 'function',
    name: 'select_faces',
    description:
        'Select and highlight 1-based B-rep faces in cyan on the 3D viewport so the user can see them clearly.',
    parameters: {
      type: 'object',
      properties: {
        faceIds: {
          type: 'array',
          items: {type: 'integer'},
          description: '1-based face IDs to select (pass [] with mode="replace" to clear face selection).',
        },
        mode: {
          type: 'string',
          enum: ['replace', 'add', 'remove'],
          description: 'How to update the face selection (default "replace").',
        },
        focus: {
          type: 'boolean',
          description: 'If true, zoom/frame the camera onto the selected geometry.',
        },
      },
      required: ['faceIds'],
    },
  },
  {
    type: 'function',
    name: 'select_edges',
    description:
        'Select and highlight 1-based B-rep edges in bright orange on the 3D viewport so the user can see them clearly.',
    parameters: {
      type: 'object',
      properties: {
        edgeIds: {
          type: 'array',
          items: {type: 'integer'},
          description: '1-based edge IDs to select (pass [] with mode="replace" to clear edge selection).',
        },
        mode: {
          type: 'string',
          enum: ['replace', 'add', 'remove'],
          description: 'How to update the edge selection (default "replace").',
        },
        focus: {
          type: 'boolean',
          description: 'If true, zoom/frame the camera onto the selected geometry.',
        },
      },
      required: ['edgeIds'],
    },
  },
  {
    type: 'function',
    name: 'clear_selection',
    description: 'Clear all currently highlighted faces and edges in the 3D viewport.',
    parameters: {type: 'object', properties: {}},
  },
  {
    type: 'function',
    name: 'set_view',
    description:
        'Change the 3D viewport camera angle, display toggles (B-rep edges, XYZ axes), or per-part visibility.',
    parameters: {
      type: 'object',
      properties: {
        view: {
          type: 'string',
          enum: ['top', 'front', 'left', 'right', 'iso', 'fit', 'selection'],
          description: 'Optional camera preset ("selection" zooms to current selection).',
        },
        showEdges: {type: 'boolean', description: 'Optional toggle for B-rep boundary edge lines.'},
        showAxes: {type: 'boolean', description: 'Optional toggle for origin XYZ axes.'},
        partVisibility: {
          type: 'array',
          description: 'Optional visibility updates for specific 0-based part indices.',
          items: {
            type: 'object',
            properties: {
              partIndex: {type: 'integer'},
              visible: {type: 'boolean'},
            },
            required: ['partIndex', 'visible'],
          },
        },
      },
    },
  },
  {
    type: 'function',
    name: 'capture_viewport',
    description:
        'Capture a PNG image of the 3D STEP viewport so you can visually inspect the part, orientation, features, or highlights. Optionally captures from a preset angle without changing the user\'s on-screen camera.',
    parameters: {
      type: 'object',
      properties: {
        view: {
          type: 'string',
          enum: ['top', 'front', 'left', 'right', 'iso', 'fit', 'selection'],
          description: 'Optional camera angle to capture from (does not change the user\'s live viewport).',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'simulate_operations',
    description:
        'Verify machining operations: generates G-code for face/adaptive/contour/pocket/slot/chamfer/drill/spot_drill/bore/thread_mill/ream/engrave/surface_3d operations, validates it, simulates material removal on the setup stock, optionally checks the cutter against the CAD part for gouges, and returns per-operation results (status, moves, Z levels cut, cut bounds in work mm, cycle time, and a deviation verdict pass/leftover/gouge/unchecked with max gouge depth and leftover vs stock to leave on the operation\'s target faces), validator issues, removed/remaining stock volume and a PNG of the simulated stock. Read-only: never changes the machine, the plan or the user\'s view. Call it after creating or editing face, adaptive, contour, pocket, slot, chamfer, drill, spot_drill or bore operations.',
    parameters: {
      type: 'object',
      properties: {
        operationIds: {
          type: 'array',
          items: {type: 'integer'},
          description: 'Optional operation ids to simulate together (default: all face/adaptive/contour/pocket/slot/chamfer/drill/spot_drill/bore operations of the active setup). Operations of different setups are simulated per setup (at most 3 setups).',
        },
        view: {
          type: 'string',
          enum: ['iso', 'top', 'front', 'left', 'right'],
          description: 'Optional camera angle for the simulated-stock image (default iso).',
        },
        showToolpath: {type: 'boolean', description: 'Optional: draw the cutting toolpath lines on the image (default false).'},
        includeImage: {type: 'boolean', description: 'Optional: return a PNG of the simulated stock (default true).'},
        gougeCheck: {type: 'boolean', description: 'Optional: run the CAD deviation check (default true): gouges of the cutter into the whole part (max depth, volume, locations) and leftover material on each operation\'s target faces vs its stock to leave, with a per-operation verdict pass/leftover/gouge/unchecked.'},
      },
    },
  },  ...planToolDeclarations(),
  ...setupToolDeclarations(),
  {
    type: 'function',
    name: 'get_gcode',
    description:
        'Inspect the G-code that Post would generate for a setup (default: the selected setup) or for one of its operations, without loading, saving or uploading it. Returns a summary (line count; G0/G1/G2/G3/G38 move counts; M6 tool changes with tool numbers; Z min/max in work mm; feed range; spindle RPMs; estimated cycle time; arc count and min/max radius; chordRuns = runs of >= 5 short G1 XY chords lying on a circle, i.e. faceted arcs that are not G2/G3, with line range, chord count, radius and centre), the numbered program lines from fromLine (max 400 per call) and, for a whole setup, the line range of every operation. Use it to answer questions about the program (arcs vs chords, plunges, feeds, speeds, tool changes, Z depths, specific lines) instead of guessing. Read-only; works while a program runs.',
    parameters: {
      type: 'object',
      properties: {
        setup: {type: 'string', description: 'Optional setup name (default: the selected setup).'},
        operation: {type: 'integer', description: 'Optional op number within the setup (as the Plan tab numbers them, 1-based): limit the summary and lines to that operation.'},
        fromLine: {type: 'integer', description: 'Optional first program line to return (1-based, default: the first line of the program or operation).'},
        maxLines: {type: 'integer', description: 'Optional number of lines to return (default 200, max 400; 0 for the summary only).'},
      },
    },
  },
  {
    type: 'function',
    name: 'add_tool',
    description:
        'Propose adding a tool to an EMPTY slot of the CNC tool table (with optional structured geometry saved in tools.json). The user must tap Apply on a confirmation card before it is written. Never sets Z length offsets (they come from measuring on the Tools page).',
    parameters: {
      type: 'object',
      properties: {
        name: {type: 'string', description: 'Tool name, at most 31 characters, without , ; & #.'},
        number: {type: 'integer', description: 'Optional empty slot 1-15; default: the lowest empty slot.'},
        type: {type: 'string', enum: CAM_TOOL_TYPE_VALUES, description: 'Optional standard tool type (FLAT, BALL, BULL, WOODRUFF, DRILL, CHAMFER, etc.).'},
        diameterMm: {type: 'number', description: 'Optional cutting diameter in mm (> 0).'},
        fluteLengthMm: {type: 'number', description: 'Optional cutting / flute length (or Woodruff cutter thickness) in mm (> 0).'},
        shankDiameterMm: {type: 'number', description: 'Optional shank diameter in mm (> 0).'},
        cornerRadiusMm: {type: 'number', description: 'Optional corner radius in mm (>= 0, for bullnose endmills).'},
        flutes: {type: 'integer', description: 'Optional flute count (1-32).'},
        tipAngleDeg: {type: 'number', description: 'Optional included tip angle in degrees (1-179, for drills/chamfers/V-bits).'},
        taperAngleDeg: {type: 'number', description: 'Optional side taper angle per side in degrees (for tapered endmills).'},
        material: {type: 'string', description: 'Optional cutter material (e.g. Carbide, HSS, Cobalt).'},
        stickoutMm: {type: 'number', description: 'Optional tool stickout from tool tip to holder nose in mm (> 0, must be >= fluteLengthMm when both are set).'},
        holderId: {type: 'string', description: 'Optional tool holder ID from list_tool_holders (e.g. "er16", "er32", "weldon-3-8").'},
      },
      required: ['name'],
    },
  },
  {
    type: 'function',
    name: 'update_tool',
    description:
        'Propose updating structured geometry parameters (saved in tools.json) and/or renaming an EXISTING non-empty tool slot T1-T15. Preserves its measured Z length offset. The user must tap Apply on a confirmation card before it is written.',
    parameters: {
      type: 'object',
      properties: {
        number: {type: 'integer', description: 'Existing used tool slot 1-15.'},
        name: {type: 'string', description: 'Optional new tool name (<= 31 chars, without , ; & #).'},
        type: {type: 'string', enum: CAM_TOOL_TYPE_VALUES, description: 'Optional standard tool type.'},
        diameterMm: {type: 'number', description: 'Optional cutting diameter in mm (> 0).'},
        fluteLengthMm: {type: 'number', description: 'Optional flute length / Woodruff thickness in mm (> 0).'},
        shankDiameterMm: {type: 'number', description: 'Optional shank diameter in mm (> 0).'},
        cornerRadiusMm: {type: 'number', description: 'Optional corner radius in mm (>= 0).'},
        flutes: {type: 'integer', description: 'Optional flute count (1-32).'},
        tipAngleDeg: {type: 'number', description: 'Optional included tip angle in degrees (1-179).'},
        taperAngleDeg: {type: 'number', description: 'Optional side taper angle per side in degrees.'},
        material: {type: 'string', description: 'Optional cutter material (e.g. Carbide, HSS, Cobalt).'},
        stickoutMm: {type: 'number', description: 'Optional tool stickout from tool tip to holder nose in mm (> 0, must be >= fluteLengthMm when both are set).'},
        holderId: {type: 'string', description: 'Optional tool holder ID from list_tool_holders (e.g. "er16", "er32", "weldon-3-8").'},
      },
      required: ['number'],
    },
  },
  {
    type: 'function',
    name: 'get_model_edits',
    description:
        'List the model edits of the loaded STEP model (planar faces moved along their normal, holes/bosses with a new diameter): face id, kind, value in mm, the original diameter, and whether the edit is applied (with the reason when not).',
    parameters: {type: 'object', properties: {}},
  },
  {
    type: 'function',
    name: 'edit_model',
    description:
        `Edit the CAD model directly (e.g. "make this hole 6.6 mm", "raise this face 0.5 mm"): move ONE planar face along its outward normal by offsetMm (+ adds material, - removes; at most ${MAX_MOVE_MM} mm), or give ONE full hole or boss a new diameterMm. Split full cylinders (2+ coaxial half-cylinder faces forming a 360° hole or boss, typical of SolidWorks STEP exports) ARE directly editable — pass any face id of the split cylinder to resize the whole hole or boss together, including holes entering slanted planes or curved walls. One edit per face/cylinder; a new value replaces the edit, and clear: true (or offset 0 / the original diameter) removes it. Applied without confirmation; every face and edge keeps its id so the plan stays valid. The edit list is stored as a comment in the STEP file (the original geometry is kept, re-exporting from CAD drops the edits). Refused when a moved face's neighbours are not perpendicular (or tangent) or the edit would break through/merge into other geometry. Measure first (get_face_details) and tell the user what you changed.`,
    parameters: {
      type: 'object',
      properties: {
        faceId: {type: 'integer', description: '1-based face id (planar for offsetMm, any face of a full single or split cylinder for diameterMm).'},
        offsetMm: {type: 'number', description: 'Move a planar face along its outward normal by this many mm from its original position.'},
        diameterMm: {type: 'number', description: `New diameter of a full hole or boss (single or split) in mm (> 0, <= ${MAX_DIAMETER_MM}).`},
        clear: {type: 'boolean', description: 'true: remove the face\'s (or split cylinder\'s) edit.'},
      },
      required: ['faceId'],
    },
  },
];

/** Short live summary injected with every user message (never includes API keys or secrets). */
export function buildCamContextSummary(ctx: CamAgentContext): string {
  const inches = isInchMode();
  const unit = inches ? 'in' : 'mm';
  const lines: string[] = [`Display units: ${inches ? 'inches (G20)' : 'millimetres (G21)'}`];

  if (!ctx.model) {
    lines.push('Loaded STEP model: none');
    return lines.join('\n');
  }
  const m = ctx.model;
  const dx = formatStepLength(m.size[0], inches);
  const dy = formatStepLength(m.size[1], inches);
  const dz = formatStepLength(m.size[2], inches);
  lines.push(
      `Loaded STEP model: ${m.fileName} (${m.source == 'sd' ? `SD: ${m.sourcePath ?? m.fileName}` : m.source == 'dropbox' ? `Dropbox: ${m.sourcePath ?? m.fileName}` : 'Local'})`,
      `Size: ${dx} × ${dy} × ${dz} ${unit} (${r2(m.size[0])} × ${r2(m.size[1])} × ${r2(m.size[2])} mm)`,
      `Topology: ${m.parts.length} part(s), ${m.faces.length} face(s), ${m.edges.length} edge(s)`,
  );
  if (ctx.selectedFaceIds.length > 0) {
    const faceDesc = ctx.selectedFaceIds.slice(0, 8).map(id => {
      const f = m.faces[id - 1];
      if (!f) return `#${id}`;
      const detail = f.normal ? `planar ${describeNormal(f.normal)}`
          : f.surfaceType == 'cylindrical' && f.radius != undefined ? `cylindrical R=${formatStepLength(f.radius, inches)} ${unit}`
              : 'curved';
      return `Face #${id} (${detail}, ${formatStepArea(f.area, inches)})`;
    }).join(', ');
    const more = ctx.selectedFaceIds.length > 8 ? ` (+${ctx.selectedFaceIds.length - 8} more)` : '';
    lines.push(`Selected faces: ${faceDesc}${more}`);
  } else {
    lines.push('Selected faces: none');
  }
  const setups = ctx.plan.setups ?? [];
  if (setups.length > 0) {
    const activeName = ctx.activeSetupName ?? setups[0].name;
    const summary = setups.map(s =>
        `${s.name}${s.name == activeName ? ' [active]' : ''} (up ${describeOrientation(s)}, zero at ${ctx.model && s.originRefs ? evaluateSetup(s, ctx.model, ctx.plan.stock).zeroAt : describeOrigin(s, ctx.plan.stock.shape)}${s.holding ? `, ${describeHolding(s.holding)}` : ''})`,
    ).join('; ');
    lines.push(`Stock (shared by all setups): ${describeStock(ctx.plan.stock, ctx.model)}`);
    lines.push(`Setups: ${summary}`);
  }
  const activeName = ctx.activeSetupName ?? setups[0]?.name;
  const activeCount = ctx.plan.operations.filter(o => o.setup == activeName).length;
  lines.push(ctx.plan.operations.length > 0
      ? `Machining plan: "${ctx.plan.name || 'unnamed'}", ${ctx.plan.operations.length} operation(s)${setups.length > 1 ? `, ${activeCount} in the selected setup ${activeName} (op numbers are per setup)` : ''} (call get_plan for details)`
      : 'Machining plan: empty');
  // model edits ([R256])
  if (ctx.modelEdits?.edits.length) {
    const edits = ctx.modelEdits.edits.map(e => `${formatEditFaces(editFaceIds(ctx.model, e.faceId))} ${describeEdit(e, v => String(r3(v)), 'mm')}`
        + (ctx.modelEdits!.failed.some(f => f.faceId == e.faceId) ? ' (not applied)' : ''));
    lines.push(`Model edits: ${edits.join('; ')}`);
  }
  // references lost when the model changed, so the assistant can help set them again ([R248])
  const review = planReviewItems(ctx.plan);
  if (review.length > 0) {
    lines.push(`References to review (not found in the updated model): ${review.map(r => `${r.owner}: ${r.label}`).join('; ')}`);
  }
  if (ctx.selectedEdgeIds.length > 0) {
    const edgeList = ctx.selectedEdgeIds.slice(0, 10).map(id => `#${id}`).join(', ');
    const more = ctx.selectedEdgeIds.length > 10 ? ` (+${ctx.selectedEdgeIds.length - 10} more)` : '';
    lines.push(`Selected edges: ${edgeList}${more}`);
  } else {
    lines.push('Selected edges: none');
  }
  return lines.join('\n');
}

/** Human-readable chip label shown in the chat turn while/after the agent calls a tool. */
export function describeCamToolUsage(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'get_model_summary':
      return 'Inspected model summary';
    case 'list_faces': {
      const bits: string[] = [];
      if (typeof args.surfaceType == 'string') bits.push(args.surfaceType);
      if (typeof args.normalAxis == 'string') bits.push(args.normalAxis);
      return bits.length > 0 ? `Listed ${bits.join(' ')} faces` : 'Listed faces';
    }
    case 'get_face_details': {
      const ids = Array.isArray(args.faceIds) ? args.faceIds : [];
      return ids.length == 1 ? `Inspected Face #${ids[0]}` : `Inspected ${ids.length} faces`;
    }
    case 'list_edges': {
      const bits: string[] = [];
      if (typeof args.kind == 'string') bits.push(args.kind);
      if (typeof args.faceId == 'number') bits.push(`on Face #${args.faceId}`);
      return bits.length > 0 ? `Listed ${bits.join(' ')} edges` : 'Listed edges';
    }
    case 'get_edge_details': {
      const ids = Array.isArray(args.edgeIds) ? args.edgeIds : [];
      return ids.length == 1 ? `Inspected Edge #${ids[0]}` : `Inspected ${ids.length} edges`;
    }
    case 'measure_distance':
      return 'Measured distance';
    case 'get_machine_context':
      return 'Checked machine & tools';
    case 'get_tool_table':
      return 'Checked tool table';
    case 'list_tool_holders':
      return 'Checked tool holders';
    case 'list_fixtures':
      return 'Checked fixtures';
    case 'suggest_feeds_speeds':
      return 'Calculated feeds & speeds';
    case 'get_plan':
      return 'Read the plan';
    case 'set_plan': {
      const n = Array.isArray(args.operations) ? args.operations.length : 0;
      return `Wrote a plan (${n} ${n == 1 ? 'operation' : 'operations'})`;
    }
    case 'update_plan_info':
      return 'Updated plan info';
    case 'add_operation':
      return typeof args.name == 'string' ? `Added operation "${args.name}"` : 'Added an operation';
    case 'update_operation':
      return `Updated operation ${args.id ?? ''}`.trim();
    case 'remove_operation':
      return `Removed operation ${args.id ?? ''}`.trim();
    case 'move_operation':
      return `Moved operation ${args.id ?? ''}`.trim();
    case 'get_setups':
      return 'Checked setups';
    case 'set_stock':
      return 'Updated stock';
    case 'set_setup':
      return typeof args.name == 'string' ? `Updated setup "${args.name}"` : 'Updated setup';
    case 'set_origin':
      return Array.isArray(args.refs) ? 'Set origin references' : args.clearRefs === true ? 'Cleared origin references'
          : typeof args.xy == 'string' ? `Set origin (${args.xy})` : 'Updated work origin';
    case 'remove_setup':
      return typeof args.name == 'string' ? `Removed setup "${args.name}"` : 'Removed setup';
    case 'add_tool':
      return typeof args.number == 'number' ? `Proposed adding T${args.number}` : 'Proposed adding a tool';
    case 'update_tool':
      return typeof args.number == 'number' ? `Proposed updating T${args.number}` : 'Proposed updating a tool';
    case 'select_faces': {
      const ids = Array.isArray(args.faceIds) ? args.faceIds : [];
      if (ids.length == 0) return 'Cleared face selection';
      return ids.length == 1 ? `Selected Face #${ids[0]}` : `Selected ${ids.length} faces`;
    }
    case 'select_edges': {
      const ids = Array.isArray(args.edgeIds) ? args.edgeIds : [];
      if (ids.length == 0) return 'Cleared edge selection';
      return ids.length == 1 ? `Selected Edge #${ids[0]}` : `Selected ${ids.length} edges`;
    }
    case 'clear_selection':
      return 'Cleared selection';
    case 'set_view':
      return typeof args.view == 'string' ? `Set view (${args.view})` : 'Updated viewport';
    case 'capture_viewport':
      return 'Captured 3D viewport';
    case 'simulate_operations': {
      const n = Array.isArray(args.operationIds) ? args.operationIds.length : 0;
      return n == 0 ? 'Simulated operations' : `Simulated ${n} ${n == 1 ? 'operation' : 'operations'}`;
    }
    case 'get_gcode': {
      const where = typeof args.operation == 'number' ? ` of op ${args.operation}` : '';
      const setup = typeof args.setup == 'string' && args.setup ? ` (${args.setup})` : '';
      return `Read the G-code${where}${setup}`;
    }
    case 'get_model_edits':
      return 'Read model edits';
    case 'edit_model':
      return args.clear === true ? `Removed the edit of face #${args.faceId}`
          : typeof args.diameterMm == 'number' ? `Set face #${args.faceId} to \u00d8${args.diameterMm} mm`
              : `Moved face #${args.faceId} ${args.offsetMm} mm`;
    default:
      return `Called ${name}`;
  }
}

/**
 * Present-tense label for the live one-line agent status while a long-running tool runs ([R100],
 * [R123]); undefined when the chip label is used as is.
 */
export function describeCamToolActivity(name: string, args: Record<string, unknown>): string | undefined {
  if (name == 'get_gcode') {
    return 'Generating G-code';
  }
  if (name == 'simulate_operations') {
    const n = Array.isArray(args.operationIds) ? args.operationIds.length : 0;
    return n == 0 ? 'Simulating operations' : `Simulating ${n} ${n == 1 ? 'operation' : 'operations'}`;
  }
  if (name == 'edit_model') return `Editing face #${args.faceId}`;
  return undefined;
}

function parseIntList(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: number[] = [];
  for (const v of raw) {
    const n = typeof v == 'number' ? v : Number(v);
    if (!Number.isInteger(n)) return undefined;
    out.push(n);
  }
  return out;
}

function parseMeasureTarget(
    kindRaw: unknown,
    idRaw: unknown,
    pointRaw: unknown,
): MeasureTarget | { error: string } {
  if (kindRaw === 'face' || kindRaw === 'edge') {
    const id = typeof idRaw == 'number' ? idRaw : Number(idRaw);
    if (!Number.isInteger(id) || id < 1) {
      return {error: `Invalid ${kindRaw} ID "${String(idRaw)}". Provide a positive 1-based integer.`};
    }
    return {kind: kindRaw, id};
  }
  if (kindRaw == 'point') {
    if (!Array.isArray(pointRaw) || pointRaw.length != 3 || pointRaw.some(n => typeof n != 'number' || !isFinite(n))) {
      return {error: 'Invalid point coordinates. Provide [x, y, z] numbers in mm.'};
    }
    return {kind: 'point', point: [pointRaw[0], pointRaw[1], pointRaw[2]]};
  }
  return {error: `Invalid target kind "${String(kindRaw)}". Use "face", "edge", or "point".`};
}

/** Executes one CAM agent tool call against the live STEP model and viewport context. */
export function executeCamTool(
    name: string,
    args: Record<string, unknown>,
    ctx: CamAgentContext,
): CamToolOutput {
  const err = (message: string): CamToolOutput => ({data: {error: message}, isError: true});
  const requireModel = (): StepModel | undefined => ctx.model;

  switch (name) {
    case 'get_model_summary': {
      const m = requireModel();
      if (!m) {
        return {data: {loaded: false, message: 'No STEP model is currently loaded.'}};
      }
      return {
        data: {
          loaded: true,
          fileName: m.fileName,
          source: m.source,
          sourcePath: m.sourcePath ?? null,
          displayUnits: isInchMode() ? 'in' : 'mm',
          sizeMm: rVec(m.size),
          bounds: formatBounds(m.bounds),
          totalParts: m.parts.length,
          totalFaces: m.faces.length,
          totalEdges: m.edges.length,
          totalTriangles: m.triangleCount,
          parts: m.parts.map(p => ({
            partIndex: p.index,
            name: p.name,
            visible: ctx.partVisible[p.index] ?? true,
            faceCount: p.faces.length,
            edgeCount: p.edges.length,
            triangleCount: p.triangleCount,
            bounds: formatBounds(p.bounds),
          })),
          selectedFaceIds: [...ctx.selectedFaceIds],
          selectedEdgeIds: [...ctx.selectedEdgeIds],
          showEdges: ctx.showEdges,
          showAxes: ctx.showAxes,
        },
      };
    }

    case 'list_faces': {
      const m = requireModel();
      if (!m) return err('No STEP model is loaded.');
      let faces = m.faces;
      if (typeof args.partIndex == 'number') {
        faces = faces.filter(f => f.meshIndex == args.partIndex);
      }
      if (typeof args.surfaceType == 'string') {
        faces = faces.filter(f => f.surfaceType == args.surfaceType);
      }
      if (typeof args.normalAxis == 'string') {
        faces = faces.filter(f => f.normal != undefined && describeNormal(f.normal) == args.normalAxis);
      }
      if (typeof args.minZ == 'number') {
        const minZ = args.minZ;
        faces = faces.filter(f => f.bounds.max[2] >= minZ - 1e-3);
      }
      if (typeof args.maxZ == 'number') {
        const maxZ = args.maxZ;
        faces = faces.filter(f => f.bounds.min[2] <= maxZ + 1e-3);
      }
      if (typeof args.minArea == 'number') {
        faces = faces.filter(f => f.area >= (args.minArea as number));
      }
      if (typeof args.maxArea == 'number') {
        faces = faces.filter(f => f.area <= (args.maxArea as number));
      }
      const limit = Math.max(1, Math.min(200, typeof args.limit == 'number' ? Math.floor(args.limit) : 50));
      return {
        data: {
          totalMatching: faces.length,
          truncated: faces.length > limit,
          faces: faces.slice(0, limit).map(f => summarizeFace(f, false)),
        },
      };
    }

    case 'get_face_details': {
      const m = requireModel();
      if (!m) return err('No STEP model is loaded.');
      const ids = parseIntList(args.faceIds);
      if (!ids || ids.length == 0) {
        return err('Provide a non-empty array of integer faceIds.');
      }
      const missing = ids.filter(id => id < 1 || id > m.faces.length);
      if (missing.length > 0) {
        return err(`Face ID(s) out of range: ${missing.join(', ')} (model has ${m.faces.length} faces).`);
      }
      return {
        data: {
          faces: ids.map(id => summarizeFace(m.faces[id - 1], true)),
        },
      };
    }

    case 'list_edges': {
      const m = requireModel();
      if (!m) return err('No STEP model is loaded.');
      let edges = m.edges;
      if (typeof args.partIndex == 'number') {
        edges = edges.filter(e => e.meshIndex == args.partIndex);
      }
      if (typeof args.kind == 'string') {
        edges = edges.filter(e => e.kind == args.kind);
      }
      if (typeof args.closed == 'boolean') {
        edges = edges.filter(e => e.closed == args.closed);
      }
      if (typeof args.faceId == 'number') {
        edges = edges.filter(e => e.faceIds.includes(args.faceId as number));
      }
      if (typeof args.minLength == 'number') {
        edges = edges.filter(e => e.length >= (args.minLength as number));
      }
      if (typeof args.maxLength == 'number') {
        edges = edges.filter(e => e.length <= (args.maxLength as number));
      }
      if (typeof args.minRadius == 'number') {
        edges = edges.filter(e => e.radius != undefined && e.radius >= (args.minRadius as number));
      }
      if (typeof args.maxRadius == 'number') {
        edges = edges.filter(e => e.radius != undefined && e.radius <= (args.maxRadius as number));
      }
      if (typeof args.zLevel == 'number') {
        const z = args.zLevel as number;
        edges = edges.filter(e => Math.abs(e.bounds.min[2] - z) <= 0.05 && Math.abs(e.bounds.max[2] - z) <= 0.05);
      }
      const limit = Math.max(1, Math.min(200, typeof args.limit == 'number' ? Math.floor(args.limit) : 50));
      return {
        data: {
          totalMatching: edges.length,
          truncated: edges.length > limit,
          edges: edges.slice(0, limit).map(e => summarizeEdge(e, false)),
        },
      };
    }

    case 'get_edge_details': {
      const m = requireModel();
      if (!m) return err('No STEP model is loaded.');
      const ids = parseIntList(args.edgeIds);
      if (!ids || ids.length == 0) {
        return err('Provide a non-empty array of integer edgeIds.');
      }
      const missing = ids.filter(id => id < 1 || id > m.edges.length);
      if (missing.length > 0) {
        return err(`Edge ID(s) out of range: ${missing.join(', ')} (model has ${m.edges.length} edges).`);
      }
      return {
        data: {
          edges: ids.map(id => summarizeEdge(m.edges[id - 1], true)),
        },
      };
    }

    case 'measure_distance': {
      const m = requireModel();
      if (!m) return err('No STEP model is loaded.');
      const a = parseMeasureTarget(args.fromKind, args.fromId, args.fromPoint);
      if ('error' in a) return err(a.error);
      const b = parseMeasureTarget(args.toKind, args.toId, args.toPoint);
      if ('error' in b) return err(b.error);
      try {
        const res = measureEntities(m, a, b);
        return {
          data: {
            minDistanceMm: r3(res.minDistanceMm),
            centerDistanceMm: r3(res.centerDistanceMm),
            deltaMm: rVec(res.deltaMm),
            closestPointAMm: rVec(res.closestPointA),
            closestPointBMm: rVec(res.closestPointB),
            ...(res.angleDeg != undefined ? {angleDeg: r2(res.angleDeg)} : {}),
          },
        };
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }

    case 'get_machine_context': {
      const configuredTools = tools
          .filter(t => t && t.number >= 1 && !isEmpty(t.number) && !isProbeTool(t.number))
          .map(t => {
            const p = effectiveToolParams(t.number);
            const holder = p.holderId ? getToolHolder(p.holderId) : undefined;
            return {
              number: t.number,
              name: toolDisplayName(t.number),
              offsetMm: r3(t.offset),
              type: p.type ?? null,
              diameterMm: p.diameterMm ?? null,
              parsedDiameterMm: p.diameterMm ?? null,
              ...(p.fluteLengthMm != undefined ? {fluteLengthMm: p.fluteLengthMm} : {}),
              ...(p.shankDiameterMm != undefined ? {shankDiameterMm: p.shankDiameterMm} : {}),
              ...(p.cornerRadiusMm != undefined ? {cornerRadiusMm: p.cornerRadiusMm} : {}),
              ...(p.flutes != undefined ? {flutes: p.flutes} : {}),
              ...(p.tipAngleDeg != undefined ? {tipAngleDeg: p.tipAngleDeg} : {}),
              ...(p.taperAngleDeg != undefined ? {taperAngleDeg: p.taperAngleDeg} : {}),
              ...(p.material != undefined ? {material: p.material} : {}),
              ...(p.stickoutMm != undefined ? {stickoutMm: p.stickoutMm} : {}),
              ...(p.holderId != undefined ? {holderId: p.holderId} : {}),
              ...(holder ? {holderName: holder.name, holderMaxDiameterMm: r3(holderMaxDiameter(holder.segments))} : {}),
            };
          });
      return {
        data: {
          machineState: currentState.name || 'Unknown',
          units: isInchMode() ? 'in (G20)' : 'mm (G21)',
          wposMm: currentState.wpos ? currentState.wpos.slice(0, 3).map(r3) : null,
          mposMm: currentState.mpos ? currentState.mpos.slice(0, 3).map(r3) : null,
          activeTool: currentModal.tool,
          configuredTools,
          machineMaterials: getMachineProfile().materials.map(m => m.name),
        },
      };
    }

    case 'get_plan':
      return {data: planForAgent(ctx.plan, ctx.model, ctx.activeSetupName)};

    case 'set_plan':
    case 'update_plan_info':
    case 'add_operation':
    case 'update_operation':
    case 'remove_operation':
    case 'move_operation': {
      const env = planEnvironment(ctx.model);
      const edit = {
        set_plan: setPlan, update_plan_info: updatePlanInfo, add_operation: addOperation,
        update_operation: updateOperation, remove_operation: removeOperation, move_operation: moveOperation,
      }[name] as (p: MachiningPlan, a: Record<string, unknown>, e: PlanEnvironment) => PlanResult;
      const res = edit(ctx.plan, args, env);
      if (!res.ok) {
        return err(res.error);
      }
      ctx.commitPlan(res.plan);
      return {
        data: {
          ok: true,
          ...(res.operation ? {operationId: res.operation.id} : {}),
          plan: planForAgent(res.plan, ctx.model, ctx.activeSetupName),
        },
      };
    }

    case 'get_setups':
      return {data: setupsForAgent(ctx.plan, ctx.model, ctx.activeSetupName)};

    case 'set_stock': {
      const res = setStock(ctx.plan, args, planEnvironment(ctx.model));
      if (!res.ok) return err(res.error);
      ctx.commitPlan(res.plan);
      return {
        data: {
          ok: true,
          summary: describeStock(res.plan.stock, ctx.model),
          ...setupsForAgent(res.plan, ctx.model, ctx.activeSetupName),
        },
      };
    }

    case 'set_setup': {
      const res = setSetup(ctx.plan, args, planEnvironment(ctx.model));
      if (!res.ok) return err(res.error);
      ctx.commitPlan(res.plan);
      if (res.setup) ctx.selectSetup?.(res.setup.name);
      return {
        data: {
          ok: true,
          setup: res.setup ? setupForAgent(res.setup, ctx.model, res.plan.stock) : null,
          ...setupsForAgent(res.plan, ctx.model, res.setup?.name ?? ctx.activeSetupName),
        },
      };
    }

    case 'set_origin': {
      const res = setOrigin(ctx.plan, args, planEnvironment(ctx.model), ctx.activeSetupName);
      if (!res.ok) return err(res.error);
      ctx.commitPlan(res.plan);
      if (res.setup) ctx.selectSetup?.(res.setup.name);
      return {
        data: {
          ok: true,
          setup: res.setup ? setupForAgent(res.setup, ctx.model, res.plan.stock) : null,
          ...setupsForAgent(res.plan, ctx.model, res.setup?.name ?? ctx.activeSetupName),
        },
      };
    }

    case 'remove_setup': {
      const res = removeSetup(ctx.plan, args);
      if (!res.ok) return err(res.error);
      ctx.commitPlan(res.plan);
      return {
        data: {
          ok: true,
          ...setupsForAgent(res.plan, ctx.model, ctx.activeSetupName),
        },
      };
    }

    case 'get_tool_table': {
      const slots = [];
      const emptySlots: number[] = [];
      for (let n = 1; n <= TOOL_COUNT; n++) {
        if (isProbeTool(n)) continue;
        const t = tools[n];
        const empty = isEmpty(n);
        if (empty) {
          emptySlots.push(n);
        }
        const p = empty ? {} : effectiveToolParams(n);
        const holder = !empty && p.holderId ? getToolHolder(p.holderId) : undefined;
        slots.push({
          number: n,
          name: empty ? null : toolDisplayName(n),
          diameterMm: empty ? null : (p.diameterMm ?? null),
          type: empty ? null : (p.type ?? null),
          ...(p.fluteLengthMm != undefined ? {fluteLengthMm: p.fluteLengthMm} : {}),
          ...(p.shankDiameterMm != undefined ? {shankDiameterMm: p.shankDiameterMm} : {}),
          ...(p.cornerRadiusMm != undefined ? {cornerRadiusMm: p.cornerRadiusMm} : {}),
          ...(p.flutes != undefined ? {flutes: p.flutes} : {}),
          ...(p.tipAngleDeg != undefined ? {tipAngleDeg: p.tipAngleDeg} : {}),
          ...(p.taperAngleDeg != undefined ? {taperAngleDeg: p.taperAngleDeg} : {}),
          ...(p.material != undefined ? {material: p.material} : {}),
          ...(p.stickoutMm != undefined ? {stickoutMm: p.stickoutMm} : {}),
          ...(p.holderId != undefined ? {holderId: p.holderId} : {}),
          ...(holder ? {holderName: holder.name, holderMaxDiameterMm: r3(holderMaxDiameter(holder.segments))} : {}),
          offsetMm: empty ? null : r3(t.offset),
          measured: !empty && isMeasured(n),
          active: currentModal.tool == n,
        });
      }
      return {
        data: {
          displayUnits: isInchMode() ? 'in' : 'mm',
          activeTool: currentModal.tool,
          slots,
          emptySlots,
        },
      };
    }

    case 'list_fixtures':
      return {data: {fixtures: getFixtures()}};

    case 'list_tool_holders': {
      const holders = getToolHolders().map(h => ({
        id: h.id,
        name: h.name,
        ...(h.style ? {style: h.style} : {}),
        ...(detectFlange(h.segments) ? {flange: detectFlange(h.segments)} : {}),
        maxDiameterMm: r3(holderMaxDiameter(h.segments)),
        totalHeightMm: r3(holderTotalHeight(h.segments)),
        segments: h.segments,
      }));
      return {data: {holders}};
    }

    case 'suggest_feeds_speeds': {
      const profile = getMachineProfile();
      const slot = typeof args.toolNumber == 'number' ? args.toolNumber : Number(args.toolNumber);
      if (Number.isInteger(slot) && slot >= 1 && slot <= TOOL_COUNT && isProbeTool(slot)) {
        return err(`T${slot} is a touch probe and cannot be used for cutting operations.`);
      }
      const slotParams = Number.isInteger(slot) && slot >= 1 && slot <= TOOL_COUNT && !isEmpty(slot)
          ? effectiveToolParams(slot)
          : undefined;
      const numOr = (v: unknown, fb: number | undefined) =>
          (typeof v == 'number' && Number.isFinite(v) && v > 0 ? v : fb);
      const strOr = (v: unknown, fb: string | undefined) =>
          (typeof v == 'string' && v.trim() ? v.trim() : fb);
      if ((strOr(args.type, slotParams?.type) ?? '').toUpperCase() == 'PROBE') {
        return err('Touch probes are not cutting tools.');
      }
      const res = suggestFeedsSpeeds(profile, {
        materialName: strOr(args.material, ctx.plan.material),
        opType: strOr(args.opType, undefined),
        tool: {
          type: strOr(args.type, slotParams?.type),
          diameterMm: numOr(args.diameterMm, slotParams?.diameterMm),
          flutes: numOr(args.flutes, slotParams?.flutes),
          fluteLengthMm: numOr(args.fluteLengthMm, slotParams?.fluteLengthMm),
          material: strOr(args.cutterMaterial, slotParams?.material),
        },
      });
      return {
        data: {
          ...res,
          configuredMaterials: profile.materials.map(m => m.name),
        },
      };
    }

    case 'select_faces': {
      const m = requireModel();
      if (!m) return err('No STEP model is loaded.');
      const ids = parseIntList(args.faceIds);
      if (!ids) {
        return err('faceIds must be an array of integers.');
      }
      const invalid = ids.filter(id => id < 1 || id > m.faces.length);
      if (invalid.length > 0) {
        return err(`Face ID(s) out of range: ${invalid.join(', ')} (model has ${m.faces.length} faces).`);
      }
      const mode: 'replace' | 'add' | 'remove' = args.mode === 'add' || args.mode === 'remove' ? args.mode : 'replace';
      const focus = Boolean(args.focus);
      const selectedFaceIds = ctx.selectFaces(ids, mode, focus);
      return {
        data: {
          selectedFaceIds,
          selectedEdgeIds: [...ctx.selectedEdgeIds],
        },
      };
    }

    case 'select_edges': {
      const m = requireModel();
      if (!m) return err('No STEP model is loaded.');
      const ids = parseIntList(args.edgeIds);
      if (!ids) {
        return err('edgeIds must be an array of integers.');
      }
      const invalid = ids.filter(id => id < 1 || id > m.edges.length);
      if (invalid.length > 0) {
        return err(`Edge ID(s) out of range: ${invalid.join(', ')} (model has ${m.edges.length} edges).`);
      }
      const mode: 'replace' | 'add' | 'remove' = args.mode === 'add' || args.mode === 'remove' ? args.mode : 'replace';
      const focus = Boolean(args.focus);
      const selectedEdgeIds = ctx.selectEdges(ids, mode, focus);
      return {
        data: {
          selectedEdgeIds,
          selectedFaceIds: [...ctx.selectedFaceIds],
        },
      };
    }

    case 'clear_selection': {
      ctx.clearSelection();
      return {data: {selectedFaceIds: [], selectedEdgeIds: []}};
    }

    case 'set_view': {
      const validViews = new Set(['top', 'front', 'left', 'right', 'iso', 'fit', 'selection']);
      const view = typeof args.view == 'string' && validViews.has(args.view)
          ? (args.view as StepViewName | 'fit' | 'selection')
          : undefined;
      if (args.view != undefined && !view) {
        return err(`Invalid view "${String(args.view)}". Use top, front, left, right, iso, fit, or selection.`);
      }
      let partVisibility: Array<{ partIndex: number, visible: boolean }> | undefined;
      if (Array.isArray(args.partVisibility)) {
        const m = requireModel();
        if (!m) return err('No STEP model is loaded.');
        partVisibility = [];
        for (const item of args.partVisibility) {
          if (!item || typeof item != 'object') return err('Invalid partVisibility item.');
          const idx = Number((item as any).partIndex);
          const vis = Boolean((item as any).visible);
          if (!Number.isInteger(idx) || idx < 0 || idx >= m.parts.length) {
            return err(`Part index ${String((item as any).partIndex)} out of range (0..${m.parts.length - 1}).`);
          }
          partVisibility.push({partIndex: idx, visible: vis});
        }
      }
      ctx.setView({
        view,
        showEdges: typeof args.showEdges == 'boolean' ? args.showEdges : undefined,
        showAxes: typeof args.showAxes == 'boolean' ? args.showAxes : undefined,
        partVisibility,
      });
      return {
        data: {
          ok: true,
          view: view ?? null,
          showEdges: ctx.showEdges,
          showAxes: ctx.showAxes,
        },
      };
    }

    case 'capture_viewport': {
      const m = requireModel();
      if (!m) return err('No STEP model is loaded.');
      let view: StepViewName | 'fit' | 'selection' | undefined;
      if (typeof args.view == 'string') {
        const validViews = new Set(['top', 'front', 'left', 'right', 'iso', 'fit', 'selection']);
        if (!validViews.has(args.view)) {
          return err(`Invalid view "${args.view}".`);
        }
        view = args.view as StepViewName | 'fit' | 'selection';
      }
      const png = ctx.captureViewport(view);
      if (!png) {
        return err('3D viewport snapshot unavailable.');
      }
      return {
        data: {
          captured: true,
          view: view ?? 'current',
          selectedFaceIds: [...ctx.selectedFaceIds],
          selectedEdgeIds: [...ctx.selectedEdgeIds],
        },
        imagePngBase64: png,
      };
    }

    case 'simulate_operations':
      // Asynchronous tool: runCamAgentTurn awaits executeSimulateOperations (camSimulate.ts, [R123]).
      return err('simulate_operations runs asynchronously and is not available here.');

    case 'get_model_edits': {
      if (!requireModel()) return err('No STEP model is loaded.');
      return {data: modelEditsForAgent(ctx)};
    }

    case 'edit_model':
      // Asynchronous tool: runCamAgentTurn awaits executeEditModel ([R256]).
      return err('edit_model runs asynchronously and is not available here.');

    case 'get_gcode':
      // Asynchronous tool: runCamAgentTurn awaits executeGetGcode ([R320]).
      return err('get_gcode runs asynchronously and is not available here.');

    default:
      return err(`Unknown tool "${name}".`);
  }
}

// ---- Model edits ([R256])

/** Tools awaited by the agent loop besides simulate_operations. */
export const CAM_EDIT_TOOLS = new Set(['edit_model']);

export const GCODE_DEFAULT_LINES = 200;
export const GCODE_MAX_LINES = 400;

/**
 * `get_gcode` ([R320]): the setup's program as `Post` generates it (via `ctx.generateProgram`), with a
 * summary, a numbered slice and per-operation line ranges, or just one operation's part. Read-only.
 */
export async function executeGetGcode(args: Record<string, unknown>, ctx: CamAgentContext): Promise<CamToolOutput> {
  const err = (message: string): CamToolOutput => ({data: {error: message}, isError: true});
  if (!ctx.model) return err('No STEP model is loaded.');
  const plan = ctx.plan;
  let setupName = ctx.activeSetupName && plan.setups.some(s => s.name == ctx.activeSetupName)
      ? ctx.activeSetupName : plan.setups[0]?.name;
  if (args.setup !== undefined && args.setup !== null && args.setup !== '') {
    const want = String(args.setup).trim().toLowerCase();
    const s = plan.setups.find(x => x.name.toLowerCase() == want);
    if (!s) return err(`Unknown setup "${String(args.setup)}". Setups: ${plan.setups.map(x => x.name).join(', ')}.`);
    setupName = s.name;
  }
  if (!setupName) return err('The plan has no setups.');
  const intArg = (name: string, min: number, max: number): number | undefined | string => {
    const v = args[name];
    if (v === undefined || v === null) return undefined;
    const n = typeof v == 'number' ? v : Number(v);
    if (!Number.isInteger(n) || n < min || n > max) return `${name} must be an integer from ${min} to ${max}.`;
    return n;
  };
  const setupOps = plan.operations.filter(o => o.setup == setupName);
  const opNum = intArg('operation', 1, Math.max(1, setupOps.length));
  const fromArg = intArg('fromLine', 1, Number.MAX_SAFE_INTEGER);
  const maxArg = intArg('maxLines', 0, GCODE_MAX_LINES);
  for (const v of [opNum, fromArg, maxArg]) {
    if (typeof v == 'string') return err(v);
  }
  if (opNum != undefined && setupOps.length == 0) return err(`${setupName} has no operations.`);
  const op = opNum != undefined ? setupOps[(opNum as number) - 1] : undefined;
  if (op && !SUPPORTED_GENERATE_TYPES.has(op.type)) {
    return err(`Op ${opNum} (${op.name}) is a ${op.type} operation, which generates no G-code.`);
  }
  if (!ctx.generateProgram) return err('Generating G-code needs a loaded STEP file.');

  const outcome = await ctx.generateProgram(setupName);
  if (!outcome.ok) return err(outcome.error || 'Could not generate G-code.');
  const lines = outcome.gcode.replace(/\n+$/, '').split('\n').map(l => l.replace(/\r$/, ''));
  const generated = outcome.operations.filter(o => o.status == 'ok' && !o.context);
  const ranges = operationLineRanges(lines, generated);
  const numberOf = (id: number) => setupOps.findIndex(o => o.id == id) + 1;

  let from = 1, to = lines.length;
  if (op) {
    const r = ranges.find(x => x.id == op.id);
    if (!r) {
      const res = outcome.operations.find(o => o.id == op.id);
      return err(`Op ${opNum} (${op.name}) is not in the program${res?.message ? `: ${res.message}` : ` (${res?.status ?? 'not generated'})`}.`);
    }
    from = r.fromLine;
    to = r.toLine;
  }
  const maxLines = (maxArg as number | undefined) ?? GCODE_DEFAULT_LINES;
  const start = (fromArg as number | undefined) ?? from;
  if (start > to) return err(`fromLine ${start} is past the last line (${to}).`);
  const sliceFrom = Math.max(start, from);
  const sliceTo = Math.min(to, sliceFrom + maxLines - 1);
  const slice = maxLines == 0 ? [] : lines.slice(sliceFrom - 1, sliceTo).map((l, k) => `${sliceFrom + k}: ${l}`);
  const truncated = maxLines > 0 && sliceTo < to;

  return {
    data: {
      setup: setupName,
      fileName: outcome.fileName,
      ...(op ? {operation: {number: opNum, id: op.id, name: op.name, type: op.type, fromLine: from, toLine: to}} : {}),
      totalLines: lines.length,
      summary: summarizeGcode(lines, from, to),
      ...(maxLines > 0 ? {lines: slice} : {}),
      ...(truncated ? {note: `Showing lines ${sliceFrom}-${sliceTo} of ${op ? `${from}-${to}` : to}; call again with fromLine ${sliceTo + 1} for more.`} : {}),
      ...(op ? {} : {
        operationLines: ranges.map(r => ({number: numberOf(r.id), id: r.id, name: r.name, fromLine: r.fromLine, toLine: r.toLine})),
      }),
    },
  };
}

/** The edit list as the agent sees it ([R256]). */
function modelEditsForAgent(ctx: CamAgentContext): Record<string, unknown> {
  const {edits, failed} = ctx.modelEdits ?? {edits: [], failed: []};
  return {
    edits: edits.map(e => {
      const f = failed.find(x => x.faceId == e.faceId);
      const ids = editFaceIds(ctx.model, e.faceId);
      return {
        faceId: e.faceId,
        ...(ids.length > 1 ? {faceIds: ids} : {}),
        kind: e.kind,
        ...(e.kind == 'move' ? {offsetMm: e.offsetMm} : {diameterMm: e.diameterMm, originalDiameterMm: e.face.diameterMm}),
        applied: !f,
        ...(f ? {reason: f.reason} : {}),
      };
    }),
    storedIn: 'a comment block in the STEP file',
  };
}

/** `edit_model` ([R256]): validates the call, then sets or clears the face's edit like the Edit button. */
export async function executeEditModel(args: Record<string, unknown>, ctx: CamAgentContext): Promise<CamToolOutput> {
  const err = (message: string): CamToolOutput => ({data: {error: message}, isError: true});
  if (!ctx.model) return err('No STEP model is loaded.');
  if (!ctx.setModelEdit) return err('Model edits are not available here.');
  const faceId = typeof args.faceId == 'number' ? args.faceId : Number(args.faceId);
  if (!Number.isInteger(faceId) || faceId < 1) return err(`Invalid face ID "${String(args.faceId)}". Provide a positive 1-based integer.`);
  const given = ['offsetMm', 'diameterMm', 'clear'].filter(k => args[k] !== undefined && args[k] !== null && args[k] !== false);
  if (given.length != 1) return err('Give exactly one of offsetMm, diameterMm or clear: true.');
  let req: EditRequest | { faceId: number, clear: true };
  if (given[0] == 'clear') {
    if (args.clear !== true) return err('clear must be true.');
    req = {faceId, clear: true};
  } else {
    const v = typeof args[given[0]] == 'number' ? args[given[0]] as number : NaN;
    if (!Number.isFinite(v)) return err(`${given[0]} must be a number in mm.`);
    req = given[0] == 'offsetMm' ? {faceId, offsetMm: v} : {faceId, diameterMm: v};
  }
  const ids = editFaceIds(ctx.model, faceId);
  const res = await ctx.setModelEdit(req);
  if ('error' in res) return err(res.error);
  return {
    data: {
      status: res.edits.some(e => ids.includes(e.faceId)) ? 'applied' : 'removed',
      ...modelEditsForAgent({...ctx, modelEdits: {edits: res.edits, failed: ctx.modelEdits?.failed ?? []}}),
    },
  };
}

// ---- Tool-table write tools (confirmation required, [R105])

/** Agent tools that change the machine and need the user's confirmation before they run. */
export const CAM_WRITE_TOOLS = new Set(['add_tool', 'update_tool']);

/** Tools that need the tool table freshly read from the controller first ([R104], [R105], [R263]). */
export const CAM_TOOL_TABLE_TOOLS = new Set([
  'get_tool_table', 'list_tool_holders', 'add_tool', 'update_tool', 'set_plan', 'add_operation', 'update_operation',
]);

/** The model and the tool table, as the plan validation needs them ([R107]). */
export function planEnvironment(model: StepModel | undefined): PlanEnvironment {
  return {
    model,
    toolName: n => Number.isInteger(n) && n >= 1 && n <= TOOL_COUNT && !isEmpty(n) && !isProbeTool(n) ? toolDisplayName(n) : undefined,
    toolType: name => toolTypeFromName(name),
    toolParams: n => Number.isInteger(n) && n >= 1 && n <= TOOL_COUNT && !isEmpty(n) && !isProbeTool(n) ? effectiveToolParams(n) : undefined,
    isProbe: n => isProbeTool(n),
    machineProfile: getMachineProfile(),
  };
}

/** A validated write proposal, shown to the user as a confirmation card. */
export interface CamWriteAction {
  tool: 'add_tool' | 'update_tool'
  number: number
  name: string
  params?: ToolParams
  /** Card text, e.g. "Add T3: 6mm flat 3FL". */
  description: string
}

const PROGRAM_LOCKED_STATES = ['Run', 'Hold', 'Door0', 'Door1'];

/** Whether a program runs or is held, which locks every change to the machine ([I1]). */
export function machineLocked(): boolean {
  return PROGRAM_LOCKED_STATES.includes(currentState.name);
}

function summarizeWriteParams(p: ToolParams): string {
  const bits: string[] = [];
  if (p.type) bits.push(p.type);
  if (p.diameterMm != undefined) bits.push(`\u00d8${p.diameterMm}mm`);
  if (p.fluteLengthMm != undefined) bits.push(`FL${p.fluteLengthMm}`);
  if (p.shankDiameterMm != undefined) bits.push(`SD${p.shankDiameterMm}`);
  if (p.cornerRadiusMm != undefined) bits.push(`CR${p.cornerRadiusMm}`);
  if (p.flutes != undefined) bits.push(`${p.flutes}FL`);
  if (p.tipAngleDeg != undefined) bits.push(`${p.tipAngleDeg}\u00b0`);
  if (p.taperAngleDeg != undefined) bits.push(`taper ${p.taperAngleDeg}\u00b0`);
  if (p.material) bits.push(p.material);
  if (p.stickoutMm != undefined) bits.push(`SO${p.stickoutMm}mm`);
  if (p.holderId) bits.push(getToolHolder(p.holderId)?.name ?? p.holderId);
  return bits.join(' ');
}

/** Validates a write tool call before any card is shown; errors go straight back to the agent. */
export function prepareCamWriteTool(
    name: string,
    args: Record<string, unknown>,
): { ok: true, action: CamWriteAction } | { ok: false, error: string } {
  if (name != 'add_tool' && name != 'update_tool') {
    return {ok: false, error: `Unknown write tool "${name}".`};
  }
  if (machineLocked()) {
    return {ok: false, error: 'The tool table cannot be changed while a program runs or is held.'};
  }
  if (args.holderId !== undefined && args.holderId !== null && args.holderId !== '') {
    if (typeof args.holderId != 'string' || !getToolHolder(args.holderId.trim())) {
      return {ok: false, error: `Unknown tool holder "${String(args.holderId)}". Call list_tool_holders for valid IDs.`};
    }
  }
  if (args.stickoutMm !== undefined && args.stickoutMm !== null) {
    const so = typeof args.stickoutMm == 'number' ? args.stickoutMm : Number(args.stickoutMm);
    if (!Number.isFinite(so) || so <= 0 || so > 1000) {
      return {ok: false, error: 'stickoutMm must be a positive number in mm.'};
    }
    const existingFl = name == 'update_tool' && Number.isInteger(Number(args.number))
        && Number(args.number) >= 1 && Number(args.number) <= TOOL_COUNT && !isEmpty(Number(args.number))
        ? effectiveToolParams(Number(args.number)).fluteLengthMm
        : undefined;
    const targetFl = args.fluteLengthMm !== undefined && args.fluteLengthMm !== null
        ? Number(args.fluteLengthMm)
        : existingFl;
    if (targetFl != undefined && Number.isFinite(targetFl) && so < targetFl - 1e-6) {
      return {ok: false, error: `stickoutMm (${so} mm) must be at least fluteLengthMm (${targetFl} mm).`};
    }
  }
  const params = sanitizeToolParams(args);
  if (params.type == 'PROBE') {
    return {ok: false, error: 'Touch probes are configured on the Tools page, not via CAM.'};
  }
  const paramSummary = summarizeWriteParams(params);

  if (name == 'update_tool') {
    const number = typeof args.number == 'number' ? args.number : Number(args.number);
    if (!Number.isInteger(number) || number < 1 || number > TOOL_COUNT) {
      return {ok: false, error: `Tool number must be 1-${TOOL_COUNT}.`};
    }
    if (isEmpty(number)) {
      return {ok: false, error: `T${number} is empty; use add_tool to add a new tool.`};
    }
    if (isProbeTool(number)) {
      return {ok: false, error: `T${number} is a touch probe and cannot be edited as a cutting tool.`};
    }
    const rawName = typeof args.name == 'string' ? args.name : undefined;
    const nextName = rawName != undefined ? cleanName(rawName) : tools[number].name;
    if (rawName != undefined && (!rawName.trim() || nextName == '--')) {
      return {ok: false, error: 'Provide a non-empty tool name.'};
    }
    if (rawName == undefined && !hasToolParams(params)) {
      return {ok: false, error: 'Provide at least one parameter or name to update.'};
    }
    const detail = paramSummary ? ` (${paramSummary})` : '';
    return {
      ok: true,
      action: {
        tool: 'update_tool',
        number,
        name: nextName,
        ...(hasToolParams(params) ? {params} : {}),
        description: `Update T${number}: ${nextName}${detail}`,
      },
    };
  }

  const rawName = typeof args.name == 'string' ? args.name : '';
  const cleaned = cleanName(rawName);
  if (!rawName.trim() || cleaned == '--') {
    return {ok: false, error: 'Provide a non-empty tool name.'};
  }
  let number: number;
  if (args.number == undefined) {
    const free = [];
    for (let n = 1; n <= TOOL_COUNT; n++) {
      if (isEmpty(n)) free.push(n);
    }
    if (free.length == 0) {
      return {ok: false, error: `The tool table is full (T1-T${TOOL_COUNT}); a slot must be cleared on the Tools page first.`};
    }
    number = free[0];
  } else {
    number = typeof args.number == 'number' ? args.number : Number(args.number);
    if (!Number.isInteger(number) || number < 1 || number > TOOL_COUNT) {
      return {ok: false, error: `Tool number must be 1-${TOOL_COUNT}.`};
    }
    if (!isEmpty(number)) {
      return {ok: false, error: `T${number} is already used ("${tools[number].name}"); only empty slots can be added.`};
    }
  }
  const detail = paramSummary ? ` (${paramSummary})` : '';
  return {
    ok: true,
    action: {
      tool: 'add_tool',
      number,
      name: cleaned,
      ...(hasToolParams(params) ? {params} : {}),
      description: `Add T${number}: ${cleaned}${detail}`,
    },
  };
}

export interface CamWriteResult {
  status: 'applied' | 'cancelled' | 'error'
  number?: number
  name?: string
  error?: string
}

/** The CAM Assistant's tool-table writes while the controller is not connected ([R223]). */
export const OFFLINE_TOOL_TABLE = 'FluidNC is offline: the tool table is read-only.';

/** Runs a confirmed write: re-checks the lock and the slot, then writes the tool table. */
export async function applyCamWriteAction(action: CamWriteAction): Promise<CamWriteResult> {
  if (isOffline()) {
    return {status: 'error', error: OFFLINE_TOOL_TABLE};
  }
  if (machineLocked()) {
    return {status: 'error', error: 'The tool table cannot be changed while a program runs or is held.'};
  }
  try {
    await refreshTools();  // the slot may have been filled/changed on another device or the Tools page
  } catch (e) {
    return {status: 'error', error: `Could not read the tool table from the controller: ${e instanceof Error ? e.message : e}`};
  }
  if (action.tool == 'add_tool' && !isEmpty(action.number)) {
    return {status: 'error', error: `T${action.number} was filled meanwhile ("${tools[action.number].name}").`};
  }
  if (action.tool == 'update_tool' && isEmpty(action.number)) {
    return {status: 'error', error: `T${action.number} was cleared meanwhile.`};
  }
  try {
    if (action.tool == 'update_tool') {
      await updateTool(action.number, {name: action.name, params: action.params});
    } else {
      await addTool(action.number, action.name, action.params);
    }
    await refreshTools();
    return {status: 'applied', number: action.number, name: action.name};
  } catch (e) {
    return {status: 'error', error: e instanceof Error ? e.message : String(e)};
  }
}
