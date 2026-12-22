import {panel} from './ui';
import {setControlsEnabled} from './stateView';
import {toolsLive, toolEditingLocked} from './toolAccess';
import {isOffline} from '../http/connection';
import {button, labelledButton} from './button';
import {Icon} from './icons';
import {Numpad, NumpadType} from './numpad';
import {css, cssClass} from './commonStyles';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {currentState} from '../machine/machine';
import {currentModal, currentToMm, mmToDisplay} from '../machine/modal';
import {connectionChannel, programModelChannel, statusReportChannel, toolTableChannel} from '../events/eventbus';
import {preferences, PROBE_FEED, PROBE_MAX_TRAVEL, PROBE_OFFSET, PROBE_RETRACT, PROBE_TYPE} from '../config/preferences';
import {probe} from '../machine/probe';
import {
  clearTool, effectiveToolParams, formatToolSummary, getCustomHolders, getToolHolder, hasCustomName, isEmpty,
  isMeasured, loadTool, replaceTools, ReplaceToolSpec, setToolParams, TOOL_COUNT,
  TOOL_MATERIAL_OPTIONS, TOOL_TYPE_OPTIONS, ToolParams, tools, toolReferenceRequired, validateToolStickout,
} from '../machine/tools';
import {PREDEFINED_HOLDERS} from '../machine/toolHolders';
import {messages} from '../messages/messages';
import {openToolHolderDialog} from './toolHolderDialog';
import {display} from '../toolpath/display';
import {Tool} from '../toolpath/gcodeModel';

/**
 * The Tools page: the tool table (T1-T15) on the left (tags for the reference tool, the loaded
 * tool, and the tools the loaded program uses, flagged when not measured), the selected tool on
 * the right with `Measure` (length probing) and `Geometry` (structured CAM parameters stored in
 * LocalFS `tools.json`, [R122]) sub-tabs. Lengths are only set by measuring.
 */

type SideTab = 'measure' | 'geometry';

const CORNER_RADIUS_TYPES = new Set(['BULL', 'TAPER_BULL']);
const TIP_ANGLE_TYPES = new Set(['DRILL', 'SPOT_DRILL', 'CENTER', 'COUNTER', 'CHAMFER', 'V', 'ENGRAVER']);
const TAPER_ANGLE_TYPES = new Set(['TAPER_FLAT', 'TAPER_BALL', 'TAPER_BULL']);

/** A name for a program tool in the table: its description in the file, or its type and size. */
export function programToolName(t: Tool): string {
  if (t.description) {
    return t.description;
  }
  const kind = (t.kind ?? t.shape).toLowerCase().replace(/_/g, ' ');
  return `${+t.diameter.toFixed(3)} mm ${kind}`;
}

function programToolToReplaceSpec(t: Tool): ReplaceToolSpec {
  const spec: ReplaceToolSpec = {
    number: t.number!,
    name: programToolName(t),
  };
  if (t.kind) spec.type = t.kind;
  else if (t.shape == 'ball') spec.type = 'BALL';
  else if (t.shape == 'bull') spec.type = 'BULL';
  else if (t.shape == 'v') spec.type = 'V';
  else spec.type = 'FLAT';
  if (t.diameter > 0) spec.diameterMm = t.diameter;
  if (t.fluteLength && t.fluteLength > 0) spec.fluteLengthMm = t.fluteLength;
  if (t.shankDiameter && t.shankDiameter > 0) spec.shankDiameterMm = t.shankDiameter;
  if (t.shape == 'bull' && t.cornerRadius && t.cornerRadius > 0) spec.cornerRadiusMm = t.cornerRadius;
  if (t.shape == 'v' && t.angle > 0 && t.angle < 180) spec.tipAngleDeg = t.angle;
  if (t.taper && t.taper > 0 && t.taper < 90) spec.taperAngleDeg = t.taper;
  if (t.stickout && t.stickout > 0) spec.stickoutMm = t.stickout;
  return spec;
}

