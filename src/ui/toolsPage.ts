import {panel} from './ui';
import {setControlsEnabled} from './stateView';
import {toolsLive, toolEditingLocked} from './toolAccess';
import {isOffline} from '../http/connection';
import {button, labelledButton} from './button';
import {Icon} from './icons';
import {NumpadType} from './numpad';
import {btnPrimaryClass, css, cssClass} from './commonStyles';
import {numFieldButton, selectField, SelectFieldItem} from './controls';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {currentState} from '../machine/machine';
import {currentModal, currentToMm, mmToDisplay} from '../machine/modal';
import {connectionChannel, programModelChannel, statusReportChannel, tabSelectChannel, toolTableChannel} from '../events/eventbus';
import {preferences, PROBE_FEED, PROBE_MAX_TRAVEL, PROBE_OFFSET, PROBE_RETRACT, PROBE_TYPE, TAB_TOOLS} from '../config/preferences';
import {probe} from '../machine/probe';
import {
  clearTool, effectiveToolParams, formatToolSummary, getCustomHolders, getToolHolder, hasCustomName, isEmpty,
  isMeasured, loadTool, setToolParams, TOOL_COUNT,
  TOOL_MATERIAL_OPTIONS, TOOL_TYPE_OPTIONS, ToolParams, tools, toolReferenceRequired, validateToolStickout,
} from '../machine/tools';
import {PREDEFINED_HOLDERS} from '../machine/toolHolders';
import {messages} from '../messages/messages';
import {openToolHolderDialog} from './toolHolderDialog';
import {HolderPreviewTool, ToolHolderViewer3D} from './toolHolderViewer3d';
import {display} from '../toolpath/display';

/**
 * The Tools page: 3-column layout with the tool table (T1-T15) on the left (tags for the reference
 * tool, the loaded tool, and the tools the loaded program uses, flagged when not measured), a live
 * full-height 3D tool + holder assembly preview (`#tools-preview`) in the middle, and the selected
 * tool on the right with `Measure` (length probing) and `Geometry` (structured CAM parameters
 * stored in LocalFS `tools.json`, [R122]) sub-tabs. Lengths are only set by measuring.
 */

type SideTab = 'measure' | 'geometry';

const CORNER_RADIUS_TYPES = new Set(['BULL', 'TAPER_BULL']);
const TIP_ANGLE_TYPES = new Set(['DRILL', 'SPOT_DRILL', 'CENTER', 'COUNTER', 'CHAMFER', 'V', 'ENGRAVER']);
const TAPER_ANGLE_TYPES = new Set(['TAPER_FLAT', 'TAPER_BALL', 'TAPER_BULL']);

class ToolsPage {
  private selected = 1
  private lastLoaded?: number
  private session = 0
  private sideTab: SideTab = 'measure'
  private viewer: ToolHolderViewer3D | null = null
  private previewSlot?: number
  private previewHolderKey = ''
  private previewHadContent = false
  private lastPreviewSig = ''
  private readonly list = panel('tools-list', listClass)
  private readonly previewStage = panel('', previewStageClass)
  private readonly previewEmpty = panel('tools-preview-empty', previewEmptyClass, 'Empty slot')
  private readonly preview = panel('tools-preview', previewClass, [this.previewStage, this.previewEmpty])
  private readonly side = panel('tools-side', sideClass)

  build(): HTMLElement {
    try {
      this.viewer = new ToolHolderViewer3D(this.previewStage);
    } catch {
      this.viewer = null;
    }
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
    tabSelectChannel.register(e => {
      if (e.tabId == TAB_TOOLS && this.viewer) {
        requestAnimationFrame(() => {
          this.viewer?.resize();
          if (this.previewHadContent) this.viewer?.fitCamera();
        });
      }
    }, 'tools-page');
    this.refresh();
    return panel('tools-page', pageClass, [this.list, this.preview, this.side]);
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
    this.updatePreview();
  }

