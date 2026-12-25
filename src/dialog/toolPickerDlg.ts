import {panel, element} from '../ui/ui';
import {css, cssClass} from '../ui/commonStyles';
import {DialogShell, dialogButton} from './dialogShell';
import {subtitleClass} from './dialogStyles';
import {
  checkToolOffsetConsistency, formatSignedOffset, isEmpty, isMeasured, isProbeTool,
  loadTool, referenceToolNumber, TOOL_COUNT, toolDisplayName, tools, toolsReady, toolSyncBusy,
} from '../machine/tools';
import {currentModal, isInchMode} from '../machine/modal';
import {currentState} from '../machine/machine';
import {isOffline} from '../http/connection';

/**
 * Compact touch-friendly picker opened by tapping `#tool` in the nav bar ([U94], [R302]).
 * Shows defined tools (plus the reference slot even if empty) with badges and measured Z offsets;
 * tapping a different slot calls `loadTool(n)` (`T<n>` + `G43.1 Z<offset>` + `$G`) and closes.
 */
export class ToolPickerDialog {
  private readonly listEl: HTMLElement;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly shell: DialogShell;
  private showEmpty: boolean;

  constructor() {
    const anyDefined = this.hasDefinedSlots();
    this.showEmpty = !anyDefined;

    this.listEl = panel('tool-picker-list', listClass);
    this.toggleBtn = dialogButton(
        'tool-picker-toggle-empty',
        '',
        () => {
          this.showEmpty = !this.showEmpty;
          this.render();
        },
        'normal',
        'Toggle empty tool slots',
    );

    const sub = panel('tool-picker-subtitle', subtitleClass,
        'Sets T<n> and applies G43.1 length offset \u2014 match the tool in the spindle');

    this.shell = new DialogShell({
      title: 'Select Active Tool',
      subtitle: sub,
      body: this.listEl,
      actions: [
        this.toggleBtn,
        dialogButton('tool-picker-close', 'Cancel', () => this.shell.close()),
      ],
      size: 'large',
      id: 'tool-picker-modal',
      contentId: 'tool-picker-dialog',
      contentCss: dialogClass,
    });

    this.render();
  }

  private hasDefinedSlots(): boolean {
    for (let n = 1; n <= TOOL_COUNT; n++) {
      if (!isEmpty(n)) return true;
    }
    return false;
  }

  private visibleSlots(): number[] {
    const ref = referenceToolNumber();
    const active = currentModal.tool;
    const out: number[] = [];
    for (let n = 1; n <= TOOL_COUNT; n++) {
      if (this.showEmpty || !isEmpty(n) || n == ref || n == active) {
        out.push(n);
      }
    }
    return out;
  }

  private formatOffset(n: number): string {
    const ref = referenceToolNumber();
    if (!isMeasured(n)) return '\u2014';
    if (n == ref) return isInchMode() ? '0.000' : '0.00';
    return formatSignedOffset(tools[n].offset);
  }

  private pick(n: number) {
    if (isOffline() || currentState.name != 'Idle' || !toolsReady() || toolSyncBusy()) {
      return;
    }
    if (n != currentModal.tool) {
      loadTool(n);
    }
    this.shell.close();
  }