class ToolsPage {
  private selected = 1
  private lastLoaded?: number
  private session = 0
  private sideTab: SideTab = 'measure'
  private readonly list = panel('tools-list', listClass)
  private readonly side = panel('tools-side', sideClass)
  private readonly useProgramBtn = button('tools-use-program', 'Use program tools',
      'Replace the tool table with the tools of the loaded program', () => this.useProgramTools())

  build(): HTMLElement {
    const footer = panel('', footerClass, [this.useProgramBtn]);
    connectionChannel.register(() => {
      this.session++;
      this.refresh();
    }, 'tools-page');
    toolTableChannel.register(() => this.refresh(), 'tools-page');
    programModelChannel.register(() => this.refresh(), 'tools-page');
    statusReportChannel.register(e => {
      if (e.nameChanged()) {
        this.refresh();
      }
    }, 'tools-page');
    this.refresh();
    return panel('tools-page', pageClass, [this.list, panel('', rightClass, [this.side, footer])]);
  }

  /** Never apply a pending confirmation or numpad entry to a different controller/draft. */
  private guardEdit<T>(apply: (value: T) => void) {
    const session = this.session;
    return (value: T) => {
      if (session === this.session && !toolEditingLocked()) apply(value);
    };
  }

  private refresh() {
    const loaded = toolsLive() ? currentModal.tool : undefined;
    if (loaded != this.lastLoaded) {
      // the controller reports a new current tool: select it in the table
      this.lastLoaded = loaded;
      if (loaded != undefined && loaded >= 1 && loaded <= TOOL_COUNT) {
        this.selected = loaded;
      }
    }
    const program = new Map(display.programTools().map(t => [t.number!, t]));
    this.useProgramBtn.disabled = program.size == 0 || toolEditingLocked();

    // the table
    const rows: HTMLElement[] = [];
    for (let n = 1; n <= TOOL_COUNT; n++) {
      const empty = isEmpty(n);
      const tags: string[] = [];
      if (n == 1) {
        tags.push(tag('reference', refTagClass.name));
      }
      if (n == loaded) {
        tags.push(tag('loaded', loadedTagClass.name));
      }
      if (program.has(n)) {
        tags.push(isMeasured(n) || program.size <= 1 ? tag('in program', programTagClass.name) : tag('in program \u00b7 not measured', warnTagClass.name));
      }
      const summaryText = slotLabel(n);
      const labelHtml = empty
          ? `<span class="${mutedClass.name}">empty</span>`
          : escapeHtml(summaryText);
      const row = document.createElement('div');
      row.className = rowClass.name;
      row.classList.toggle(loadedRowClass.name, n == loaded);
      row.classList.toggle(selectedRowClass.name, n == this.selected);
      row.innerHTML = `<span class="${numClass.name}">${n}</span><span class="${nameClass.name}">${labelHtml} ${tags.join(' ')}</span>`
          + `<span class="${lengthClass.name}">${lengthText(n)}</span>`;
      row.onclick = () => {
        if (toolEditingLocked()) return;
        // Offline selection never changes the loaded tool or the active offset.
        if (!isOffline()) {
          if (currentState.name != 'Idle' || n == currentModal.tool) return;
          loadTool(n);
        }
        this.selected = n;
        this.refresh();
      };
      rows.push(row);
    }
    this.list.replaceChildren(...rows);
    this.buildSide();
  }

  // ---- the selected tool, measurement and geometry

