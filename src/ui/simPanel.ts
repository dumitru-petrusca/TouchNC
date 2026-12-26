import {serverUrl} from '../http/http';
import {firmware} from '../http/firmware';
import {isOffline} from '../http/connection';

/** The window name the simulator control panel opens in, reused while it is open ([R330]). */
export const SIM_PANEL_WINDOW = 'touchnc-sim-panel';

/** `Sim panel` is offered only while connected to the local simulator ([R330], [C4]). */
export function simPanelAvailable(): boolean {
  return !isOffline() && firmware.simulator;
}

/**
 * Opens the simulator's control panel (`<serverUrl>/__sim/`) in its own window. In Electron the
 * main process turns this `window.open` into a separate app window ([C3]).
 */
export function openSimPanel(): void {
  if (!simPanelAvailable()) return;
  const w = window.open(serverUrl('/__sim/'), SIM_PANEL_WINDOW, 'popup,width=420,height=800');
  w?.focus();
}
