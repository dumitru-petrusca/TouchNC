import {panel} from '../ui/ui';
import {css, cssClass} from '../ui/commonStyles';
import {DialogShell, dialogButton} from './dialogShell';
import {emptyStateClass, sectionTitleClass, subtitleClass} from './dialogStyles';
import {setStorageBar, storageBar} from './storageBar';
import {sendHttpRequest} from '../http/http';
import {FS, FSResponse, FSType, toSizeString} from '../fs/fs';
import {SettingGroup} from '../config/settings';
import {machineSettings} from '../config/machinesettings';
import {axisCount, currentState, LATHE, machine} from '../machine/machine';
import {stateColors} from '../ui/stateColors';

export const WEB_UI_VERSION = 'TouchNC 0.1';

/**
 * Parses FluidNC's `[ESP420]plain` response into key/value entries.
 * Handles both `Key: Value` lines and `[MSG:Mode=STA:SSID=...:IP=...:MAC=...]` / `[MSG:No Wifi]` lines.
 */
export function parseEsp420(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of (text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line == 'ok') {
      continue;
    }
    if (line.startsWith('[MSG:') && line.endsWith(']')) {
      const inner = line.slice(5, -1).trim();
      if (!inner.includes('=')) {
        map.set('WiFi', inner);
        continue;
      }
      for (const part of inner.split(':')) {
        const eq = part.indexOf('=');
        if (eq > 0) {
          map.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
        }
      }
    } else {
      const colon = line.indexOf(':');
      if (colon > 0) {
        map.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
      }
    }
  }
  return map;
}

function cleanValue(val: unknown): string {
  const s = val == undefined ? '' : String(val).trim();
  return !s || s == 'undefined' || s == 'null' ? '' : s;
}

function parseTempC(raw: string): number | undefined {
  const m = raw.match(/([-+]?\d+(?:\.\d+)?)/);
  return m ? parseFloat(m[1]) : undefined;
}

function formatTemp(raw: string): string {
  const n = parseTempC(raw);
  return n != undefined ? `${n.toFixed(1)} \u00b0C` : raw;
}

function formatFreq(raw: string): string {
  return raw.replace(/(\d+)\s*mhz/i, '$1 MHz');
}

function kvRow(labelText: string, valueText: string, extraValClass?: { name: string }): HTMLElement {
  const valEl = panel('', valClass, valueText || '\u2014');
  if (!valueText) {
    valEl.classList.add(valMutedClass.name);
  } else if (extraValClass) {
    valEl.classList.add(extraValClass.name);
  }
  return panel('', kvRowClass, [
    panel('', keyClass, labelText),
    valEl,
  ]);
}

function storageRow(name: string, fsResult: PromiseSettledResult<FSResponse>): HTMLElement {
  if (fsResult.status != 'fulfilled') {
    const reason = cleanValue(fsResult.reason instanceof Error ? fsResult.reason.message : fsResult.reason) || 'Unavailable';
    return panel('', storageBlockClass, [
      panel('', storageHeaderClass, [
        panel('', storageNameClass, name),
        panel('', valMutedClass, reason),
      ]),
    ]);
  }

  const bar = storageBar();
  const {free, total, percent} = setStorageBar(bar, fsResult.value.used, fsResult.value.total);
  return panel('', storageBlockClass, [
    panel('', storageHeaderClass, [
      panel('', storageNameClass, name),
      panel('', storageStatsClass, `${toSizeString(free)} free / ${toSizeString(total)} (${percent}% used)`),
    ]),
    bar,
  ]);
}

export class StatusDialog {
  private readonly bodyEl: HTMLElement
  private readonly machineBadgeEl: HTMLElement
  private readonly statePillEl: HTMLElement
  private readonly updatedEl: HTMLElement
  private readonly refreshBtn: HTMLButtonElement
  private closed = false