  private buildSide() {
    const n = this.selected;
    const live = toolsLive();
    const measuring = live && this.sideTab == 'measure';
    const labelText = slotLabel(n);
    const clear = labelledButton('', Icon.x, 'Clear', `Empty T${n}`, () =>
        new ConfirmDialog(`Clear T${n}${labelText ? ` (${labelText})` : ''}?`, this.guardEdit(() => clearTool(n))));
    clear.disabled = isEmpty(n) && !isMeasured(n);
    const summary = panel('', titleSummaryClass, labelText || 'empty');
    if (labelText) {
      summary.title = labelText;
    } else {
      summary.classList.add(mutedClass.name);
    }
    const title = panel('', titleRowClass, [panel('', titleTextClass, `T${n}`), summary, clear]);

    const measureTab = button('tools-tab-measure', 'Measure', 'Measure tool length offset', () => {
      this.sideTab = 'measure';
      this.buildSide();
    });
    const geomTab = button('tools-tab-geometry', 'Geometry', 'Edit tool CAM geometry parameters', () => {
      this.sideTab = 'geometry';
      this.buildSide();
    });
    measureTab.disabled = !live;
    measureTab.classList.toggle(subTabActiveClass.name, measuring);
    geomTab.classList.toggle(subTabActiveClass.name, !measuring);
    const subTabs = panel('tools-side-tabs', subTabsClass, [measureTab, geomTab]);

    const items: HTMLElement[] = [title, subTabs];
    if (measuring) {
      this.appendMeasureControls(items, n);
    } else {
      this.appendGeometryControls(items, n);
    }
    this.side.replaceChildren(...items);
    if (toolEditingLocked()) setControlsEnabled(this.side, false);
  }

  private appendMeasureControls(items: HTMLElement[], n: number) {
    const probeMode = this.probeMode();
    items.push(label('Method'), this.methodSelect(probeMode));
    items.push(label('Plate thickness'), this.settingButton(PROBE_OFFSET));
    if (probeMode) {
      items.push(label('Probe feed'), this.settingButton(PROBE_FEED));
      items.push(label('Max travel'), this.settingButton(PROBE_MAX_TRAVEL));
      items.push(label('Retract'), this.settingButton(PROBE_RETRACT));
    }
    const canMeasure = () => toolsLive() && n == currentModal.tool && currentState.name == 'Idle'
        && (n == 1 || !toolReferenceRequired());
    const measure = labelledButton('tools-measure', Icon.alightBottom, `Measure T${n}`,
        `Measure the length of T${n}`, () => { if (canMeasure()) probe.measure(); });
    measure.classList.add(measureClass.name);
    measure.disabled = !canMeasure();
    if (n != 1 && toolReferenceRequired()) {
      measure.textContent = 'Measure T1 first';
      measure.title = 'The reference tool length needs remeasurement';
    }
    items.push(measure);
  }

  private appendGeometryControls(items: HTMLElement[], n: number) {
    const entry = tools[n];
    const eff = effectiveToolParams(n);
    const activeType = entry.type ?? eff.type;

    items.push(label('Type'), this.typeSelect(n, entry.type));
    items.push(label('Diameter'), this.lengthParamButton(n, 'tool-diameter', 'Diameter', 'diameterMm', entry.diameterMm, eff.diameterMm, false));
    items.push(label('Flute length'), this.lengthParamButton(n, 'tool-flute-length', 'Flute length', 'fluteLengthMm', entry.fluteLengthMm, eff.fluteLengthMm, false));
    items.push(label('Shank diameter'), this.lengthParamButton(n, 'tool-shank-diameter', 'Shank diameter', 'shankDiameterMm', entry.shankDiameterMm, eff.shankDiameterMm, false));

    if ((activeType && CORNER_RADIUS_TYPES.has(activeType)) || entry.cornerRadiusMm != undefined) {
      items.push(label('Corner radius'), this.lengthParamButton(n, 'tool-corner-radius', 'Corner radius', 'cornerRadiusMm', entry.cornerRadiusMm, undefined, true));
    }
    if ((activeType && TIP_ANGLE_TYPES.has(activeType)) || entry.tipAngleDeg != undefined) {
      items.push(label('Tip angle (\u00b0)'), this.angleParamButton(n, 'tool-tip-angle', 'Tip angle', 'tipAngleDeg', entry.tipAngleDeg, 180));
    }
    if ((activeType && TAPER_ANGLE_TYPES.has(activeType)) || entry.taperAngleDeg != undefined) {
      items.push(label('Taper angle (\u00b0)'), this.angleParamButton(n, 'tool-taper-angle', 'Taper angle', 'taperAngleDeg', entry.taperAngleDeg, 90));
    }
    items.push(label('Flutes'), this.flutesButton(n, entry.flutes));
    items.push(label('Material'), this.materialSelect(n, entry.material));
    items.push(label('Stickout'), this.stickoutButton(n, entry.stickoutMm, entry.fluteLengthMm ?? eff.fluteLengthMm));
    items.push(label('Holder'), this.holderRow(n, entry.holderId, eff));
  }

