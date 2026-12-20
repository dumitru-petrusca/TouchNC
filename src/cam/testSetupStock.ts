import {nearestAxis, UP_AXES, UpAxis, Vec3} from './camSetup';
import {MachiningPlan, PlanEnvironment, PlanResult, setSetup, setStock} from './machiningPlan';

/**
 * Test helper: applies old-style `set_setup` arguments that mixed setup and stock fields. The stock
 * fields go to the shared stock (`set_stock`, [R196]) along the setup's up axis (or the axis nearest
 * an up face's normal), as per-setup stock used to be; the rest go to `set_setup`.
 */
export function setSetupWithStock(plan: MachiningPlan, args: Record<string, unknown>, env: PlanEnvironment): PlanResult {
  const stockKeys: Record<string, string> = {
    stockShape: 'shape', stockMode: 'mode', marginSideMm: 'marginSideMm', marginTopMm: 'marginTopMm',
    marginBottomMm: 'marginBottomMm', lengthMm: 'lengthMm', widthMm: 'widthMm', diameterMm: 'diameterMm',
    innerDiameterMm: 'innerDiameterMm', heightMm: 'heightMm',
  };
  const stockArgs: Record<string, unknown> = {};
  const setupArgs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k == 'stockInnerDiameterMm') continue;  // never a real argument
    if (k in stockKeys) stockArgs[stockKeys[k]] = v;
    else setupArgs[k] = v;
  }
  let next = plan;
  if (Object.keys(stockArgs).length > 0) {
    const up = typeof args.upAxis == 'string' && (UP_AXES as readonly string[]).includes(args.upAxis) ? args.upAxis as UpAxis
        : typeof args.upFaceId == 'number' && env.model?.faces[args.upFaceId - 1]?.normal
            ? nearestAxis(env.model.faces[args.upFaceId - 1].normal as Vec3) : undefined;
    const st = setStock(plan, {...stockArgs, ...(up ? {axis: up} : {})}, env);
    if (!st.ok) return st;
    next = st.plan;
  }
  return setSetup(next, setupArgs, env);
}