  private previewToolFor(n: number): HolderPreviewTool {
    const entry = tools[n];
    const eff = effectiveToolParams(n);
    return {
      type: entry.type ?? eff.type,
      diameterMm: entry.diameterMm ?? eff.diameterMm,
      fluteLengthMm: entry.fluteLengthMm ?? eff.fluteLengthMm,
      shankDiameterMm: entry.shankDiameterMm ?? eff.shankDiameterMm,
      cornerRadiusMm: entry.cornerRadiusMm ?? eff.cornerRadiusMm,
      tipAngleDeg: entry.tipAngleDeg ?? eff.tipAngleDeg,
      taperAngleDeg: entry.taperAngleDeg ?? eff.taperAngleDeg,
      stickoutMm: entry.stickoutMm ?? eff.stickoutMm,
    };
  }

  private updatePreview() {
    const n = this.selected;
    const entry = tools[n];
    const eff = effectiveToolParams(n);
    const holderId = entry.holderId ?? eff.holderId;
    const holder = getToolHolder(holderId);
    const segments = holder?.segments ?? [];
    const diameterMm = entry.diameterMm ?? eff.diameterMm;
    const hasGeometry = !isEmpty(n) || (diameterMm != undefined && diameterMm > 0) || segments.length > 0;

    if (!hasGeometry) {
      this.previewStage.style.display = 'none';
      this.previewEmpty.style.display = 'flex';
      if (this.previewHadContent || this.lastPreviewSig !== '') {
        this.viewer?.setHolder([], {bodyCount: 0, selectedSegmentIndex: -1});
      }
      this.previewSlot = n;
      this.previewHolderKey = '';
      this.previewHadContent = false;
      this.lastPreviewSig = '';
      return;
    }

    this.previewStage.style.display = '';
    this.previewEmpty.style.display = 'none';

    const previewTool = this.previewToolFor(n);
    const holderKey = segments.length > 0 ? (holderId ?? 'custom') : '';
    const sig = JSON.stringify({previewTool, segments});
    if (sig === this.lastPreviewSig && this.previewSlot === n) {
      return;
    }

    const resetCamera = !this.previewHadContent || this.previewSlot !== n || this.previewHolderKey !== holderKey;
    this.previewSlot = n;
    this.previewHolderKey = holderKey;
    this.previewHadContent = true;
    this.lastPreviewSig = sig;

    this.viewer?.setHolder(segments, {
      previewTool,
      bodyCount: 0,
      selectedSegmentIndex: -1,
      resetCamera,
    });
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
    measure.classList.add(btnPrimaryClass.name, measureClass.name);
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
    const options: SelectFieldItem[] = [
      {value: '', label: '\u2014'},
      ...TOOL_TYPE_OPTIONS,
    ];
    if (value && !TOOL_TYPE_OPTIONS.some(o => o.value == value)) {
      options.push({value, label: value});
    }
    return selectField({
      id: 'tool-type',
      options,
      value: value ?? '',
      css: methodSelectClass,
      onChange: v => {
        if (toolEditingLocked()) return;
        void setToolParams(n, {type: v || undefined});
      },
    });
  }

  private materialSelect(n: number, value: string | undefined): HTMLElement {
    const options: SelectFieldItem[] = [
      {value: '', label: '\u2014'},
      ...TOOL_MATERIAL_OPTIONS.map(mat => ({value: mat, label: mat})),
    ];
    if (value && !(TOOL_MATERIAL_OPTIONS as readonly string[]).includes(value)) {
      options.push({value, label: value});
    }
    return selectField({
      id: 'tool-material',
      options,
      value: value ?? '',
      css: methodSelectClass,
      onChange: v => {
        if (toolEditingLocked()) return;
        void setToolParams(n, {material: v || undefined});
      },
    });
  }

