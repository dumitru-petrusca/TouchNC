import {beep} from '../ui/ui';
import {sendCommand} from '../http/http';
import {AlertDialog} from '../dialog/alertdlg';
import {translate} from '../translate.js';
import {setCurrentToolOffset} from './tools';
import {getAxisMachinePosition, setAxisPosition} from './machine';
import {preferences, PROBE_FEED, PROBE_MAX_TRAVEL, PROBE_OFFSET, PROBE_RETRACT, PROBE_TYPE} from '../config/preferences';
import {mmToCurrent} from './modal';

/**
 * Tool length measurement, either with a probe or by hand. The settings (method, plate thickness,
 * probe feed, max travel, retract) are preferences; the Tools page shows and edits them.
 *
 * Manual: the operator has moved Z down to touch the plate (or a feeler gauge); measuring sets the
 * tool's offset from the current Z and sets Z to the plate thickness.
 *
 * Probe: Z moves down at the probe feed until the probe triggers (G38.6), the contact position
 * gives the tool's offset, Z is set to 0 there and the tool retracts.
 */
export class Probe {
  private isProbing: boolean = false;

  isProbeMode = () => preferences.getSelect(PROBE_TYPE)?.getValue() != 'manual';

  measure() {
    const plate = preferences.floatSetting(PROBE_OFFSET).getValue();
    if (this.isProbeMode()) {
      this.isProbing = true;
      const travel = preferences.floatSetting(PROBE_MAX_TRAVEL).getValue();
      const feed = preferences.floatSetting(PROBE_FEED).getValue();
      sendCommand(`G38.6 Z-${travel} F${feed} P${plate}`).catch(reason => this.error(reason));
    } else {
      // the operator has already positioned Z at the touch point
      setCurrentToolOffset(getAxisMachinePosition('Z'));
      setAxisPosition("Z", mmToCurrent(plate));  // the tool is at the plate thickness
    }
  }

  public processProbeResult(response: string) {
    if (this.isProbing) {
      this.isProbing = false;
      const [_, coordsStr, status] = response.split(":").map(s => s.trim());
      if (parseInt(status) == 0) {
        this.error("")
      } else {
        let coords = coordsStr.split(",").map(s => parseFloat(s.trim()));
        setCurrentToolOffset(coords[2])
        setAxisPosition("Z", 0)
        sendCommand(`$J=G90 G21 F1000 Z${preferences.floatSetting(PROBE_RETRACT).getValue()}`);  // retract the tool
      }
    }
  }

  private error(reason: string) {
    this.isProbing = false;
    new AlertDialog(translate("Error"), reason);
    beep();
  }

  public isCurrentlyProbing(): boolean {
    return this.isProbing;
  }
}

export const probe = new Probe();
