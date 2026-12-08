import {panel} from '../ui/ui';
import {button} from '../ui/button';
import {css, cssClass} from '../ui/commonStyles';
import {closeModal, pushModal} from './modaldlg';
import {contentClass, modalClass} from './dialogStyles';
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

  const total = Math.max(0, fsResult.value.total);
  const used = Math.max(0, Math.min(total, fsResult.value.used));
  const free = Math.max(0, total - used);
  const pct = total > 0 ? Math.round((used / total) * 100) : 0;

  const fill = panel('', barFillClass);
  fill.style.width = `${pct}%`;
  if (pct >= 90) {
    fill.classList.add(barDangerClass.name);
  } else if (pct >= 75) {
    fill.classList.add(barWarnClass.name);
  }

  return panel('', storageBlockClass, [
    panel('', storageHeaderClass, [
      panel('', storageNameClass, name),
      panel('', storageStatsClass, `${toSizeString(free)} free / ${toSizeString(total)} (${pct}% used)`),
    ]),
    panel('', barTrackClass, fill),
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
    this.machineBadgeEl = panel('status-machine-badge', headerSubtitleClass, '');
    this.statePillEl = panel('status-state-pill', statePillClass, '');

    const header = panel('', headerRowClass, [
      panel('', headerLeftClass, [
        panel('', headerTitleClass, 'System Properties'),
        this.machineBadgeEl,
      ]),
      panel('', headerRightClass, [
        this.statePillEl,
        panel('', uiVerClass, WEB_UI_VERSION),
      ]),
    ]);

    this.bodyEl = panel('status-values', bodyGridClass, [
      panel('', loadingClass, 'Loading system information\u2026'),
    ]);

    this.updatedEl = panel('status-updated', updatedClass, '');
    this.refreshBtn = button('status-refresh', 'Refresh', 'Refresh system properties', () => this.load(), '', footerBtnClass);
    const closeBtn = button('status-close', 'Close', 'Close', () => closeModal(''), '', footerBtnClass);

    const footer = panel('', footerRowClass, [
      this.updatedEl,
      panel('', footerBtnsClass, [this.refreshBtn, closeBtn]),
    ]);

    const content = panel('status-dialog', contentClass.plus(statusDialogClass), [header, this.bodyEl, footer]);
    const dialog = panel('status-modal', modalClass.plus(statusModalClass), content);
    dialog.onclick = e => {
      if (e.target === dialog) {
        closeModal('');
      }
    };

    document.body.appendChild(dialog);
    pushModal(dialog, () => {
      this.closed = true;
      dialog.remove();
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
      panel('', cardTitleClass, title),
      panel('', cardBodyClass, children),
    ]);
  }
}

const statusModalClass = cssClass("statusModal", css`
  padding: clamp(16px, 12vh, 96px) 16px 16px;
  box-sizing: border-box;
`)

const statusDialogClass = cssClass("statusDialog", css`
  width: min(94vw, 840px);
  margin: 0 auto;
  padding: 14px;
  gap: 12px;
  box-sizing: border-box;
  border-radius: 6px;
`)

const headerRowClass = cssClass("statusHeaderRow", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  background: var(--card-header);
  border: 1px solid var(--card-border);
  border-radius: 4px;
  padding: 8px 12px;
`)

const headerLeftClass = cssClass("statusHeaderLeft", css`
  display: flex;
  align-items: baseline;
  gap: 12px;
  min-width: 0;
`)

const headerTitleClass = cssClass("statusHeaderTitle", css`
  font-size: var(--text-normal);
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
`)

const headerSubtitleClass = cssClass("statusHeaderSub", css`
  font-size: 1.7rem;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const headerRightClass = cssClass("statusHeaderRight", css`
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
`)

const statePillClass = cssClass("statusStatePill", css`
  padding: 2px 10px;
  border-radius: 4px;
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
  padding: 36px 12px;
  font-size: 1.9rem;
  color: var(--muted);
  text-align: center;
`)

const cardClass = cssClass("statusCard", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 6px;
  min-width: 0;
  box-sizing: border-box;
`)

const cardTitleClass = cssClass("statusCardTitle", css`
  font-size: 1.45rem;
  font-weight: 700;
  color: var(--muted);
  text-align: left;
  text-transform: uppercase;
  letter-spacing: 0.05em;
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

const barTrackClass = cssClass("statusBarTrack", css`
  width: 100%;
  height: 9px;
  border-radius: 5px;
  background: var(--row-sep);
  overflow: hidden;
`)

const barFillClass = cssClass("statusBarFill", css`
  height: 100%;
  min-width: 2px;
  border-radius: 5px;
  background: #337AB7;
  transition: width 160ms ease;
`)

const barWarnClass = cssClass("statusBarWarn", css`
  background: #e5a000;
`)

const barDangerClass = cssClass("statusBarDanger", css`
  background: #e03e3e;
`)

const footerRowClass = cssClass("statusFooterRow", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-top: 6px;
  border-top: 1px solid var(--row-sep);
`)

const updatedClass = cssClass("statusUpdated", css`
  font-size: 1.5rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
`)

const footerBtnsClass = cssClass("statusFooterBtns", css`
  display: flex;
  gap: 10px;
`)

const footerBtnClass = cssClass("statusFooterBtn", css`
  width: auto;
  min-width: 104px;
  height: 44px;
  padding: 0 18px;
  font-size: var(--text-small);
`)
