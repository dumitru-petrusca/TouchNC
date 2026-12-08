import {StockBox} from '../../toolpath/stockBox';
import {Values} from './op';
import {MM_PER_INCH} from './millEmitter';
import {generateCircPocket, generateFace, generateRectPocket, generateSlot} from './millToolpaths';

export {zLevels} from './millEmitter';

/**
 * Conversational milling operations (Facing, Circular Pocket, Rectangular Pocket, Slot).
 *
 * All linear/feed parameter values in `Values` are stored canonically in **mm** (and mm/min) so
 * switching between G21 (mm) and G20 (inch) never silently rescales depths or tool diameters by
 * 25.4x. The UI converts length/feed values for display/editing in the active units, and the
 * G-code emitter outputs in the active units (`G21` or `G20`) with matching `(TOOL ...)` and
 * `(STOCK ...)` header comments for TouchNC's 3D viewer and stock simulator.
 */

export type MillParamKind = 'length' | 'angle' | 'percent' | 'feed' | 'rpm' | 'choice';
export type MillParamSection = 'geometry' | 'cutting';

export interface MillParam {
  key: string
  label: string
  section: MillParamSection
  kind: MillParamKind
  /** Default value (mm for length, mm/min for feed, degrees for angle, 0-based index for choice). */
  def: number
  min?: number
  max?: number
  choices?: string[]
  /** When true, can share a compact two-column row in the Cutting tab. */
  compact?: boolean
}

export interface MillGenerateOptions {
  /** Emit G20 (inch) instead of G21 (mm). */
  inches: boolean
  /** Active tool number for the `(TOOL T<n> ...)` comment (defaults to 1). */
  toolNumber?: number
}

export interface MillProgramResult {
  gcode: string
  /** Exact stock box in mm (work coordinates) for instant 3D preview alignment. */
  stock: StockBox
  /** Number of Z depth passes. */
  passes: number
  /** Parameter errors that prevent generating valid/safe G-code. */
  errors: string[]
}

export interface MillOp {
  name: string
  label: string
  title: string
  /** SVG interior markup (24x24 viewBox, drawn in currentColor). */
  icon: string
  params: MillParam[]
  generate(values: Values, opts: MillGenerateOptions): MillProgramResult
  /**
   * A one-line description of the feature (sizes in the active units, see `formatLength`), shown under
   * the title of the preview and in the Run confirmation, e.g. "60.00 × 40.00 × 1.00 mm · Ø6.35".
   */
  subtitle(values: Values, inches: boolean): string
  /** The suggested file name for Save to SD card, e.g. "face_60x40.nc". */
  fileName(values: Values, inches: boolean): string
}

/** A length stored in mm, in the active units: 2 decimals for mm, 3 for inches (as the DRO). */
export function formatLength(mm: number, inches: boolean): string {
  return (inches ? mm / MM_PER_INCH : mm).toFixed(inches ? 3 : 2);
}

const unitName = (inches: boolean) => inches ? 'in' : 'mm';

/** A length for a file name: whole mm or 2-decimal inches, with '_' instead of the decimal point. */
function fileNumber(mm: number, inches: boolean): string {
  return String(Number((inches ? mm / MM_PER_INCH : mm).toFixed(inches ? 2 : 0))).replace(/\./g, '_');
}

const commonCuttingParams = (opts: {
  stepdown: number
  stepover: number
  finishLabel: string
  finishDef: number
  extras: MillParam[]
}): MillParam[] => [
  {key: 'toolDia', label: 'Tool Ø', section: 'cutting', kind: 'length', def: 6.35, min: 0.1, max: 200},
  {key: 'rpm', label: 'RPM', section: 'cutting', kind: 'rpm', def: 12000, min: 0, max: 60000, compact: true},
  {key: 'feed', label: 'Feed', section: 'cutting', kind: 'feed', def: 800, min: 1, max: 20000, compact: true},
  {key: 'plunge', label: 'Plunge', section: 'cutting', kind: 'feed', def: 250, min: 1, max: 10000, compact: true},
  {key: 'safeZ', label: 'Safe Z', section: 'cutting', kind: 'length', def: 5, min: 0.5, max: 200, compact: true},
  {key: 'stepdown', label: 'Stepdown', section: 'cutting', kind: 'length', def: opts.stepdown, min: 0.05, max: 100, compact: true},
  {key: 'stepover', label: 'Stepover', section: 'cutting', kind: 'percent', def: opts.stepover, min: 5, max: 95, compact: true},
  {key: 'finish', label: opts.finishLabel, section: 'cutting', kind: 'length', def: opts.finishDef, min: 0, max: 50, compact: true},
  ...opts.extras,
];