  private render() {
    const ref = referenceToolNumber();
    const active = currentModal.tool;
    const canPick = !isOffline() && currentState.name == 'Idle' && toolsReady() && !toolSyncBusy();
    const slots = this.visibleSlots();
    const hiddenEmpty = TOOL_COUNT - slots.length;

    const allDefined = !this.showEmpty && hiddenEmpty == 0;
    this.toggleBtn.style.display = allDefined ? 'none' : '';
    this.toggleBtn.textContent = this.showEmpty ? 'Hide empty' : `Show empty (${hiddenEmpty})`;

    const rows = slots.map(n => {
      const empty = isEmpty(n);
      const isRef = n == ref;
      const isLoaded = n == active;
      const probe = isProbeTool(n);
      const measured = isMeasured(n);
      const check = checkToolOffsetConsistency(n);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = `tool-picker-slot-${n}`;
      btn.dataset.toolSlot = String(n);
      btn.className = rowClass.name;
      if (isLoaded) btn.classList.add(rowLoadedClass.name);
      else if (isRef) btn.classList.add(rowRefClass.name);
      btn.disabled = !canPick;
      btn.onclick = () => this.pick(n);

      const numEl = element('span', '', numClass, `T${n}`);
      const desc = toolDisplayName(n);
      const nameEl = element('span', '', empty ? nameMutedClass : nameClass, desc || 'empty');

      const badges: HTMLElement[] = [];
      if (isLoaded) badges.push(element('span', '', badgeBaseClass.plus(badgeLoadedClass), 'loaded'));
      if (isRef) badges.push(element('span', '', badgeBaseClass.plus(badgeRefClass), 'reference'));
      if (probe) badges.push(element('span', '', badgeBaseClass.plus(badgeProbeClass), 'probe'));
      if (!empty && !measured) badges.push(element('span', '', badgeBaseClass.plus(badgeWarnClass), 'unmeasured'));
      if (check?.mismatch) badges.push(element('span', '', badgeBaseClass.plus(badgeErrClass), 'check offset'));

      const mainEl = panel('', mainClass, [nameEl, ...(badges.length ? [panel('', badgesClass, badges)] : [])]);
      const offEl = element('span', '', measured ? offsetClass : offsetMutedClass, this.formatOffset(n));

      btn.append(numEl, mainEl, offEl);
      return btn;
    });

    this.listEl.replaceChildren(...rows);
  }
}

const dialogClass = cssClass('toolPickerDialog', css`
  width: min(620px, 94vw);
  max-height: 86vh;
`)

const listClass = cssClass('toolPickerList', css`
  display: flex;
  flex-direction: column;
  gap: 6px;
`)

const rowClass = cssClass('toolPickerRow', css`
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  min-height: 48px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--card-border);
  background: var(--card-bg);
  color: var(--text);
  font-size: var(--text-sm);
  text-align: left;
  cursor: pointer;
  width: 100%;
`)

const rowLoadedClass = cssClass('toolPickerRowLoaded', css`
  background: var(--success-soft);
  border-color: var(--success);
`)

const rowRefClass = cssClass('toolPickerRowRef', css`
  border-color: var(--accent);
`)

const numClass = cssClass('toolPickerNum', css`
  font-weight: 700;
  font-size: var(--text-md);
  font-variant-numeric: tabular-nums;
`)

const mainClass = cssClass('toolPickerMain', css`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
`)

const nameClass = cssClass('toolPickerName', css`
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`)

const nameMutedClass = cssClass('toolPickerNameMuted', css`
  color: var(--muted);
  font-style: italic;
`)

const badgesClass = cssClass('toolPickerBadges', css`
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
`)

const badgeBaseClass = cssClass('toolPickerBadge', css`
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: var(--radius-pill);
  font-size: 1.2rem;
  font-weight: 600;
  line-height: 1.3;
`)

const badgeLoadedClass = cssClass('toolPickerBadgeLoaded', css`
  background: var(--success);
  color: #ffffff;
`)

const badgeRefClass = cssClass('toolPickerBadgeRef', css`
  background: var(--accent-soft);
  color: var(--accent-text);
`)

const badgeProbeClass = cssClass('toolPickerBadgeProbe', css`
  background: var(--accent);
  color: #ffffff;
`)

const badgeWarnClass = cssClass('toolPickerBadgeWarn', css`
  background: var(--warning-soft);
  color: var(--msg-warning);
`)

const badgeErrClass = cssClass('toolPickerBadgeErr', css`
  background: var(--danger-soft);
  color: var(--msg-error);
`)

const offsetClass = cssClass('toolPickerOffset', css`
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
  font-size: var(--text-sm);
  white-space: nowrap;
`)

const offsetMutedClass = cssClass('toolPickerOffsetMuted', css`
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: var(--text-sm);
  color: var(--muted);
  white-space: nowrap;
`)
