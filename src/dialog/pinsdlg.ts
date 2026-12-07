import {panel} from '../ui/ui';
import {button} from '../ui/button';
import {css, cssClass} from '../ui/commonStyles';
import {closeModal, pushModal} from './modaldlg';
import {contentClass, modalClass} from './dialogStyles';
import {currentState} from '../machine/machine';
import {machineSettings} from '../config/machinesettings';
import {machineSettingsChannel, pinsChannel} from '../events/eventbus';
import {NO_PIN_TEXT, PinConfig} from '../config/esp32';

export interface PinSpec {
  /** Single-character code FluidNC reports in `Pn:` (see FluidNC Report.cpp / Control.cpp). */
  code: string
  name: string
  /** Safety/limit inputs highlight red when active; operational inputs (probe, cycle start, macros) highlight green. */
  alert: boolean
  /** config.yaml setting paths that map to this pin. */
  paths: string[]
}

export interface PinGroup {
  title: string
  pins: PinSpec[]
}

const axisLimitPaths = (axis: string) => [
  `/axes/${axis}/motor0/limit_neg_pin`,
  `/axes/${axis}/motor0/limit_pos_pin`,
  `/axes/${axis}/motor0/limit_all_pin`,
  `/axes/${axis}/motor1/limit_neg_pin`,
  `/axes/${axis}/motor1/limit_pos_pin`,
  `/axes/${axis}/motor1/limit_all_pin`,
];

export const PIN_GROUPS: PinGroup[] = [
  {
    title: 'Limits & Probe',
    pins: [
      {code: 'X', name: 'X Limit', alert: true, paths: axisLimitPaths('x')},
      {code: 'Y', name: 'Y Limit', alert: true, paths: axisLimitPaths('y')},
      {code: 'Z', name: 'Z Limit', alert: true, paths: axisLimitPaths('z')},
      {code: 'A', name: 'A Limit', alert: true, paths: axisLimitPaths('a')},
      {code: 'B', name: 'B Limit', alert: true, paths: axisLimitPaths('b')},
      {code: 'C', name: 'C Limit', alert: true, paths: axisLimitPaths('c')},
      {code: 'P', name: 'Probe', alert: false, paths: ['/probe/pin']},
      {code: 'T', name: 'Toolsetter', alert: false, paths: ['/probe/toolsetter_pin']},
    ],
  },
  {
    title: 'Control',
    pins: [
      {code: 'E', name: 'E-Stop', alert: true, paths: ['/control/estop_pin']},
      {code: 'F', name: 'Fault', alert: true, paths: ['/control/fault_pin']},
      {code: 'R', name: 'Reset', alert: true, paths: ['/control/reset_pin']},
      {code: 'D', name: 'Safety Door', alert: true, paths: ['/control/safety_door_pin']},
      {code: 'H', name: 'Feed Hold', alert: true, paths: ['/control/feed_hold_pin']},
      {code: 'S', name: 'Cycle Start', alert: false, paths: ['/control/cycle_start_pin']},
      {code: 'O', name: 'Homing', alert: false, paths: ['/control/homing_button_pin']},
    ],
  },
  {
    title: 'Macros',
    pins: [
      {code: '0', name: 'Macro 0', alert: false, paths: ['/control/macro0_pin']},
      {code: '1', name: 'Macro 1', alert: false, paths: ['/control/macro1_pin']},
      {code: '2', name: 'Macro 2', alert: false, paths: ['/control/macro2_pin']},
      {code: '3', name: 'Macro 3', alert: false, paths: ['/control/macro3_pin']},
    ],
  },
];

const KNOWN_CODES = new Set(PIN_GROUPS.flatMap(g => g.pins.map(p => p.code)));

export function parseActivePins(pins: string): Set<string> {
  const active = new Set<string>();
  for (const ch of (pins || '').trim()) {
    active.add(ch);
  }
  return active;
}

/** Returns the configured GPIO assignment(s) for a pin from config.yaml, if loaded. */
export function configuredGpio(spec: PinSpec): string[] {
  const result: string[] = [];
  for (const path of spec.paths) {
    const setting = machineSettings.get<PinConfig>(path);
    if (setting && setting.isConfigured()) {
      const val = String(setting.getValue() ?? '').trim();
      if (val && val.toUpperCase() != NO_PIN_TEXT && !result.includes(val)) {
        result.push(val);
      }
    }
  }
  return result;
}

interface PinCard {
  spec: PinSpec
  card: HTMLElement
  gpio: HTMLElement
  status: HTMLElement
}

/**
 * Live diagnostic dialog showing every input pin FluidNC can report in `Pn:`, its configured GPIO
 * (from config.yaml), its real-time state, and a latched "seen" indicator for intermittent glitches.
 */
export class PinsDialog {
  private readonly cards = new Map<string, PinCard>()
  private readonly seen = new Set<string>()
  private readonly summaryEl: HTMLElement
  private readonly extraSection: HTMLElement
  private readonly extraGrid: HTMLElement
  private readonly clearBtn: HTMLButtonElement
  private readonly onPins = () => this.refresh()
  private readonly onSettings = () => this.refreshConfig()

