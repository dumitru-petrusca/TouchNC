import {panel, textInput} from './ui';
import {button, labelledButton} from './button';
import {Icon} from './icons';
import {Numpad, NumpadType} from './numpad';
import {css, cssClass} from './commonStyles';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {currentState} from '../machine/machine';
import {currentModal, currentToMm, mmToDisplay} from '../machine/modal';
import {stateChannel} from '../events/eventbus';
import {preferences, PROBE_FEED, PROBE_MAX_TRAVEL, PROBE_OFFSET, PROBE_RETRACT, PROBE_TYPE} from '../config/preferences';
import {probe} from '../machine/probe';
import {
  clearTool, isEmpty, isMeasured, loadTool, onToolsChanged, replaceTools, setToolName, TOOL_COUNT, tools
} from '../machine/tools';
import {display} from '../toolpath/display';
import {messages} from '../messages/messages';
import {Tool} from '../toolpath/gcodeModel';

/**
 * The Tools page: the tool table on the left (tags for the reference tool, the loaded tool, and
 * the tools the loaded program uses, flagged when not measured), the selected tool on the right
 * with its length measurement. Lengths are only set by measuring. Tapping a tool only selects it.
 */

/** A name for a program tool in the table: its description in the file, or its type and size. */
export function programToolName(t: Tool): string {
  if (t.description) {
    return t.description;
  }
  const kind = (t.kind ?? t.shape).toLowerCase().replace(/_/g, ' ');
  return `${+t.diameter.toFixed(3)} mm ${kind}`;
}

class ToolsPage {
  /** The tool shown on the right: the loaded one (or the one just tapped, until the controller confirms it). */
  private selected = Math.max(1, Math.min(TOOL_COUNT, currentModal.tool || 1))
  private lastLoaded = currentModal.tool
  private readonly list = panel('tools-list', listClass)
  private readonly side = panel('tools-side', sideClass)
  private readonly useProgramBtn = button('tools-use-program', 'Use program tools',
      'Replace the tool table with the tools of the loaded program', () => this.useProgramTools())

  build(): HTMLElement {
    const header = panel('', headerClass, [panel('', titleClass, 'Tools'), this.useProgramBtn]);
    onToolsChanged(() => this.refresh());
    display.onModelChange(() => this.refresh());
    stateChannel.register(() => this.refresh(), 'tools-page');
    this.refresh();
    return panel('tools-page', pageClass, [panel('', leftClass, [header, this.list]), this.side]);
  }

  private refresh() {
    if (currentModal.tool != this.lastLoaded) {
      // the controller reports a new current tool: show it, and say so
      this.lastLoaded = currentModal.tool;
      if (currentModal.tool >= 1 && currentModal.tool <= TOOL_COUNT) {
        this.selected = currentModal.tool;
        messages.info(`T${currentModal.tool} loaded${isMeasured(currentModal.tool) ? ` (${lengthText(currentModal.tool)})` : ' (not measured)'}`);
      }
    }
    const program = new Map(display.programTools().map(t => [t.number!, t]));
    this.useProgramBtn.disabled = program.size == 0;

    // the table
    const rows: HTMLElement[] = [];
    for (let n = 1; n <= TOOL_COUNT; n++) {
      const empty = isEmpty(n);
      const tags: string[] = [];
      if (n == 1) {
        tags.push(tag('reference', refTagClass.name));
      }
      if (n == currentModal.tool) {
        tags.push(tag('loaded', loadedTagClass.name));
      }
      if (program.has(n)) {
        tags.push(isMeasured(n) ? tag('in program', programTagClass.name) : tag('in program \u00b7 not measured', warnTagClass.name));
      }
      const name = empty ? `<span class="${mutedClass.name}">empty</span>` : escapeHtml(tools[n].name);
      const row = document.createElement('div');
      row.className = rowClass.name;
      row.classList.toggle(loadedRowClass.name, n == currentModal.tool);
      row.classList.toggle(selectedRowClass.name, n == this.selected);
      row.innerHTML = `<span class="${numClass.name}">${n}</span><span class="${nameClass.name}">${name} ${tags.join(' ')}</span>`
          + `<span class="${lengthClass.name}">${lengthText(n)}</span>`;
      row.onclick = () => {
        // tapping a tool loads it (T<n>: no motion, it switches the tool length offset); idle only
        if (currentState.name != 'Idle' || n == currentModal.tool) {
          return;
        }
        this.selected = n;
        loadTool(n);
        this.refresh();
      };
      rows.push(row);
    }
    this.list.replaceChildren(...rows);
    this.buildSide();
  }

