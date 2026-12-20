import type {StepModel} from '../step/stepModel';
import type {CamSetup, CamStock} from './camSetup';

/**
 * The CAM tab's active setup and model, shared with the Manual tab's Measure "Setup origin" mode
 * ([R186]). The CAM tab publishes on every model, plan or active-setup change.
 */
export interface ActiveCamSetup {
  model: StepModel
  setup: CamSetup
  /** The plan's shared stock ([R188]). */
  stock: CamStock
}

let current: ActiveCamSetup | undefined;
const listeners = new Set<() => void>();

export function publishActiveCamSetup(value: ActiveCamSetup | undefined) {
  if (value?.model === current?.model && value?.setup === current?.setup && value?.stock === current?.stock) return;
  current = value;
  listeners.forEach(l => l());
}

export function activeCamSetup(): ActiveCamSetup | undefined {
  return current;
}

/** Calls `listener` after each change; returns the unsubscribe function. */
export function onActiveCamSetupChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