  constructor() {
    this.machineBadgeEl = panel('status-machine-badge', subtitleClass, '');
    this.statePillEl = panel('status-state-pill', statePillClass, '');

    this.bodyEl = panel('status-values', bodyGridClass, [
      panel('', emptyStateClass.plus(loadingClass), 'Loading system information\u2026'),
    ]);

    this.updatedEl = panel('status-updated');
    this.refreshBtn = dialogButton('status-refresh', 'Refresh', () => this.load(), 'normal', 'Refresh system properties');

    const shell = new DialogShell({
      title: 'System Properties',
      subtitle: this.machineBadgeEl,
      headerRight: [this.statePillEl, panel('', uiVerClass, WEB_UI_VERSION)],
      body: this.bodyEl,
      footerInfo: this.updatedEl,
      actions: [this.refreshBtn, dialogButton('status-close', 'Close', () => shell.close())],
      size: 'large',
      id: 'status-modal',
      contentId: 'status-dialog',
      contentCss: statusDialogClass,
      onClosed: () => this.closed = true,
    });

    this.syncHeaderState();
    this.load();
  }

  private syncHeaderState() {
    const typeLabel = machine == LATHE ? 'Lathe' : 'Mill';
    this.machineBadgeEl.textContent = `${typeLabel} \u00b7 ${axisCount} axes`;

    const st = currentState.name || 'Idle';
    const colors = stateColors(st);
    this.statePillEl.textContent = st;
    this.statePillEl.style.backgroundColor = colors.background;
    this.statePillEl.style.color = colors.color;
  }