  // ---- the selected tool and its measurement

  private buildSide() {
    const n = this.selected;
    const loaded = n == currentModal.tool;
    const idle = currentState.name == 'Idle';
    const clear = labelledButton('', Icon.x, 'Clear', `Empty T${n}`, () =>
        new ConfirmDialog(`Clear T${n}${isEmpty(n) ? '' : ` (${escapeHtml(tools[n].name)})`}?`, () => clearTool(n)));
    clear.disabled = isEmpty(n) && !isMeasured(n);
    const title = panel('', titleRowClass, [
      panel('', titleTextClass, isEmpty(n) ? `T${n}` : `T${n} \u00b7 ${escapeHtml(tools[n].name)}`), clear]);
    const items: HTMLElement[] = [title];

    const name = textInput(`tool-${n}-name`, 'Tool name', isEmpty(n) ? '' : tools[n].name,
        e => setToolName(n, (e.target as HTMLInputElement).value));
    items.push(label('Name'), name);

    items.push(panel('', sectionClass, 'Measure length'));
    const probeMode = this.probeMode();
    items.push(label('Method'), this.methodSelect(probeMode));
    items.push(label('Plate thickness'), this.settingButton(PROBE_OFFSET));
    if (probeMode) {
      items.push(label('Probe feed'), this.settingButton(PROBE_FEED));
      items.push(label('Max travel'), this.settingButton(PROBE_MAX_TRAVEL));
      items.push(label('Retract'), this.settingButton(PROBE_RETRACT));
    }
    const measure = labelledButton('tools-measure', Icon.alightBottom, `Measure T${n}`,
        `Measure the length of T${n}`, () => probe.measure());
    measure.classList.add(measureClass.name);
    measure.disabled = !loaded || !idle;  // until the controller confirms the tool change
    items.push(measure);
    this.side.replaceChildren(...items);
  }

  private probeMode(): boolean {
    try {
      return probe.isProbeMode();
    } catch (e) {
      return true;  // preferences not loaded yet
    }
  }

  private methodSelect(probeMode: boolean): HTMLElement {
    const select = document.createElement('select');
    select.className = `btn ${methodSelectClass.name}`;
    for (const [value, text] of [['probe', 'Probe'], ['manual', 'Manual']]) {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = text;
      select.appendChild(o);
    }
    select.value = probeMode ? 'probe' : 'manual';
    select.onchange = () => {
      const s = preferences.getSelect(PROBE_TYPE);
      if (s) {
        s.setValue(select.value);
        preferences.saveSetting(s);
      }
      this.refresh();
    };
    return select;
  }

  /** A probe setting as a button that opens the numpad (values in the current units, kept in mm). */
  private settingButton(name: string): HTMLElement {
    let value = 0;
    try {
      value = preferences.floatSetting(name).getValue();
    } catch (e) {
      // preferences not loaded yet
    }
    const isFeed = name == PROBE_FEED;
    const text = isFeed ? '' + Math.round(+mmToDisplay(value)) : mmToDisplay(value);
    return button('', text, name, () => new Numpad(NumpadType.FLOAT, () => mmToDisplay(value), v => {
      const x = Number(v);
      if (isFinite(x) && x >= 0) {
        const s = preferences.floatSetting(name);
        s.setValue(currentToMm(x));
        preferences.saveSetting(s);
        this.refresh();
      }
    }));
  }

  private useProgramTools() {
    const programTools = display.programTools();
    if (programTools.length == 0) {
      return;
    }
    const names = programTools.map(t => `T${t.number} ${escapeHtml(programToolName(t))}`).join('<br>');
    new ConfirmDialog(`Replace the tool table with the tools of ${escapeHtml(display.programName() ?? 'the program')}?<br>${names}<br>`
        + `All lengths will need measuring.`, () => replaceTools(programTools.map(t => ({number: t.number!, name: programToolName(t)}))));
  }
}

function lengthText(n: number): string {
  if (!isMeasured(n)) {
    return '\u2014';
  }
  const v = tools[n].offset;
  return n == 1 ? mmToDisplay(0) : `${v > 0 ? '+' : ''}${mmToDisplay(v)}`;
}

