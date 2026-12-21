import {GCodeModel, hasNarrowNeck, MoveKind} from './gcodeModel';
import {StockBox} from './stockBox';

/**
 * Picks how a program is simulated:
 *  - 'layers': 2.5D work (pockets, profiles, drilling) with flat end mills, a limited number of
 *    depths and Z changing mostly in plunges and entry ramps. Exact walls (stockSim.ts).
 *  - 'grid': 3D work (reliefs, surfacing): ball or V tools, many depths, or cutting moves that go
 *    up and down while moving sideways. Height-grid simulation (heightGrid.ts).
 *  - 'unsupported': everything else; the toolpaths are shown but not simulated.
 * Programs using a Woodruff / keyway cutter (narrow neck) stay 2.5D even with ball or V tools: only
 * the layers can represent the undercuts they cut, and they draw ball / V tips as fine steps.
 */

export type SimMethod = 'layers' | 'grid' | 'unsupported';
export type SimMode = 'auto' | 'layers' | 'grid';

export interface SimChoice {
  method: SimMethod
  /** Why, for tooltips and logs. */
  reason: string
}

/** Above this many distinct cutting depths a program is treated as 3D. */
export const MAX_LAYER_LEVELS = 50;
/** Above this share of the cutting length moving up while moving sideways, a program is treated as 3D. */
export const MAX_RISING_FRACTION = 0.2;
/** Largest grid the 3D simulation builds, and the coarsest cell it accepts (mm). */
export const MAX_GRID_CELLS = 1_500_000;
export const MAX_GRID_CELL = 1.0;

export interface JobStats {
  cutLength: number
  risingLength: number
  levels: number
  nonFlatTool: boolean
  /** A tool with a shank narrower than its cutter cuts below the stock top. */
  narrowNeckTool: boolean
}

export function jobStats(model: GCodeModel, top = 0): JobStats {
  let cutLength = 0, risingLength = 0, nonFlatTool = false, narrowNeckTool = false;
  const levels = new Set<number>();
  for (const m of model.moves) {
    if (Math.min(m.z0, m.z1) >= top) {
      continue;
    }
    if (m.tool.shape != 'flat' || m.tool.taper) {
      nonFlatTool = true;  // ball, bull, V or tapered: only the grid shows their sloped walls
    }
    if (hasNarrowNeck(m.tool)) {
      narrowNeckTool = true;
    }
    if (m.kind == MoveKind.Rapid) {
      continue;
    }
    const len = m.arc ? Math.abs(m.arc.sweep) * m.arc.r : Math.hypot(m.x1 - m.x0, m.y1 - m.y0);
    if (len < 1e-6) {
      continue;  // plunges and retracts
    }
    cutLength += len;
    if (Math.abs(m.z1 - m.z0) < 1e-6) {
      levels.add(Math.round(m.z1 * 100));
    } else if (m.z1 > m.z0) {
      risingLength += len;
    }
  }
  return {cutLength, risingLength, levels: levels.size, nonFlatTool, narrowNeckTool};
}

export function chooseSimulation(model: GCodeModel, stock: StockBox | undefined, mode: SimMode = 'auto'): SimChoice {
  const hasCuts = model.hasCuts() || (!!stock && stock.top > 0 && model.moves.some(m => Math.min(m.z0, m.z1) < stock.top - 1e-6));
  if (!hasCuts || !stock) {
    return {method: 'unsupported', reason: 'no cuts below Z0 (Z0 must be the top of the stock)'};
  }
  if (model.usesRotaryAxes) {
    return {method: 'unsupported', reason: 'rotary axes (A/B/C)'};
  }
  const choice = mode != 'auto' ? {method: mode, reason: 'selected in the settings'} : autoChoice(model, stock);
  const area = (stock.x1 - stock.x0) * (stock.y1 - stock.y0);
  if (choice.method == 'grid' && Math.sqrt(area / MAX_GRID_CELLS) > MAX_GRID_CELL) {
    return {method: 'unsupported', reason: 'stock too large for the 3D simulation'};
  }
  return choice;
}

function autoChoice(model: GCodeModel, stock: StockBox): SimChoice {
  const s = jobStats(model, stock.top);
  if (s.narrowNeckTool) {
    // only the layers show undercuts; ball / V tips are drawn there as fine steps
    return {method: 'layers', reason: s.nonFlatTool ? 'undercut (Woodruff) tool with ball / V tips' : 'undercut (Woodruff) tool'};
  }
  if (s.nonFlatTool) {
    return {method: 'grid', reason: 'ball, V or tapered tool'};
  }
  if (s.levels > MAX_LAYER_LEVELS) {
    return {method: 'grid', reason: `${s.levels} cutting depths`};
  }
  if (s.cutLength > 0 && s.risingLength / s.cutLength > MAX_RISING_FRACTION) {
    return {method: 'grid', reason: '3D surfacing moves'};
  }
  return {method: 'layers', reason: '2.5D'};
}
