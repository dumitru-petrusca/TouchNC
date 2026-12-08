import {label, panel} from '../ui/ui';
import {closeModal} from './modaldlg';
import {Consumer} from '../common/common';
import {DialogShell} from './dialogShell';
import {css, cssClass} from '../ui/commonStyles';
import {AlertDialog} from './alertdlg';
import {sendHttpRequest} from '../http/http';
import {MILL} from '../machine/machine';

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
}

export let firmware = new Firmware()

export class ConnectDialog {
  onSuccess?: Consumer<Firmware>

  constructor(onConnect?: Consumer<Firmware>) {
    this.onSuccess = onConnect
    // A bare card (no header or footer) that the user can't dismiss: enableUI() closes it once the
    // socket is open.
    new DialogShell({
      body: [
        panel("", connectingDotClass),
        label("", "Connecting to FluidNC\u2026", connectingClass),
      ],
      contentCss: connectingCardClass,
      onDismiss: () => {},
    })
    if (onConnect != null) {
      const url = "/command?plain=" + encodeURIComponent("[ESP800]");
      sendHttpRequest(url)
          .then(response => this.connectSuccess(response))
          .catch(reason => new AlertDialog(`Firmware Identification Error`, reason))
    }
  }

  connectSuccess(response: string) {
    firmware = parseFirmwareData(response)
    if (firmware) {
      console.log("Firmware:   " + response);
      console.log("Machine:   " + firmware.machine);
      this.onSuccess?.(firmware)
    } else {
      console.log(response);
      new AlertDialog(`Firmware parsing error: `, response);
    }
  }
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
    } else if (name == "machine") { // meta
      fw.machine = value
    }
  }
  if (fw.machine == "") {
    fw.machine = MILL
  }
  return fw;
}

export function disableUI() {
  console.log(`WebSocket unresponsive, reconnecting...`);
  new ConnectDialog()
}

export function enableUI() {
  closeModal("Connection successful");
}

export const connectingCardClass = cssClass("connectingCard", css`
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 14px;
  width: min(90vw, 420px);
  padding: 24px 28px;
`)

const connectingDotClass = cssClass("connectingDot", css`
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: #337AB7;
  box-shadow: 0 0 10px rgba(51, 122, 183, 0.8);
  flex-shrink: 0;
`)

export const connectingClass = cssClass("connecting", css`
  font-size: var(--text-normal);
  font-weight: 600;
  color: var(--text);
  text-align: center;
`)