  private typeSelect(n: number, value: string | undefined): HTMLElement {
    const select = document.createElement('select');
    select.id = 'tool-type';
    select.className = `btn ${methodSelectClass.name}`;
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = '\u2014';
    select.appendChild(blank);
    for (const opt of TOOL_TYPE_OPTIONS) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      select.appendChild(o);
    }
    if (value && !TOOL_TYPE_OPTIONS.some(o => o.value == value)) {
      const custom = document.createElement('option');
      custom.value = value;
      custom.textContent = value;
      select.appendChild(custom);
    }
    select.value = value ?? '';
    select.onchange = () => {
      if (toolEditingLocked()) return;
      void setToolParams(n, {type: select.value || undefined});
    };
    return select;
  }

  private materialSelect(n: number, value: string | undefined): HTMLElement {
    const select = document.createElement('select');
    select.id = 'tool-material';
    select.className = `btn ${methodSelectClass.name}`;
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = '\u2014';
    select.appendChild(blank);
    for (const mat of TOOL_MATERIAL_OPTIONS) {
      const o = document.createElement('option');
      o.value = mat;
      o.textContent = mat;
      select.appendChild(o);
    }
    if (value && !(TOOL_MATERIAL_OPTIONS as readonly string[]).includes(value)) {
      const custom = document.createElement('option');
      custom.value = value;
      custom.textContent = value;
      select.appendChild(custom);
    }
    select.value = value ?? '';
    select.onchange = () => {
      if (toolEditingLocked()) return;
      void setToolParams(n, {material: select.value || undefined});
    };
    return select;
  }

  private lengthParamButton(
      n: number,
      id: string,
      title: string,
      field: 'diameterMm' | 'fluteLengthMm' | 'shankDiameterMm' | 'cornerRadiusMm',
      storedMm: number | undefined,
      hintMm: number | undefined,
      allowZero: boolean,
  ): HTMLElement {
    const text = storedMm != undefined ? mmToDisplay(storedMm) : '\u2014';
    const initial = storedMm != undefined ? mmToDisplay(storedMm) : (hintMm != undefined ? mmToDisplay(hintMm) : '');
    const btn = button(id, text, title, () => new Numpad(NumpadType.FLOAT, () => initial, this.guardEdit<string>(v => {
      const trimmed = v.trim();
      if (!trimmed) {
        void setToolParams(n, {[field]: undefined} as Partial<ToolParams>);
        return;
      }
      const x = Number(trimmed);
      if (isFinite(x) && (allowZero ? x >= 0 : x > 0)) {
        void setToolParams(n, {[field]: currentToMm(x)} as Partial<ToolParams>);
      }
    })));
    if (storedMm == undefined) {
      btn.classList.add(mutedBtnClass.name);
    }
    return btn;
  }

  private angleParamButton(
      n: number,
      id: string,
      title: string,
      field: 'tipAngleDeg' | 'taperAngleDeg',
      storedDeg: number | undefined,
      maxExclusive: number,
  ): HTMLElement {
    const text = storedDeg != undefined ? `${+storedDeg.toFixed(2)}\u00b0` : '\u2014';
    const initial = storedDeg != undefined ? String(+storedDeg.toFixed(2)) : '';
    const btn = button(id, text, title, () => new Numpad(NumpadType.FLOAT, () => initial, this.guardEdit<string>(v => {
      const trimmed = v.trim();
      if (!trimmed) {
        void setToolParams(n, {[field]: undefined} as Partial<ToolParams>);
        return;
      }
      const x = Number(trimmed);
      if (isFinite(x) && x > 0 && x < maxExclusive) {
        void setToolParams(n, {[field]: x} as Partial<ToolParams>);
      }
    })));
    if (storedDeg == undefined) {
      btn.classList.add(mutedBtnClass.name);
    }
    return btn;
  }

  private flutesButton(n: number, storedFlutes: number | undefined): HTMLElement {
    const text = storedFlutes != undefined ? String(storedFlutes) : '\u2014';
    const initial = storedFlutes != undefined ? String(storedFlutes) : '';
    const btn = button('tool-flutes', text, 'Flutes', () => new Numpad(NumpadType.INTEGER, () => initial, this.guardEdit<string>(v => {
      const trimmed = v.trim();
      if (!trimmed) {
        void setToolParams(n, {flutes: undefined});
        return;
      }
      const x = Number(trimmed);
      if (Number.isInteger(x) && x >= 1 && x <= 32) {
        void setToolParams(n, {flutes: x});
      }
    })));
    if (storedFlutes == undefined) {
      btn.classList.add(mutedBtnClass.name);
    }
    return btn;
  }

  private stickoutButton(n: number, storedMm: number | undefined, fluteLengthMm: number | undefined): HTMLElement {
    const text = storedMm != undefined ? mmToDisplay(storedMm) : '\u2014';
    const initial = storedMm != undefined ? mmToDisplay(storedMm) : '';
    const btn = button('tool-stickout', text, 'Stickout (tip to holder nose)', () => new Numpad(NumpadType.FLOAT, () => initial, this.guardEdit<string>(v => {
      const trimmed = v.trim();
      if (!trimmed) {
        void setToolParams(n, {stickoutMm: undefined});
        return;
      }
      const x = Number(trimmed);
      if (!isFinite(x) || x <= 0) {
        messages.warning('Stickout must be greater than 0.');
        return;
      }
      const mm = currentToMm(x);
      const err = validateToolStickout(mm, fluteLengthMm);
      if (err) {
        messages.warning(err);
        return;
      }
      void setToolParams(n, {stickoutMm: mm});
    })));
    if (storedMm == undefined) {
      btn.classList.add(mutedBtnClass.name);
    }
    return btn;
  }

  private holderRow(n: number, holderId: string | undefined, eff: ToolParams): HTMLElement {
    const select = document.createElement('select');
    select.id = 'tool-holder';
    select.className = `btn ${methodSelectClass.name}`;

    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = 'None';
    select.appendChild(noneOpt);

    const preGroup = document.createElement('optgroup');
    preGroup.label = 'Predefined';
    for (const h of PREDEFINED_HOLDERS) {
      const o = document.createElement('option');
      o.value = h.id;
      o.textContent = h.name;
      preGroup.appendChild(o);
    }
    select.appendChild(preGroup);

    const custom = getCustomHolders();
    if (custom.length > 0) {
      const customGroup = document.createElement('optgroup');
      customGroup.label = 'Custom';
      for (const h of custom) {
        const o = document.createElement('option');
        o.value = h.id;
        o.textContent = h.name;
        customGroup.appendChild(o);
      }
      select.appendChild(customGroup);
    }

    if (holderId && !getToolHolder(holderId)) {
      const unknown = document.createElement('option');
      unknown.value = holderId;
      unknown.textContent = holderId;
      select.appendChild(unknown);
    }
    select.value = holderId ?? '';
    select.onchange = () => {
      if (toolEditingLocked()) return;
      void setToolParams(n, {holderId: select.value || undefined});
    };

    const manageBtn = button('tool-holders-open', 'Holders\u2026', 'Manage tool holders', () => {
      const entry = tools[n];
      const liveEff = effectiveToolParams(n);
      openToolHolderDialog(entry.holderId ?? liveEff.holderId, {
        type: entry.type ?? liveEff.type,
        diameterMm: entry.diameterMm ?? liveEff.diameterMm,
        fluteLengthMm: entry.fluteLengthMm ?? liveEff.fluteLengthMm,
        shankDiameterMm: entry.shankDiameterMm ?? liveEff.shankDiameterMm,
        cornerRadiusMm: entry.cornerRadiusMm ?? liveEff.cornerRadiusMm,
        tipAngleDeg: entry.tipAngleDeg ?? liveEff.tipAngleDeg,
        taperAngleDeg: entry.taperAngleDeg ?? liveEff.taperAngleDeg,
        stickoutMm: entry.stickoutMm ?? liveEff.stickoutMm,
      });
    });
    manageBtn.classList.add(holdersBtnClass.name);
    return panel('', holderControlClass, [select, manageBtn]);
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
      if (!toolsLive()) return;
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
    return button('', text, name, () => new Numpad(NumpadType.FLOAT, () => mmToDisplay(value), this.guardEdit<string>(v => {
      const x = Number(v);
      if (isFinite(x) && x >= 0) {
        const s = preferences.floatSetting(name);
        s.setValue(currentToMm(x));
        preferences.saveSetting(s);
        this.refresh();
      }
    })));
  }

  private useProgramTools() {
    const programTools = display.programTools();
    if (programTools.length == 0) {
      return;
    }
    // plain text: the dialog shows it as text and keeps the line breaks
    const names = programTools.map(t => `T${t.number} ${programToolName(t)}`).join('\n');
    new ConfirmDialog(`Replace the tool table with the tools of ${display.programName() ?? 'the program'}?\n${names}\n`
        + `All lengths will need measuring.`, this.guardEdit(() => replaceTools(programTools.map(programToolToReplaceSpec))));
  }
}

