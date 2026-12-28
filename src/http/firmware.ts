import {sendHttpRequest} from './http';
import {MILL} from '../machine/machineType';

// The controller's identity from `[ESP800]` ({firmware}, [R2]), and the machine type and axis count
// cached in localStorage so the UI can be built before the controller answers ([D14]).

export class Firmware {
  target = ""
  version = ""
  directSd = false
  primarySd = "/ext/"
  secondarySd = "/sd/"
  authentication = false
  port = 0  // the WebSocket port
  axes = -1
  machine = ""
  /** `# simulator:yes` in `[ESP800]`: the local Python simulator, never a real controller ([C4], [R315]). */
  simulator = false
  /** `# chip:` in `[ESP800]` (e.g. `esp32`, `esp32s3`; the user's FluidNC fork); empty when not reported. */
  chip = ""
}

export let firmware = new Firmware()

/**
 * Asks the controller for `[ESP800]` and keeps the parsed reply in `firmware`. Rejects when the
 * request fails or the reply names no WebSocket port ([R2]).
 */
export function requestFirmware(): Promise<Firmware> {
  const url = "/command?plain=" + encodeURIComponent("[ESP800]");
  return sendHttpRequest(url).then(response => {
    const fw = parseFirmwareData(response);
    if (!(fw.port > 0)) {
      throw new Error(`Firmware parsing error: ${response}`);
    }
    console.log("Firmware:   " + response);
    console.log("Machine:   " + fw.machine);
    firmware = fw;
    return fw;
  });
}

// FW version: FluidNC v3.9.6 (my-changes-2-b56d776d-dirty) # FW target:grbl-embedded  #
// FW HW:Direct SD  # primary sd:/sd # secondary sd:none  # authentication:no # webcommunication: Sync: 81 # meta:a=b,c=d # axis:3
export function parseFirmwareData(response: string, pairDelimiter = "#", keyValDelimiter = ":", fw = new Firmware()): Firmware {
  for (const sections of response.split(pairDelimiter).map(s => s.trim())) {
    let [name, value, value2] = sections.split(keyValDelimiter).map(s => s.trim());
    if (name == "FW version") {
      fw.version = value
    } else if (name == "FW target") {
      fw.target = value
    } else if (name == "FW HW") {
      fw.directSd = value.toLowerCase() == "direct sd";
    } else if (name == "primary sd") {
      fw.primarySd = value.toLowerCase();
    } else if (name == "secondary sd") {
      fw.secondarySd = value.toLowerCase();
    } else if (name == "authentication") {
      fw.authentication = value == "yes";
    } else if (name == "webcommunication") {
      // FluidNC always reports "webcommunication: Sync: <port>" (WebUI/WifiConfig.cpp): the WebSocket is on
      // its own port. ESP3D's "Async" mode (a WebSocket on the HTTP port) doesn't exist in FluidNC.
      fw.port = parseInt(value2);
    } else if (name == "axis") {
      fw.axes = parseInt(value)
    } else if (name == "meta") {
      parseFirmwareData(value, ",", "=", fw)
    } else if (name == "simulator" && pairDelimiter == "#") {
      // only this top-level key counts; never inferred from the version string ([C4])
      fw.simulator = value == "yes"
    } else if (name == "chip" && pairDelimiter == "#") {
      fw.chip = value.toLowerCase()
    } else if (name == "machine") { // meta
      fw.machine = value
    }
  }
  if (fw.machine == "") {
    fw.machine = MILL
  }
  return fw;
}

/** The machine type and axis count the UI is built with. */
export interface MachineIdentity {
  machine: string
  axes: number
}

const MACHINE_KEY = 'touchnc.machine';

/** The machine type and axis count last reported by a controller; `MILL` with 3 axes the first time. */
export function cachedMachine(): MachineIdentity {
  try {
    const js = JSON.parse(localStorage.getItem(MACHINE_KEY) ?? 'null');
    if (js && typeof js.machine == 'string' && js.machine != '' && Number.isInteger(js.axes)) {
      return {machine: js.machine, axes: js.axes};
    }
  } catch (e) {
    // no or unreadable cache: the defaults
  }
  return {machine: MILL, axes: 3};
}

/** Remembers the controller's machine type and axis count; whether the cache now holds them. */
export function cacheMachine(m: MachineIdentity): boolean {
  try {
    localStorage.setItem(MACHINE_KEY, JSON.stringify({machine: m.machine, axes: m.axes}));
  } catch (e) {
    return false;
  }
  const now = cachedMachine();
  return now.machine == m.machine && now.axes == m.axes;
}