  constructor() {
    this.summaryEl = panel('pins-summary', summaryClass, '');
    const header = panel('', headerRowClass, [
      panel('', headerTitleClass, 'Input Pins'),
      this.summaryEl,
    ]);

    const body = panel('pins-body', bodyClass);
    for (const group of PIN_GROUPS) {
      body.appendChild(panel('', groupTitleClass, group.title));
      const grid = panel('', pinGridClass);
      for (const spec of group.pins) {
        const card = this.makeCard(spec);
        this.cards.set(spec.code, card);
        grid.appendChild(card.card);
      }
      body.appendChild(grid);
    }

    this.extraGrid = panel('pins-extra-grid', pinGridClass);
    this.extraSection = panel('pins-extra', extraSectionClass, [
      panel('', groupTitleClass, 'Other'),
      this.extraGrid,
    ]);
    this.extraSection.style.display = 'none';
    body.appendChild(this.extraSection);

    this.clearBtn = button('pins-clear', 'Clear', 'Clear triggered pin history', () => {
      this.seen.clear();
      this.refresh();
    }, '', footerBtnClass);
    const closeBtn = button('pins-close', 'Close', 'Close', () => closeModal(''), '', footerBtnClass);
    const footer = panel('', footerRowClass, [
      panel('', hintClass, 'Updates live \u00b7 amber marks any pin triggered while open'),
      panel('', footerButtonsClass, [this.clearBtn, closeBtn]),
    ]);

    const content = panel('pins-dialog', contentClass.plus(pinsDialogClass), [header, body, footer]);
    const dialog = panel('pins-modal', modalClass.plus(pinsModalClass), content);
    dialog.onclick = e => {
      if (e.target === dialog) {
        closeModal('');
      }
    };

    document.body.appendChild(dialog);
    pinsChannel.register(this.onPins, 'pins-dialog');
    machineSettingsChannel.register(this.onSettings, 'pins-dialog');
    pushModal(dialog, () => {
      pinsChannel.unregister(this.onPins);
      machineSettingsChannel.unregister(this.onSettings);
      dialog.remove();
    });

    this.refreshConfig();
    this.refresh();
  }

  private makeCard(spec: PinSpec): PinCard {
    const dot = panel('', dotClass);
    const code = panel('', codeClass, spec.code);
    const name = panel('', nameClass, spec.name);
    const top = panel('', cardTopClass, [dot, code, name]);

    const gpio = panel('', gpioClass, '');
    const status = panel('', statusTagClass, '');
    const bottom = panel('', cardBottomClass, [gpio, status]);

    const card = panel(`pin-card-${spec.code}`, pinCardClass, [top, bottom]);
    return {spec, card, gpio, status};
  }

  private refreshConfig() {
    const settingsLoaded = machineSettings.settings != undefined;
    this.cards.forEach(c => {
      const gpios = configuredGpio(c.spec);
      c.gpio.textContent = gpios.length > 0 ? gpios.join(', ') : (settingsLoaded ? 'not configured' : '\u2014');
      c.card.classList.toggle(unconfiguredClass.name, settingsLoaded && gpios.length == 0);
    });
  }

  private refresh() {
    const active = parseActivePins(currentState.pins);
    active.forEach(ch => this.seen.add(ch));

    this.cards.forEach((c, code) => {
      const isActive = active.has(code);
      const wasSeen = !isActive && this.seen.has(code);
      c.card.classList.toggle(activeAlertClass.name, isActive && c.spec.alert);
      c.card.classList.toggle(activeOkClass.name, isActive && !c.spec.alert);
      c.card.classList.toggle(seenClass.name, wasSeen);
      c.status.textContent = isActive ? 'ACTIVE' : wasSeen ? 'seen' : '';
    });

    // Surface any unexpected pin character FluidNC may report outside the standard table.
    const extras = [...new Set([...active, ...this.seen])].filter(ch => !KNOWN_CODES.has(ch));
    if (extras.length > 0) {
      this.extraSection.style.display = '';
      this.extraGrid.replaceChildren(...extras.map(ch => {
        const spec: PinSpec = {code: ch, name: `Pin ${ch}`, alert: true, paths: []};
        const c = this.makeCard(spec);
        const isActive = active.has(ch);
        c.gpio.textContent = 'reported';
        c.card.classList.toggle(activeAlertClass.name, isActive);
        c.card.classList.toggle(seenClass.name, !isActive);
        c.status.textContent = isActive ? 'ACTIVE' : 'seen';
        return c.card;
      }));
    } else {
      this.extraSection.style.display = 'none';
      this.extraGrid.replaceChildren();
    }

    if (active.size > 0) {
      const hasAlert = [...active].some(ch => this.cards.get(ch)?.spec.alert ?? true);
      this.summaryEl.textContent = `Active: ${[...active].join(' ')}`;
      this.summaryEl.classList.toggle(summaryAlertClass.name, hasAlert);
      this.summaryEl.classList.toggle(summaryOkClass.name, !hasAlert);
    } else {
      this.summaryEl.textContent = 'All inactive';
      this.summaryEl.classList.remove(summaryAlertClass.name, summaryOkClass.name);
    }

    const hasLatchedOnly = [...this.seen].some(ch => !active.has(ch));
    this.clearBtn.disabled = !hasLatchedOnly;
  }
}