function slotLabel(n: number): string {
  return formatToolSummary(n) || (hasCustomName(n) ? tools[n].name : '');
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

const rightClass = cssClass("toolsRight", css`
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  gap: 10px;
  min-height: 0;
`)

const footerClass = cssClass("toolsFooter", css`
  border-top: 2px solid var(--btn-bg);
  padding-top: 8px;
`)

cssClass("toolsFooter .btn", css`
  font-size: var(--text-small);
  height: 2em;
`)

const listClass = cssClass("toolsList", css`
  display: grid;
  grid-template-rows: repeat(15, minmax(34px, 1fr));
  gap: 4px;
  height: 100%;
  overflow-y: auto;
  min-height: 0;
`)

const rowClass = cssClass("toolsRow", css`
  display: grid;
  grid-template-columns: 2.1em 1fr auto;
  align-items: center;
  gap: 0.45em;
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
  box-shadow: inset 0 0 0 2px #2f74d0;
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

const mutedBtnClass = cssClass("toolsMutedBtn", css`
  color: var(--muted);
`)

const tagClass = cssClass("toolsTag", css`
  display: inline-block;
  font-size: 0.78em;
  padding: 0.02em 0.45em;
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
  grid-auto-rows: max-content;
  gap: 10px;
  align-content: start;
  overflow-y: auto;
  min-height: 0;
  font-size: var(--text-small);
`)

cssClass("toolsSide .btn", css`
  font-size: var(--text-small);
`)

const titleRowClass = cssClass("toolsTitleRow", css`
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: auto 1fr auto;
  gap: 10px;
  align-items: center;
  border-bottom: 2px solid var(--btn-bg);
  padding-bottom: 4px;
`)

cssClass("toolsTitleRow .btn", css`
  height: 1.8em;
  padding: 0 0.8em;
`)

const titleSummaryClass = cssClass("toolsTitleSummary", css`
  text-align: left;
  font-size: var(--text-small);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
`)

const titleTextClass = cssClass("toolsTitleText", css`
  text-align: left;
  font-size: var(--text-normal);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const subTabsClass = cssClass("toolsSubTabs", css`
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
`)

cssClass("toolsSubTabs .btn", css`
  height: 1.9em;
  padding: 0 0.6em;
`)

const subTabActiveClass = cssClass("toolsSubTabActive", css`
  background: var(--btn-on-bg);
  color: var(--btn-on-fg, white);
`)

const methodSelectClass = cssClass("toolsMethod", css`
  text-align: center;
  text-align-last: center;
  appearance: auto;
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

const holderControlClass = cssClass("toolsHolderControl", css`
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 6px;
  align-items: stretch;
`)

const holdersBtnClass = cssClass("toolsHoldersBtn", css`
  width: auto;
  padding: 0 0.65em;
  white-space: nowrap;
`)