export const faceOp: MillOp = {
  name: 'face',
  label: 'Face',
  title: 'Facing',
  icon: '<rect x="3" y="4" width="18" height="16" rx="1.5" fill="none"/><path d="M5 8 H19 M19 12 H5 M5 16 H19" stroke-linecap="round"/><path d="M17 6.5 L19 8 L17 9.5" fill="none"/>',
  params: [
    {key: 'origin', label: 'Origin', section: 'geometry', kind: 'choice', def: 0, choices: ['Corner', 'Center']},
    {key: 'x', label: 'X', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'y', label: 'Y', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'width', label: 'Width X', section: 'geometry', kind: 'length', def: 60, min: 1, max: 2000, compact: true},
    {key: 'length', label: 'Length Y', section: 'geometry', kind: 'length', def: 40, min: 1, max: 2000, compact: true},
    {key: 'zTop', label: 'Top Z', section: 'geometry', kind: 'length', def: 0, min: -500, max: 500, compact: true},
    {key: 'depth', label: 'Depth', section: 'geometry', kind: 'length', def: 1.0, min: 0.05, max: 500, compact: true},
    ...commonCuttingParams({
      stepdown: 0.5,
      stepover: 65,
      finishLabel: 'Finish Z',
      finishDef: 0,
      extras: [
        {key: 'dir', label: 'Axis', section: 'cutting', kind: 'choice', def: 0, choices: ['Along X', 'Along Y']},
        {key: 'pattern', label: 'Passes', section: 'cutting', kind: 'choice', def: 0, choices: ['Zig-Zag', 'One-Way']},
      ],
    }),
  ],
  generate: (v, opts) => generateFace(withMillDefaults(faceOp, v), opts),
  subtitle(v, inches) {
    const f = (mm: number) => formatLength(mm, inches);
    return `${f(v.width)} \u00d7 ${f(v.length)} \u00d7 ${f(v.depth)} ${unitName(inches)} \u00b7 \u00d8${f(v.toolDia)}`;
  },
  fileName: (v, inches) => `face_${fileNumber(v.width, inches)}x${fileNumber(v.length, inches)}.nc`,
};

export const circPocketOp: MillOp = {
  name: 'circ-pocket',
  label: 'Circ Pocket',
  title: 'Circular Pocket',
  icon: '<circle cx="12" cy="12" r="9" fill="none"/><circle cx="12" cy="12" r="5.5" fill="none" stroke-dasharray="2.5 2"/><circle cx="12" cy="12" r="2" fill="none"/>',
  params: [
    {key: 'cx', label: 'Center X', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'cy', label: 'Center Y', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'dia', label: 'Diameter', section: 'geometry', kind: 'length', def: 30, min: 1, max: 2000},
    {key: 'zTop', label: 'Top Z', section: 'geometry', kind: 'length', def: 0, min: -500, max: 500, compact: true},
    {key: 'depth', label: 'Depth', section: 'geometry', kind: 'length', def: 5.0, min: 0.05, max: 500, compact: true},
    ...commonCuttingParams({
      stepdown: 1.5,
      stepover: 45,
      finishLabel: 'Finish',
      finishDef: 0.2,
      extras: [
        {key: 'rampAngle', label: 'Ramp °', section: 'cutting', kind: 'angle', def: 3, min: 0.5, max: 20, compact: true},
        {key: 'cutDir', label: 'Cut', section: 'cutting', kind: 'choice', def: 0, choices: ['Climb', 'Conv']},
        {key: 'entry', label: 'Entry', section: 'cutting', kind: 'choice', def: 0, choices: ['Helix', 'Plunge']},
      ],
    }),
  ],
  generate: (v, opts) => generateCircPocket(withMillDefaults(circPocketOp, v), opts),
  subtitle(v, inches) {
    const f = (mm: number) => formatLength(mm, inches);
    return `\u00d8${f(v.dia)} \u00d7 ${f(v.depth)} ${unitName(inches)} \u00b7 Tool \u00d8${f(v.toolDia)}`;
  },
  fileName: (v, inches) => `pocket_d${fileNumber(v.dia, inches)}.nc`,
};