  /** Shared numeric field button wired through `numFieldButton` with edit/session guard. */
  private numButton(opts: {
    id?: string;
    title: string;
    text: string;
    initial: string;
    type?: NumpadType;
    muted?: boolean;
    onCommit: (raw: string) => void;
  }): HTMLButtonElement {
    return numFieldButton({
      id: opts.id,
      title: opts.title,
      valueText: opts.text,
      getNumpadValue: () => opts.initial,
      type: opts.type ?? NumpadType.FLOAT,
      css: toolNumBtnClass.plus(opts.muted ? mutedBtnClass : undefined),
      onBeforeOpen: () => !toolEditingLocked(),
      onCommit: this.guardEdit(opts.onCommit),
    });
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
    return this.numButton({
      id,
      title,
      text: storedMm != undefined ? mmToDisplay(storedMm) : '\u2014',
      initial: storedMm != undefined ? mmToDisplay(storedMm) : (hintMm != undefined ? mmToDisplay(hintMm) : ''),
      muted: storedMm == undefined,
      onCommit: v => {
        const trimmed = v.trim();
        if (!trimmed) {
          void setToolParams(n, {[field]: undefined} as Partial<ToolParams>);
          return;
        }
        const x = Number(trimmed);
        if (isFinite(x) && (allowZero ? x >= 0 : x > 0)) {
          void setToolParams(n, {[field]: currentToMm(x)} as Partial<ToolParams>);
        }
      },
    });
  }

  private angleParamButton(
      n: number,
      id: string,
      title: string,
      field: 'tipAngleDeg' | 'taperAngleDeg',
      storedDeg: number | undefined,
      maxExclusive: number,
  ): HTMLElement {
    return this.numButton({
      id,
      title,
      text: storedDeg != undefined ? `${+storedDeg.toFixed(2)}\u00b0` : '\u2014',
      initial: storedDeg != undefined ? String(+storedDeg.toFixed(2)) : '',
      muted: storedDeg == undefined,
      onCommit: v => {
        const trimmed = v.trim();
        if (!trimmed) {
          void setToolParams(n, {[field]: undefined} as Partial<ToolParams>);
          return;
        }
        const x = Number(trimmed);
        if (isFinite(x) && x > 0 && x < maxExclusive) {
          void setToolParams(n, {[field]: x} as Partial<ToolParams>);
        }
      },
    });
  }

  private flutesButton(n: number, storedFlutes: number | undefined): HTMLElement {
    return this.numButton({
      id: 'tool-flutes',
      title: 'Flutes',
      text: storedFlutes != undefined ? String(storedFlutes) : '\u2014',
      initial: storedFlutes != undefined ? String(storedFlutes) : '',
      type: NumpadType.INTEGER,
      muted: storedFlutes == undefined,
      onCommit: v => {
        const trimmed = v.trim();
        if (!trimmed) {
          void setToolParams(n, {flutes: undefined});
          return;
        }
        const x = Number(trimmed);
        if (Number.isInteger(x) && x >= 1 && x <= 32) {
          void setToolParams(n, {flutes: x});
        }
      },
    });
  }

  private stickoutButton(n: number, storedMm: number | undefined, fluteLengthMm: number | undefined): HTMLElement {
    return this.numButton({
      id: 'tool-stickout',
      title: 'Stickout (tip to holder nose)',
      text: storedMm != undefined ? mmToDisplay(storedMm) : '\u2014',
      initial: storedMm != undefined ? mmToDisplay(storedMm) : '',
      muted: storedMm == undefined,
      onCommit: v => {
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
      },
    });
  }