  private load() {
    this.refreshBtn.disabled = true;
    this.updatedEl.textContent = 'Refreshing\u2026';

    Promise.allSettled([
      sendHttpRequest('/command?plain=' + encodeURIComponent('[ESP420]plain')),
      new FS(FSType.SDCard).loadFiles(),
      new FS(FSType.Local).loadFiles(),
      machineSettings.load(),
    ]).then(([esp, sdFS, localFS, settings]) => {
      if (this.closed) {
        return;
      }
      this.render(
          esp as PromiseSettledResult<string>,
          sdFS as PromiseSettledResult<FSResponse>,
          localFS as PromiseSettledResult<FSResponse>,
          settings as PromiseSettledResult<SettingGroup>,
      );
      this.refreshBtn.disabled = false;
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      this.updatedEl.textContent = `Updated ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    });
  }

  private render(
      esp: PromiseSettledResult<string>,
      sdFS: PromiseSettledResult<FSResponse>,
      localFS: PromiseSettledResult<FSResponse>,
      settings: PromiseSettledResult<SettingGroup>,
  ) {
    this.syncHeaderState();
    const v = esp.status == 'fulfilled' ? parseEsp420(esp.value) : new Map<string, string>();
    const cfg = settings.status == 'fulfilled' ? settings.value : machineSettings.settings;

    const machineName = cleanValue(cfg?.getSetting('/name')?.getValue()) || 'FluidNC';
    const boardName = cleanValue(cfg?.getSetting('/board')?.getValue());
    const typeLabel = machine == LATHE ? 'Lathe' : 'Mill';
    this.machineBadgeEl.textContent = `${machineName} \u00b7 ${typeLabel} (${axisCount}-axis)`;

    // 1. Machine & Firmware card
    const fwVersion = cleanValue(v.get('FW version'));
    const sdk = cleanValue(v.get('SDK'));
    const machineRows: HTMLElement[] = [
      kvRow('Machine', machineName),
      kvRow('Board', boardName),
      kvRow('Firmware', fwVersion || (esp.status == 'rejected' ? 'Unavailable' : '')),
      kvRow('SDK', sdk),
    ];

    // 2. Hardware & Memory card
    const freq = cleanValue(v.get('CPU Frequency'));
    const cores = cleanValue(v.get('CPU Cores'));
    const cpuSummary = [freq ? formatFreq(freq) : '', cores ? `${cores} ${cores == '1' ? 'core' : 'cores'}` : ''].filter(Boolean).join(' \u00b7 ');
    const tempRaw = cleanValue(v.get('CPU Temperature'));
    const tempVal = parseTempC(tempRaw);
    const tempClass = tempVal != undefined && tempVal >= 80 ? valDangerClass
        : tempVal != undefined && tempVal >= 65 ? valWarnClass : undefined;
    const chipId = cleanValue(v.get('Chip ID'));
    const freeMem = cleanValue(v.get('Free memory'));
    const flashSize = cleanValue(v.get('Flash Size'));

    const hwRows: HTMLElement[] = [
      kvRow('CPU', cpuSummary),
      kvRow('Temperature', tempRaw ? formatTemp(tempRaw) : '', tempClass),
      kvRow('Free RAM', freeMem),
      kvRow('Flash / Chip', [flashSize, chipId ? `ID ${chipId}` : ''].filter(Boolean).join(' \u00b7 ')),
    ];

    // 3. Network card
    const mode = cleanValue(v.get('Mode'));
    const ssid = cleanValue(v.get('SSID'));
    const netStatus = cleanValue(v.get('Status'));
    const ip = cleanValue(v.get('IP')) || cleanValue(cfg?.getSetting('/w5500/ip')?.getValue());
    const mac = cleanValue(v.get('MAC'));
    const wifiNote = cleanValue(v.get('WiFi'));

    const connLabel = [mode, netStatus].filter(Boolean).join(' \u00b7 ') || wifiNote || (ip ? 'Connected' : '');
    const netRows: HTMLElement[] = [
      kvRow('Connection', connLabel, netStatus == 'Connected' ? valOkClass : undefined),
    ];
    if (ssid) {
      netRows.push(kvRow('SSID', ssid));
    }
    netRows.push(
        kvRow('IP Address', ip, valMonoClass),
        kvRow('MAC Address', mac, valMonoClass),
    );

    // 4. Storage card
    const storageRows: HTMLElement[] = [
      storageRow('Local FS', localFS),
      storageRow('SD Card', sdFS),
    ];

    this.bodyEl.replaceChildren(
        this.makeCard('Machine & Firmware', machineRows),
        this.makeCard('Hardware & Memory', hwRows),
        this.makeCard('Network', netRows),
        this.makeCard('Storage', storageRows),
    );
  }

  private makeCard(title: string, children: HTMLElement[]): HTMLElement {
    return panel('', cardClass, [
      panel('', sectionTitleClass.plus(cardTitleClass), title),
      panel('', cardBodyClass, children),
    ]);
  }
}

const statusDialogClass = cssClass("statusDialog", css`
  width: min(94vw, 840px);
`)

const statePillClass = cssClass("statusStatePill", css`
  padding: 2px 10px;
  border-radius: var(--radius-sm);
  font-size: 1.55rem;
  font-weight: 700;
  line-height: 1.4;
`)

const uiVerClass = cssClass("statusUiVer", css`
  font-size: 1.55rem;
  color: var(--muted);
  white-space: nowrap;
`)

const bodyGridClass = cssClass("statusBodyGrid", css`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
`)

const loadingClass = cssClass("statusLoading", css`
  grid-column: 1 / -1;
`)

const cardClass = cssClass("statusCard", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-md);
  min-width: 0;
  box-sizing: border-box;
`)

const cardTitleClass = cssClass("statusCardTitle", css`
  padding-bottom: 5px;
  border-bottom: 1px solid var(--row-sep);
`)

const cardBodyClass = cssClass("statusCardBody", css`
  display: flex;
  flex-direction: column;
  gap: 7px;
`)

const kvRowClass = cssClass("statusKvRow", css`
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
`)

const keyClass = cssClass("statusKey", css`
  font-size: 1.65rem;
  color: var(--muted);
  text-align: left;
  white-space: nowrap;
  flex-shrink: 0;
`)

const valClass = cssClass("statusVal", css`
  font-size: 1.7rem;
  font-weight: 500;
  color: var(--text);
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
`)

const valMutedClass = cssClass("statusValMuted", css`
  color: var(--muted);
  font-weight: 400;
`)

const valMonoClass = cssClass("statusValMono", css`
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 1.55rem;
`)

const valOkClass = cssClass("statusValOk", css`
  color: var(--msg-info);
  font-weight: 600;
`)

const valWarnClass = cssClass("statusValWarn", css`
  color: var(--msg-warning);
  font-weight: 600;
`)

const valDangerClass = cssClass("statusValDanger", css`
  color: var(--msg-error);
  font-weight: 700;
`)

const storageBlockClass = cssClass("statusStorageBlock", css`
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 4px 0;
`)

const storageHeaderClass = cssClass("statusStorageHeader", css`
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
`)

const storageNameClass = cssClass("statusStorageName", css`
  font-size: 1.65rem;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
`)

const storageStatsClass = cssClass("statusStorageStats", css`
  font-size: 1.5rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
`)