export const rectPocketOp: MillOp = {
  name: 'rect-pocket',
  label: 'Rect Pocket',
  title: 'Rect Pocket',
  icon: '<rect x="3" y="4" width="18" height="16" rx="2" fill="none"/><rect x="6.5" y="7.5" width="11" height="9" rx="1" fill="none" stroke-dasharray="2.5 2"/><rect x="10" y="10.5" width="4" height="3" fill="none"/>',
  params: [
    {key: 'origin', label: 'Origin', section: 'geometry', kind: 'choice', def: 0, choices: ['Center', 'Corner']},
    {key: 'x', label: 'X', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'y', label: 'Y', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'width', label: 'Width X', section: 'geometry', kind: 'length', def: 50, min: 1, max: 2000, compact: true},
    {key: 'length', label: 'Length Y', section: 'geometry', kind: 'length', def: 30, min: 1, max: 2000, compact: true},
    {key: 'cornerR', label: 'Corner R', section: 'geometry', kind: 'length', def: 0, min: 0, max: 1000},
    {key: 'zTop', label: 'Top Z', section: 'geometry', kind: 'length', def: 0, min: -500, max: 500, compact: true},
    {key: 'depth', label: 'Depth', section: 'geometry', kind: 'length', def: 5.0, min: 0.05, max: 500, compact: true},
    ...commonCuttingParams({
      stepdown: 1.5,
      stepover: 45,
      finishLabel: 'Finish',
      finishDef: 0.2,
      extras: [
        {key: 'rampAngle', label: 'Ramp °', section: 'cutting', kind: 'angle', def: 3, min: 0.5, max: 20, compact: true},
        {key: 'cutDir', label: 'Cut', section: 'cutting', kind: 'choice', def: 0, choices: ['Climb', 'Conv']},
        {key: 'entry', label: 'Entry', section: 'cutting', kind: 'choice', def: 0, choices: ['Ramp', 'Helix', 'Plunge']},
      ],
    }),
  ],
  generate: (v, opts) => generateRectPocket(withMillDefaults(rectPocketOp, v), opts),
  subtitle(v, inches) {
    const f = (mm: number) => formatLength(mm, inches);
    return `${f(v.width)} \u00d7 ${f(v.length)} \u00d7 ${f(v.depth)} ${unitName(inches)} \u00b7 \u00d8${f(v.toolDia)}`;
  },
  fileName: (v, inches) => `pocket_${fileNumber(v.width, inches)}x${fileNumber(v.length, inches)}.nc`,
};

export const slotOp: MillOp = {
  name: 'slot',
  label: 'Slot',
  title: 'Slot',
  icon: '<rect x="3" y="7" width="18" height="10" rx="5" fill="none"/><line x1="8" y1="12" x2="16" y2="12" stroke-dasharray="2.5 2"/>',
  params: [
    {key: 'origin', label: 'Origin', section: 'geometry', kind: 'choice', def: 0, choices: ['Center', 'Start']},
    {key: 'x', label: 'X', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'y', label: 'Y', section: 'geometry', kind: 'length', def: 0, compact: true},
    {key: 'length', label: 'Length', section: 'geometry', kind: 'length', def: 40, min: 1, max: 2000, compact: true},
    {key: 'width', label: 'Width', section: 'geometry', kind: 'length', def: 10, min: 0.5, max: 2000, compact: true},
    {key: 'angle', label: 'Angle °', section: 'geometry', kind: 'angle', def: 0, min: -360, max: 360},
    {key: 'zTop', label: 'Top Z', section: 'geometry', kind: 'length', def: 0, min: -500, max: 500, compact: true},
    {key: 'depth', label: 'Depth', section: 'geometry', kind: 'length', def: 5.0, min: 0.05, max: 500, compact: true},
    ...commonCuttingParams({
      stepdown: 1.5,
      stepover: 45,
      finishLabel: 'Finish',
      finishDef: 0.2,
      extras: [
        {key: 'rampAngle', label: 'Ramp °', section: 'cutting', kind: 'angle', def: 3, min: 0.5, max: 20, compact: true},
        {key: 'cutDir', label: 'Cut', section: 'cutting', kind: 'choice', def: 0, choices: ['Climb', 'Conv']},
        {key: 'entry', label: 'Entry', section: 'cutting', kind: 'choice', def: 0, choices: ['Ramp', 'Plunge']},
      ],
    }),
  ],
  generate: (v, opts) => generateSlot(withMillDefaults(slotOp, v), opts),
  subtitle(v, inches) {
    const f = (mm: number) => formatLength(mm, inches);
    const angle = Math.abs(v.angle) > 0.01 ? ` @ ${+v.angle.toFixed(1)}\u00b0` : '';
    return `${f(v.length)} \u00d7 ${f(v.width)} \u00d7 ${f(v.depth)} ${unitName(inches)}${angle}`;
  },
  fileName: (v, inches) => `slot_${fileNumber(v.length, inches)}x${fileNumber(v.width, inches)}.nc`,
};

export const MILL_OPS: MillOp[] = [faceOp, circPocketOp, rectPocketOp, slotOp];

export function withMillDefaults(op: MillOp, v: Values | undefined): Values {
  const out: Values = {...(v ?? {})};
  for (const p of op.params) {
    if (typeof out[p.key] != 'number' || !isFinite(out[p.key])) {
      out[p.key] = p.def;
    }
  }
  return out;
}