  private holderRow(n: number, holderId: string | undefined, eff: ToolParams): HTMLElement {
    const options: SelectFieldItem[] = [
      {value: '', label: 'None'},
      {label: 'Predefined', options: PREDEFINED_HOLDERS.map(h => ({value: h.id, label: h.name}))},
    ];
    const custom = getCustomHolders();
    if (custom.length > 0) {
      options.push({label: 'Custom', options: custom.map(h => ({value: h.id, label: h.name}))});
    }
    if (holderId && !getToolHolder(holderId)) {
      options.push({value: holderId, label: holderId});
    }
    const select = selectField({
      id: 'tool-holder',
      options,
      value: holderId ?? '',
      css: methodSelectClass,
      onChange: v => {
        if (toolEditingLocked()) return;
        void setToolParams(n, {holderId: v || undefined});
      },
    });

    const manageBtn = button('tool-holders-open', 'Holders\u2026', 'Manage tool holders', () => {
      const entry = tools[n];
      const liveEff = effectiveToolParams(n);
      openToolHolderDialog(entry.holderId ?? liveEff.holderId, this.previewToolFor(n));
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
    return selectField({
      options: [
        {value: 'probe', label: 'Probe'},
        {value: 'manual', label: 'Manual'},
      ],
      value: probeMode ? 'probe' : 'manual',
      css: methodSelectClass,
      onChange: v => {
        if (!toolsLive()) return;
        const s = preferences.getSelect(PROBE_TYPE);
        if (s) {
          s.setValue(v);
          preferences.saveSetting(s);
        }
        this.refresh();
      },
    });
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
    return this.numButton({
      title: name,
      text,
      initial: mmToDisplay(value),
      onCommit: v => {
        const x = Number(v);
        if (isFinite(x) && x >= 0) {
          const s = preferences.floatSetting(name);
          s.setValue(currentToMm(x));
          preferences.saveSetting(s);
          this.refresh();
        }
      },
    });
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
  grid-template-columns: minmax(300px, 1.1fr) minmax(240px, 1fr) minmax(360px, 1.35fr);
  gap: 10px;
  min-height: 0;
  height: 100%;
`)

const previewClass = cssClass("toolsPreview", css`
  position: relative;
  background: var(--viewer-bg);
  border-radius: var(--radius-md);
  overflow: hidden;
  min-height: 0;
  height: 100%;
`)

const previewStageClass = cssClass("toolsPreviewStage", css`
  width: 100%;
  height: 100%;
`)

const previewEmptyClass = cssClass("toolsPreviewEmpty", css`
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted);
  font-size: var(--text-small);
  pointer-events: none;
  user-select: none;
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
  grid-template-columns: 1.6em minmax(0, 1fr) auto;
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
  box-shadow: inset 0 0 0 2px var(--accent);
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
  min-width: 3.4em;
  text-align: right;
`)

const mutedClass = cssClass("toolsMuted", css`
  color: var(--muted);
`)

const toolNumBtnClass = cssClass("toolsNumBtn", css`
  width: 100%;
  height: var(--ctrl-lg);
  padding: 0;
  background-color: var(--btn-bg);
  color: var(--btn-text);
  font-size: var(--text-small);
  font-weight: 400;
`)

const mutedBtnClass = cssClass("toolsMutedBtn", css`
  color: var(--muted);
`)

const tagClass = cssClass("toolsTag", css`
  display: inline-block;
  font-size: 0.78em;
  padding: 0.02em 0.45em;
  margin-left: 0.3em;
  border-radius: var(--radius-pill);
  color: white;
  vertical-align: middle;
`)

const refTagClass = cssClass("toolsTagRef", css`background: #8a8a8a;`)
const loadedTagClass = cssClass("toolsTagLoaded", css`background: #3f9a3f;`)
const programTagClass = cssClass("toolsTagProgram", css`background: var(--accent);`)
const warnTagClass = cssClass("toolsTagWarn", css`background: #ffc433; color: black;`)

const sideClass = cssClass("toolsSide", css`
  display: grid;
  grid-template-columns: minmax(115px, 0.85fr) minmax(0, 1.35fr);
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
  color: var(--btn-text);
`)

const methodSelectClass = cssClass("toolsMethod", css`
  width: 100%;
  height: var(--ctrl-lg);
  padding: 0;
  background-color: var(--btn-bg);
  color: var(--btn-text);
  border: none;
  font-size: var(--text-small);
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
