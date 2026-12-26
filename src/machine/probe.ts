import {beep} from '../ui/feedback';
import {sendCommand} from '../http/http';
import {AlertDialog} from '../dialog/alertdlg';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {
  referenceToolNumber, sameHeightMeasurement, sameHeightMessage, setCurrentToolOffset, toolReferenceRequired, toolsReady,
  toolSyncBusy,
} from './tools';
import {getAxisMachinePosition, refuseIfMotionBlocked, setAxisPosition} from './machine';
import {preferences, PROBE_FEED, PROBE_MAX_TRAVEL, PROBE_OFFSET, PROBE_RETRACT, PROBE_TYPE} from '../config/preferences';
import {currentModal, mmToCurrent} from './modal';
import {resetChannel} from '../events/eventbus';

/**
 * Tool length measurement, either with a probe or by hand. The settings (method, plate thickness,
 * probe feed, max travel, retract) are preferences; the Tools page shows and edits them.
 *
 * Manual: the operator has moved Z down to touch the plate (or a feeler gauge); measuring sets the
 * tool's offset from the current Z and sets Z to the plate thickness.
 *
 * Probe: Z moves down at the probe feed until the probe triggers (G38.6), which sets work Z to
 * the plate thickness at contact; the contact position gives the tool's offset and the tool
 * retracts incrementally above the touch point.
 */
export class Probe {
  private isProbing: boolean = false;
  private timeout?: ReturnType<typeof setTimeout>;

  isProbeMode = () => preferences.getSelect(PROBE_TYPE)?.getValue() != 'manual';

  measure() {
    // No probing or measuring while E-Stop/Fault is active or in alarm ([R63], [R64], [R360])
    if (refuseIfMotionBlocked()) return;
    if (!toolsReady() || toolSyncBusy() || (toolReferenceRequired() && currentModal.tool != referenceToolNumber())) return;
    const plate = preferences.floatSetting(PROBE_OFFSET).getValue();
    if (this.isProbeMode()) {
      this.isProbing = true;
      const travel = preferences.floatSetting(PROBE_MAX_TRAVEL).getValue();
      const feed = preferences.floatSetting(PROBE_FEED).getValue();
      this.armTimeout(travel, feed);
      // an error reply fails the probe; a reset or disconnect has already cancelled it (no second dialog)
      sendCommand(`G38.6 Z-${travel} F${feed} P${plate}`).catch(reason => this.isProbing && this.error(String(reason)));
    } else {
      // the operator has already positioned Z at the touch point
      const z = getAxisMachinePosition('Z');
      const n = currentModal.tool;
      // Same height as the reference or the previous tool: Z was probably not moved to this tool's touch point ([R361], [M92])
      const same = sameHeightMeasurement(n, z);
      if (same) {
        new ConfirmDialog(sameHeightMessage(n, same), () => this.measureManually(z, plate),
            {title: 'Same height', confirmLabel: 'Measure anyway', cancelLabel: 'Cancel', danger: true});
        return;
      }
      this.measureManually(z, plate);
    }
  }

  /** Records the manual measurement at machine Z `z` and sets work Z to the plate thickness ([R64]). */
  private measureManually(z: number, plate: number) {
    const done = setCurrentToolOffset(z);
    const setZ = () => setAxisPosition("Z", mmToCurrent(plate), {allowNonReference: true});  // the tool is at the plate thickness
    if (done && typeof done.then == 'function') {
      void done.then(ok => { if (ok !== false) setZ(); }, () => {});
    } else {
      setZ();
    }
  }

  public processProbeResult(response: string) {
    if (this.isProbing) {
      this.clearState();
      const [_, coordsStr, status] = response.split(":").map(s => s.trim());
      if (parseInt(status) == 0) {
        this.error("Probe failed")
      } else {
        let coords = coordsStr.split(",").map(s => parseFloat(s.trim()));
        const plate = preferences.floatSetting(PROBE_OFFSET).getValue();
        const retract = preferences.floatSetting(PROBE_RETRACT).getValue();
        const fixWorkZ = currentModal.tool >= 1 && currentModal.tool != referenceToolNumber();
        const done = setCurrentToolOffset(coords[2]);
        const finish = (ok: boolean) => {
          if (ok && fixWorkZ) {
            // FluidNC's G38.6 ... P<plate> computes G54 Z ignoring TLO; rewrite G54 Z with the new G43.1 active.
            setAxisPosition('Z', mmToCurrent(plate), {allowNonReference: true});
          }
          // G38.6 ... P<plate> (plus G10 L20 above for non-reference tools) set work Z = plate; retract above it.
          sendCommand(`$J=G91 G21 F1000 Z${retract}`);
        };
        if (done && typeof done.then == 'function') {
          void done.then(ok => finish(ok !== false), () => finish(false));
        } else {
          finish(true);
        }
      }
    }
  }

  /** Clears an in-flight probe (on alarm, error, reset, disconnect, or timeout). */
  public cancel(reason?: string) {
    if (!this.isProbing) {
      return;
    }
    this.clearState();
    if (reason) {
      new AlertDialog("Error", reason);
      beep();
    }
  }

  private armTimeout(travel: number, feed: number) {
    this.clearTimeout();
    const expectedMs = feed > 0 ? (Math.abs(travel) / feed) * 60_000 : 30_000;
    const timeoutMs = Math.max(30_000, Math.min(expectedMs + 15_000, 300_000));
    this.timeout = setTimeout(() => this.cancel("Probe timed out"), timeoutMs);
  }

  private clearTimeout() {
    if (this.timeout != undefined) {
      clearTimeout(this.timeout);
      this.timeout = undefined;
    }
  }

  private clearState() {
    this.isProbing = false;
    this.clearTimeout();
  }

  private error(reason: string) {
    this.clearState();
    new AlertDialog("Error", reason);
    beep();
  }

  public isCurrentlyProbing(): boolean {
    return this.isProbing;
  }
}

export const probe = new Probe();

/** Registers the probe's event listeners. Called once, by main.ts at startup. */
export function initProbe() {
  resetChannel.register(() => probe.cancel());
}
