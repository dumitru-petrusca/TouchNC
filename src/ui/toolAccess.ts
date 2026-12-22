import {isOffline} from '../http/connection';
import {currentState} from '../machine/machine';
import {toolsReady, toolSyncBusy} from '../machine/tools';

/** A connected socket is not enough: wait for fresh reports and the draft sync ([R266]). */
export function toolsLive(): boolean {
  return !isOffline() && toolsReady() && !toolSyncBusy();
}

/** Only local edits are independent of the controller's last reported program state. */
export function toolEditingLocked(): boolean {
  return !isOffline() && (!toolsLive() || ['Run', 'Hold', 'Door0', 'Door1'].includes(currentState.name));
}
