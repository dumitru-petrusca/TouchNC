import {connectionChannel, resetChannel, statusReportChannel} from '../events/eventbus';

export type WorkZeroAxis = 'X' | 'Y' | 'Z';

const probed = {x: false, y: false, z: false};

/** Records that the listed work-zero axes were zeroed via a Measure feature ([R299]). */
export function recordWorkZeroProbed(axes: readonly WorkZeroAxis[]) {
  for (const axis of axes) {
    if (axis == 'X') probed.x = true;
    else if (axis == 'Y') probed.y = true;
    else if (axis == 'Z') probed.z = true;
  }
}

/** Clears all recorded Measure work-zero probing evidence ([R299]). */
export function clearWorkZeroProbed() {
  probed.x = false;
  probed.y = false;
  probed.z = false;
}

/** Returns axes not yet probed via Measure since the last run, reset, or disconnect, in X, Y, Z order ([R299]). */
export function missingProbedWorkZeroAxes(): WorkZeroAxis[] {
  const missing: WorkZeroAxis[] = [];
  if (!probed.x) missing.push('X');
  if (!probed.y) missing.push('Y');
  if (!probed.z) missing.push('Z');
  return missing;
}

/** True iff X, Y, and Z work zero have all been probed via Measure since the last run, reset, or disconnect ([R299]). */
export function isWorkZeroProbed(): boolean {
  return probed.x && probed.y && probed.z;
}

/** Registers lifecycle resets for Measure work-zero evidence. Called once, by main.ts at startup. */
export function initWorkZeroProbe() {
  connectionChannel.register(connected => {
    if (!connected) {
      clearWorkZeroProbed();
    }
  }, 'work-zero-probe');
  resetChannel.register(() => {
    clearWorkZeroProbed();
  }, 'work-zero-probe');
  statusReportChannel.register(e => {
    if (e.previous.name == 'Run' && e.state.name != 'Run') {
      clearWorkZeroProbed();
    }
  }, 'work-zero-probe');
}
