import {currentState} from '../machine/machine';
import {isOffline} from '../http/connection';
import {isProgramRunning} from './ui';
import {LOCKED_WHILE_RUNNING} from './menu';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {messages} from '../messages/messages';

/** The Electron app's bridge to put the computer to sleep (`preload.js`, [C3]). */
interface SystemBridge {
  sleep(): Promise<{ ok: boolean, error?: string }>
}

const bridge = (): SystemBridge | undefined => (window as any).touchncSystem;

/** States in which the machine moves or holds mid-motion: no sleeping then ([R401]). */
const MOVING_STATES = ['Run', 'Jog', 'Home', 'Hold', 'Door0', 'Door1'];

export const SLEEP_CONFIRM = 'Put the computer to sleep? Touch the screen or press a key to wake it.';
export const MOVING_REASON = 'Machine is moving';
export const sleepFailed = (error: string) => `Cannot put the computer to sleep: ${error}`;

/** Only the Electron app can put the computer to sleep: the item is hidden in a browser ([R401]). */
export function computerSleepAvailable(): boolean {
  return typeof bridge()?.sleep == 'function';
}

/** Why the computer may not sleep now ([R401]): a program runs or the machine moves (while connected). */
export function computerSleepBlockReason(): string | undefined {
  if (isOffline()) return undefined;
  if (isProgramRunning()) return LOCKED_WHILE_RUNNING;
  if (MOVING_STATES.includes(currentState.name)) return MOVING_REASON;
  return undefined;
}

/** `Sleep computer` ([R401]): asks, then suspends the computer; a failure is logged as an error. */
export function sleepComputer() {
  if (!computerSleepAvailable() || computerSleepBlockReason()) return;
  new ConfirmDialog(SLEEP_CONFIRM, () => {
    // the machine may have started moving while the dialog was open
    if (computerSleepBlockReason()) return;
    bridge()!.sleep().then(
        r => {
          if (!r?.ok) messages.error(sleepFailed(r?.error ?? 'unknown error'));
        },
        e => messages.error(sleepFailed(String(e?.message ?? e))));
  }, {title: 'Sleep computer', confirmLabel: 'Sleep', cancelLabel: 'Cancel', danger: false});
}