const pinsModalClass = cssClass("pinsModal", css`
  padding: clamp(16px, 12vh, 96px) 16px 16px;
  box-sizing: border-box;
`)

const pinsDialogClass = cssClass("pinsDialog", css`
  width: min(94vw, 940px);
  margin: 0 auto;
  padding: 14px;
  gap: 10px;
  box-sizing: border-box;
  border-radius: 6px;
`)

const headerRowClass = cssClass("pinsHeaderRow", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  background: var(--card-header);
  border: 1px solid var(--card-border);
  border-radius: 4px;
  padding: 6px 12px;
`)

const headerTitleClass = cssClass("pinsHeaderTitle", css`
  font-size: var(--text-normal);
  font-weight: 600;
  color: var(--text);
`)

const summaryClass = cssClass("pinsSummary", css`
  font-size: var(--text-small);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
`)

const summaryAlertClass = cssClass("pinsSummaryAlert", css`
  color: var(--msg-error);
  font-weight: 700;
`)

const summaryOkClass = cssClass("pinsSummaryOk", css`
  color: var(--msg-info);
  font-weight: 700;
`)

const bodyClass = cssClass("pinsBody", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 70vh;
  overflow-y: auto;
`)

const groupTitleClass = cssClass("pinsGroupTitle", css`
  font-size: 1.65rem;
  font-weight: 600;
  color: var(--muted);
  text-align: left;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  margin-top: 2px;
`)

const pinGridClass = cssClass("pinsGrid", css`
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
`)

const extraSectionClass = cssClass("pinsExtra", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
`)

const pinCardClass = cssClass("pinCard", css`
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 7px 10px;
  background: var(--card-bg);
  border: 2px solid var(--card-border);
  border-radius: 6px;
  text-align: left;
  min-width: 0;
  box-sizing: border-box;
  transition: border-color 120ms, background-color 120ms, opacity 120ms;
`)

const unconfiguredClass = cssClass("pinCardUnconfigured", css`
  opacity: 0.5;
`)

const activeAlertClass = cssClass("pinCardAlert", css`
  opacity: 1;
  border-color: #e03e3e;
  background: rgba(224, 62, 62, 0.22);
`)

const activeOkClass = cssClass("pinCardOk", css`
  opacity: 1;
  border-color: #3fa84f;
  background: rgba(63, 168, 79, 0.22);
`)

const seenClass = cssClass("pinCardSeen", css`
  opacity: 1;
  border-color: #e5a000;
  background: rgba(229, 160, 0, 0.14);
`)

const cardTopClass = cssClass("pinCardTop", css`
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
`)

const dotClass = cssClass("pinDot", css`
  width: 12px;
  height: 12px;
  border-radius: 50%;
  flex-shrink: 0;
  border: 2px solid var(--muted);
  box-sizing: border-box;
`)

cssClass("pinCardAlert .pinDot", css`
  background: #ff4d4d;
  border-color: #ff4d4d;
  box-shadow: 0 0 8px rgba(255, 77, 77, 0.85);
`)

cssClass("pinCardOk .pinDot", css`
  background: #4cd964;
  border-color: #4cd964;
  box-shadow: 0 0 8px rgba(76, 217, 100, 0.85);
`)

cssClass("pinCardSeen .pinDot", css`
  background: #ffb547;
  border-color: #ffb547;
`)

const codeClass = cssClass("pinCode", css`
  font-size: 2.0rem;
  font-weight: 700;
  min-width: 1.1em;
  color: var(--text);
`)

const nameClass = cssClass("pinName", css`
  font-size: 1.85rem;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const cardBottomClass = cssClass("pinCardBottom", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding-left: 20px;
  min-height: 1.6rem;
`)

const gpioClass = cssClass("pinGpio", css`
  font-size: 1.35rem;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const statusTagClass = cssClass("pinStatusTag", css`
  font-size: 1.25rem;
  font-weight: 700;
  letter-spacing: 0.03em;
  flex-shrink: 0;
`)

cssClass("pinCardAlert .pinStatusTag", css`
  color: var(--msg-error);
`)

cssClass("pinCardOk .pinStatusTag", css`
  color: var(--msg-info);
`)

cssClass("pinCardSeen .pinStatusTag", css`
  color: var(--msg-warning);
`)

const footerRowClass = cssClass("pinsFooter", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-top: 4px;
  border-top: 1px solid var(--row-sep);
`)

const hintClass = cssClass("pinsHint", css`
  font-size: 1.55rem;
  color: var(--muted);
  text-align: left;
`)

const footerButtonsClass = cssClass("pinsFooterBtns", css`
  display: flex;
  gap: 10px;
`)

const footerBtnClass = cssClass("pinsFooterBtn", css`
  width: auto;
  min-width: 100px;
  height: 44px;
  padding: 0 18px;
  font-size: var(--text-small);
`)
