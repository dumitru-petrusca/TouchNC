import type {StepModel} from '../../step/stepModel';
import {CamSetup, EvaluatedSetup, Vec3} from '../../cam/camSetup';
import {buildProbePlan} from '../../cam/originProbe';

/**
 * 3D view overlay for a setup's origin references ([R185]): the suggested touch points in model
 * coordinates (the reference faces and edges are not tinted).
 */

/** Suggested touch points (model coordinates) to mark in the 3D view. */
export function originRefOverlay(setup: CamSetup, model: StepModel, ev: EvaluatedSetup):
    { points: Vec3[] } | undefined {
  const refs = setup.originRefs;
  if (!refs || refs.refs.length == 0 || ev.originRefError) return undefined;
  const plan = buildProbePlan(setup, model, ev.stock.stock);
  const points = plan.steps.flatMap(s => s.suggested).map(p => ev.workToModel(p));
  return {points};
}