const label = (text: string) => panel('', labelClass, text);
const tag = (text: string, cls: string) => `<span class="${tagClass.name} ${cls}">${text}</span>`;
const escapeHtml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function toolsPanel(): HTMLElement {
  return new ToolsPage().build();
}

const pageClass = cssClass("toolsPage", css`
  display: grid;
  grid-template-columns: 3fr 2fr;
  gap: 10px;
  min-height: 0;
  height: 100%;
`)

const leftClass = cssClass("toolsLeft", css`
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: 10px;
  min-height: 0;
`)

const headerClass = cssClass("toolsHeader", css`
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 10px;
  align-items: end;
  border-bottom: 2px solid var(--btn-bg);
  padding-bottom: 4px;
`)

cssClass("toolsHeader .btn", css`
  font-size: var(--text-small);
  padding: 0 0.8em;
  height: 1.8em;
`)

const titleClass = cssClass("toolsTitle", css`
  text-align: left;
  font-size: var(--text-normal);
  font-weight: 600;
`)

const listClass = cssClass("toolsList", css`
  display: grid;
  grid-auto-rows: 46px;
  gap: 8px;
  align-content: start;
  overflow-y: auto;
  min-height: 0;
`)

const rowClass = cssClass("toolsRow", css`
  display: grid;
  grid-template-columns: 2.4em 1fr auto;
  align-items: center;
  gap: 0.5em;
  padding: 0 0.5em;
  background: var(--menu-bg);
  font-size: var(--text-small);
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
`)

const loadedRowClass = cssClass("toolsRowLoaded", css`
  background: var(--btn-on-bg);
`)

const selectedRowClass = cssClass("toolsRowSelected", css`
  box-shadow: inset 0 0 0 3px #2f74d0;
`)

const numClass = cssClass("toolsNum", css`
  font-weight: 700;
`)

const nameClass = cssClass("toolsName", css`
  overflow: hidden;
  text-overflow: ellipsis;
`)

const lengthClass = cssClass("toolsLength", css`
  font-variant-numeric: tabular-nums;
  min-width: 4.5em;
  text-align: right;
`)

const mutedClass = cssClass("toolsMuted", css`
  color: var(--muted);
`)

const tagClass = cssClass("toolsTag", css`
  display: inline-block;
  font-size: 0.8em;
  padding: 0.05em 0.5em;
  margin-left: 0.3em;
  border-radius: 0.8em;
  color: white;
  vertical-align: middle;
`)

const refTagClass = cssClass("toolsTagRef", css`background: #8a8a8a;`)
const loadedTagClass = cssClass("toolsTagLoaded", css`background: #3f9a3f;`)
const programTagClass = cssClass("toolsTagProgram", css`background: #2f74d0;`)
const warnTagClass = cssClass("toolsTagWarn", css`background: #ffc433; color: black;`)

const sideClass = cssClass("toolsSide", css`
  display: grid;
  grid-template-columns: 1fr 1.2fr;
  gap: 10px;
  align-content: start;
  overflow-y: auto;
  min-height: 0;
  font-size: var(--text-small);
`)

cssClass("toolsSide .btn", css`
  font-size: var(--text-small);
`)

cssClass("toolsSide .textInput", css`
  font-size: var(--text-small);
  height: 50px;
  padding-left: 0.4em;
`)

const titleRowClass = cssClass("toolsTitleRow", css`
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 10px;
  align-items: end;
  border-bottom: 2px solid var(--btn-bg);
  padding-bottom: 4px;
`)

cssClass("toolsTitleRow .btn", css`
  height: 1.8em;
  padding: 0 0.8em;
`)

const titleTextClass = cssClass("toolsTitleText", css`
  text-align: left;
  font-size: var(--text-normal);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const methodSelectClass = cssClass("toolsMethod", css`
  text-align: center;
  text-align-last: center;
  appearance: auto;
`)

const sectionClass = cssClass("toolsSection", css`
  grid-column: 1 / -1;
  text-align: left;
  font-size: var(--text-normal);
  font-weight: 600;
  border-bottom: 2px solid var(--btn-bg);
  padding-bottom: 2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const labelClass = cssClass("toolsLabel", css`
  display: flex;
  align-items: center;
  text-align: left;
`)

const measureClass = cssClass("toolsMeasure", css`
  grid-column: 1 / -1;
  background-color: #2f74d0;
  color: white;
`)
