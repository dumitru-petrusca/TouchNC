import {panel} from './ui';
import {setControlsEnabled} from './stateView';
import {toolsLive, toolEditingLocked} from './toolAccess';
import {isOffline} from '../http/connection';
import {button, labelledButton} from './button';
import {Icon} from './icons';
import {NumpadType} from './numpad';
import {btnPrimaryClass, css, cssClass} from './commonStyles';
import {
  alertBanner, badge, numFieldButton, segmentedControl, selectField, SelectFieldItem, selectInlineClass, selectRow,
} from './controls';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {currentState, motionBlockReason} from '../machine/machine';
import {currentModal, currentToMm, mmToDisplay} from '../machine/modal';
import {
  connectionChannel, modalChannel, programModelChannel, statusReportChannel, tabSelectChannel, toolTableChannel,
} from '../events/eventbus';
import {preferences, PROBE_FEED, PROBE_MAX_TRAVEL, PROBE_OFFSET, PROBE_RETRACT, PROBE_TYPE, TAB_TOOLS} from '../config/preferences';
import {probe} from '../machine/probe';
import {
  checkToolOffsetConsistency, clearTool, CORNER_RADIUS_TYPES, effectiveToolParams, formatSignedOffset,
  formatSpindleToTipLength, getToolHolder, getToolHolders, hasProbeTool, isEmpty,
  isMeasured, isProbeTool, loadTool, referenceToolNumber, setToolParams, setToolType, spindleToTipLengthMm,
  TAPER_ANGLE_TYPES, TIP_ANGLE_TYPES, TOOL_COUNT, TOOL_MATERIAL_OPTIONS, TOOL_TYPE_OPTIONS, ToolOffsetCheck,
  ToolParams, tools, toolReferenceRequired, toolSlotLabel, validateToolStickout,
} from '../machine/tools';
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


class ToolsPage {
  private selected = 1
  private lastLoaded?: number
  private session = 0
  private sideTab: SideTab = 'measure'
  private viewer: ToolHolderViewer3D | null = null
  private viewerFailed = false
  private previewSlot?: number
  private previewHolderKey = ''
  private previewHadContent = false
  private lastPreviewSig = ''
  private readonly list = panel('tools-list', listClass)
  private readonly previewStage = panel('', previewStageClass)
  private readonly previewEmpty = panel('tools-preview-empty', previewEmptyClass, 'Empty slot')
  private readonly preview = panel('tools-preview', previewClass, [this.previewStage, this.previewEmpty])
  private readonly side = panel('tools-side', sideClass)

  /** The slot currently selected in the tool list. */
  selectedTool(): number {
    return this.selected;
  }

  build(): HTMLElement {
    activePage = this;
    connectionChannel.register(() => {
      this.session++;
      this.refresh();
    }, 'tools-page');
    toolTableChannel.register(() => this.refresh(), 'tools-page');
    modalChannel.register(e => {
      if (e.unitsChanged()) this.refresh();
    }, 'tools-page');
    programModelChannel.register(() => this.refresh(), 'tools-page');
    statusReportChannel.register(e => {
      if (e.nameChanged() || e.pinsChanged()) {
        this.refresh();
      }
    }, 'tools-page');
    tabSelectChannel.register(e => {
      if (e.tabId == TAB_TOOLS && this.ensureViewer()) {
        requestAnimationFrame(() => {
          this.viewer?.resize();
          if (this.previewHadContent) this.viewer?.fitCamera();
        });
      }
    }, 'tools-page');
    this.refresh();
    return panel('tools-page', pageClass, [this.list, this.preview, this.side]);
  }

  /**
   * The holder preview's WebGL viewer, created the first time the Tools tab is shown rather than at
   * startup, while another tab is ([N4]); null if WebGL is not available.
   */
  private ensureViewer(): ToolHolderViewer3D | null {
    if (this.viewer == null && !this.viewerFailed) {
      try {
        this.viewer = new ToolHolderViewer3D(this.previewStage);
      } catch {
        this.viewerFailed = true;
        return null;
      }
      // show the selected tool in the new viewer, framing it
      this.lastPreviewSig = '';
      this.previewHadContent = false;
      this.updatePreview();
    }
    return this.viewer;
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
    const ref = referenceToolNumber();
    const hasProbe = hasProbeTool();
    const rows: HTMLElement[] = [];
    for (let n = 1; n <= TOOL_COUNT; n++) {
      const empty = isEmpty(n);
      const unmeasured = !empty && !isMeasured(n);
      const offsetCheck = checkToolOffsetConsistency(n);
      const offsetMismatch = offsetCheck?.mismatch === true;
      const tagNodes: HTMLElement[] = [];
      if (n == ref) {
        tagNodes.push(tagElement('reference', refTagClass.name));
      }
      if (isProbeTool(n)) {
        tagNodes.push(tagElement('probe', probeTagClass.name));
      }
      if (n == loaded) {
        tagNodes.push(tagElement('loaded', loadedTagClass.name));
      }
      if (program.has(n)) {
        tagNodes.push(isMeasured(n) || (program.size <= 1 && !hasProbe)
            ? tagElement('in program', programTagClass.name)
            : tagElement('in program \u00b7 not measured', warnTagClass.name));
      }
      if (unmeasured) {
        const unmeasuredPill = badge('unmeasured', 'warning', undefined, unmeasuredTagClass);
        unmeasuredPill.dataset.tag = 'unmeasured';
        unmeasuredPill.title = unmeasuredTooltip(n);
        tagNodes.push(unmeasuredPill);
      } else if (offsetMismatch && offsetCheck) {
        const warnPill = badge('check offset', 'warning', undefined, offsetWarnTagClass);
        warnPill.dataset.tag = 'offset-warn';
        warnPill.title = offsetMismatchTooltip(offsetCheck);
        tagNodes.push(warnPill);
      }
      const summaryText = toolSlotLabel(n);
      const row = document.createElement('div');
      row.className = rowClass.name;
      row.classList.toggle(unmeasuredRowClass.name, unmeasured);
      row.classList.toggle(offsetWarnRowClass.name, offsetMismatch);
      row.classList.toggle(loadedRowClass.name, n == loaded);
      row.classList.toggle(selectedRowClass.name, n == this.selected);
      const numEl = document.createElement('span');
      numEl.className = numClass.name;
      numEl.textContent = String(n);
      const nameEl = document.createElement('span');
      nameEl.className = nameClass.name;
      const nameTextEl = document.createElement('span');
      nameTextEl.className = empty ? `${nameTextClass.name} ${mutedClass.name}` : nameTextClass.name;
      nameTextEl.textContent = empty ? 'empty' : summaryText;
      if (!empty) {
        nameTextEl.title = summaryText;
      }
      nameEl.appendChild(nameTextEl);
      for (const t of tagNodes) {
        nameEl.append(' ', t);
      }
      const lenEl = document.createElement('span');
      lenEl.className = lengthClass.name;
      lenEl.textContent = lengthText(n);
      row.append(numEl, nameEl, lenEl);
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
    const labelText = toolSlotLabel(n);
    const clear = labelledButton('', Icon.x, 'Clear', `Empty T${n}`, () =>
        new ConfirmDialog(`Clear T${n}${labelText ? ` (${labelText})` : ''}?`, this.guardEdit(() => clearTool(n))));
    clear.classList.add(clearBtnClass.name);
    clear.disabled = isEmpty(n) && !isMeasured(n);
    const summary = panel('', titleSummaryClass, labelText || 'empty');
    if (labelText) {
      summary.title = labelText;
    } else {
      summary.classList.add(mutedClass.name);
    }
    const title = panel('', titleRowClass, [panel('', titleTextClass, `T${n}`), summary, clear]);

    const subTabs = segmentedControl<SideTab>({
      id: 'tools-side-tabs',
      variant: 'track',
      css: fullSpanClass,
      ariaLabel: 'Tool settings mode',
      options: [
        {id: 'tools-tab-measure', value: 'measure', label: 'Measure', title: 'Measure tool length offset', disabled: !live},
        {id: 'tools-tab-geometry', value: 'geometry', label: 'Geometry', title: 'Edit tool CAM geometry parameters'},
      ],
      value: measuring ? 'measure' : 'geometry',
      onSelect: tab => {
        this.sideTab = tab;
        this.buildSide();
      },
    });

    const items: HTMLElement[] = [title, subTabs];
    const offsetCheck = checkToolOffsetConsistency(n);
    if (offsetCheck?.mismatch) {
      items.push(alertBanner(
        offsetMismatchMessage(offsetCheck),
        'warning',
        'tools-offset-warning',
        fullSpanClass,
      ));
    }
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
    return previewToolFor(n);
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
    const spindleToTipMm = spindleToTipLengthMm(n);
    const spindleToTipLabel = spindleToTipMm != undefined ? formatSpindleToTipLength(spindleToTipMm) : undefined;
    const holderKey = segments.length > 0 ? (holderId ?? 'custom') : '';
    const holderName = holder?.name;
    const sig = JSON.stringify({previewTool, segments, holderName, spindleToTipMm, spindleToTipLabel});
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
      holderName,
      bodyCount: 0,
      selectedSegmentIndex: -1,
      resetCamera,
      ...(spindleToTipMm != undefined ? {spindleToTipMm, spindleToTipLabel} : {}),
    });
  }

  private appendMeasureControls(items: HTMLElement[], n: number) {
    if (!isEmpty(n) && !isMeasured(n)) {
      items.push(alertBanner(
        unmeasuredMessage(n),
        'warning',
        'tools-unmeasured-warning',
        fullSpanClass,
      ));
    }
    const probeMode = this.probeMode();
    items.push(
      selectRow('Method', this.methodSelect(probeMode), fullSpanClass),
      this.settingButton(PROBE_OFFSET, 'Plate thickness', true),
    );
    if (probeMode) {
      items.push(
        this.settingButton(PROBE_FEED, 'Probe feed', false),
        this.settingButton(PROBE_MAX_TRAVEL, 'Max travel', false),
        this.settingButton(PROBE_RETRACT, 'Retract', true),
      );
    }
    const ref = referenceToolNumber();
    const canMeasure = () => toolsLive() && n == currentModal.tool && currentState.name == 'Idle'
        && (n == ref || !toolReferenceRequired());
    const measure = labelledButton('tools-measure', Icon.alightBottom, `Measure T${n}`,
        `Measure the length of T${n}`, () => { if (canMeasure()) probe.measure(); });
    measure.classList.add(btnPrimaryClass.name, measureClass.name);
    // E-Stop/Fault active or in alarm: disabled, and the tooltip says why ([R360])
    const blocked = motionBlockReason();
    measure.disabled = !canMeasure() || Boolean(blocked);
    if (n != ref && toolReferenceRequired()) {
      measure.textContent = `Measure T${ref} first`;
      measure.title = 'The reference tool length needs remeasurement';
    }
    if (blocked) measure.title = blocked;
    items.push(measure);
  }

  private appendGeometryControls(items: HTMLElement[], n: number) {
    const entry = tools[n];
    const eff = effectiveToolParams(n);
    const activeType = entry.type ?? eff.type;
    if (activeType == 'PROBE') {
      items.push(
        selectRow('Type', this.typeSelect(n, entry.type), fullSpanClass),
        this.lengthParamButton(n, 'tool-diameter', 'Tip \u00d8', 'Tip diameter', 'diameterMm', entry.diameterMm, eff.diameterMm, false),
        this.lengthParamButton(n, 'tool-shank-diameter', 'Shank \u00d8', 'Shank diameter', 'shankDiameterMm', entry.shankDiameterMm, eff.shankDiameterMm, false),
        this.stickoutButton(n, entry.stickoutMm, undefined, true),
        this.holderRow(n, entry.holderId),
      );
      return;
    }

    items.push(
      selectRow('Type', this.typeSelect(n, entry.type), fullSpanClass),
      this.lengthParamButton(n, 'tool-diameter', 'Diameter', 'Diameter', 'diameterMm', entry.diameterMm, eff.diameterMm, false),
      this.lengthParamButton(n, 'tool-shank-diameter', 'Shank \u00d8', 'Shank diameter', 'shankDiameterMm', entry.shankDiameterMm, eff.shankDiameterMm, false),
      this.lengthParamButton(n, 'tool-flute-length', 'Flute len', 'Flute length', 'fluteLengthMm', entry.fluteLengthMm, eff.fluteLengthMm, false),
      this.flutesButton(n, entry.flutes),
    );

    const optional: HTMLElement[] = [];
    if ((activeType && CORNER_RADIUS_TYPES.has(activeType)) || entry.cornerRadiusMm != undefined) {
      optional.push(this.lengthParamButton(n, 'tool-corner-radius', 'Corner R', 'Corner radius', 'cornerRadiusMm', entry.cornerRadiusMm, undefined, true));
    }
    if ((activeType && TIP_ANGLE_TYPES.has(activeType)) || entry.tipAngleDeg != undefined) {
      optional.push(this.angleParamButton(n, 'tool-tip-angle', 'Tip \u00b0', 'Tip angle', 'tipAngleDeg', entry.tipAngleDeg, 180));
    }
    if ((activeType && TAPER_ANGLE_TYPES.has(activeType)) || entry.taperAngleDeg != undefined) {
      optional.push(this.angleParamButton(n, 'tool-taper-angle', 'Taper \u00b0', 'Taper angle', 'taperAngleDeg', entry.taperAngleDeg, 90));
    }
    items.push(
      ...optional,
      this.stickoutButton(n, entry.stickoutMm, entry.fluteLengthMm ?? eff.fluteLengthMm, optional.length % 2 == 0),
      selectRow('Material', this.materialSelect(n, entry.material), fullSpanClass),
      this.holderRow(n, entry.holderId),
    );
  }

  private typeSelect(n: number, value: string | undefined): HTMLSelectElement {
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
      css: selectInlineClass,
      onChange: v => {
        if (toolEditingLocked()) return;
        void setToolType(n, v || undefined);  // [R292] fills unset fields with type defaults
      },
    });
  }

  private materialSelect(n: number, value: string | undefined): HTMLSelectElement {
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
      css: selectInlineClass,
      onChange: v => {
        if (toolEditingLocked()) return;
        void setToolParams(n, {material: v || undefined});
      },
    });
  }

  /** Shared inline-labelled numeric field button wired through `numFieldButton` with edit/session guard. */
  private numButton(opts: {
    id?: string;
    label: string;
    title: string;
    text: string;
    initial: string;
    type?: NumpadType;
    muted?: boolean;
    fullWidth?: boolean;
    onCommit: (raw: string) => void;
  }): HTMLButtonElement {
    return numFieldButton({
      id: opts.id,
      label: opts.label,
      title: opts.title,
      valueText: opts.text,
      getNumpadValue: () => opts.initial,
      type: opts.type ?? NumpadType.FLOAT,
      variant: 'inline',
      css: (opts.muted ? mutedBtnClass : undefined)
        ? mutedBtnClass.plus(opts.fullWidth ? fullSpanClass : undefined)
        : opts.fullWidth
          ? fullSpanClass
          : undefined,
      onBeforeOpen: () => !toolEditingLocked(),
      onCommit: this.guardEdit(opts.onCommit),
    });
  }

  private lengthParamButton(
      n: number,
      id: string,
      fieldLabel: string,
      title: string,
      field: 'diameterMm' | 'fluteLengthMm' | 'shankDiameterMm' | 'cornerRadiusMm',
      storedMm: number | undefined,
      hintMm: number | undefined,
      allowZero: boolean,
  ): HTMLElement {
    return this.numButton({
      id,
      label: fieldLabel,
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
      fieldLabel: string,
      title: string,
      field: 'tipAngleDeg' | 'taperAngleDeg',
      storedDeg: number | undefined,
      maxExclusive: number,
  ): HTMLElement {
    return this.numButton({
      id,
      label: fieldLabel,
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
      label: 'Flutes',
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

  private stickoutButton(
      n: number,
      storedMm: number | undefined,
      fluteLengthMm: number | undefined,
      fullWidth: boolean,
  ): HTMLElement {
    return this.numButton({
      id: 'tool-stickout',
      label: 'Stickout',
      title: 'Stickout (tip to holder nose)',
      text: storedMm != undefined ? mmToDisplay(storedMm) : '\u2014',
      initial: storedMm != undefined ? mmToDisplay(storedMm) : '',
      muted: storedMm == undefined,
      fullWidth,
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

  private holderRow(n: number, holderId: string | undefined): HTMLElement {
    const options: SelectFieldItem[] = [
      {value: '', label: 'None'},
      ...getToolHolders().map(h => ({value: h.id, label: h.name})),
    ];
    if (holderId && !getToolHolder(holderId)) {
      options.push({value: holderId, label: holderId});
    }
    const select = selectField({
      id: 'tool-holder',
      options,
      value: holderId ?? '',
      css: selectInlineClass,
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
    return panel('', holderControlClass, [selectRow('Holder', select), manageBtn]);
  }

  private probeMode(): boolean {
    try {
      return probe.isProbeMode();
    } catch (e) {
      return true;  // preferences not loaded yet
    }
  }

  private methodSelect(probeMode: boolean): HTMLSelectElement {
    return selectField({
      options: [
        {value: 'probe', label: 'Probe'},
        {value: 'manual', label: 'Manual'},
      ],
      value: probeMode ? 'probe' : 'manual',
      css: selectInlineClass,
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

  /** A probe setting as an inline-labelled button that opens the numpad (values in active units, stored in mm). */
  private settingButton(name: string, fieldLabel: string, fullWidth: boolean): HTMLElement {
    let value = 0;
    try {
      value = preferences.floatSetting(name).getValue();
    } catch (e) {
      // preferences not loaded yet
    }
    const isFeed = name == PROBE_FEED;
    const text = isFeed ? '' + Math.round(+mmToDisplay(value)) : mmToDisplay(value);
    return this.numButton({
      label: fieldLabel,
      title: name,
      text,
      initial: mmToDisplay(value),
      fullWidth,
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

function lengthText(n: number): string {
  if (!isMeasured(n)) {
    return '\u2014';
  }
  const v = tools[n].offset;
  return n == referenceToolNumber() ? mmToDisplay(0) : `${v > 0 ? '+' : ''}${mmToDisplay(v)}`;
}

function unmeasuredTooltip(n: number): string {
  return n == referenceToolNumber()
    ? 'Reference tool length has not been measured'
    : 'Tool length offset has not been measured';
}

function unmeasuredMessage(n: number): string {
  const ref = referenceToolNumber();
  if (n == ref) {
    return `Reference tool T${ref} is not measured. Measure T${ref} on the tool setter first.`;
  }
  if (!isMeasured(ref) || toolReferenceRequired()) {
    return `T${n} is not measured. Measure reference tool T${ref} first, then measure T${n}.`;
  }
  return `T${n} is not measured. Measure T${n} on the tool setter before running.`;
}

function offsetMismatchTooltip(check: ToolOffsetCheck): string {
  return `Measured ${formatSignedOffset(check.measuredMm)} vs expected ${formatSignedOffset(check.expectedMm)} (off by ${formatSignedOffset(check.deltaMm)})`;
}

function offsetMismatchMessage(check: ToolOffsetCheck): string {
  return `Offset ${formatSignedOffset(check.measuredMm)} doesn't match geometry (expected ${formatSignedOffset(check.expectedMm)}, off by ${formatSignedOffset(check.deltaMm)}). Check tool, holder, stickout, or re-measure.`;
}

function tagElement(text: string, cls: string): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = `${tagClass.name} ${cls}`;
  el.textContent = text;
  return el;
}

export function toolsPanel(): HTMLElement {
  return new ToolsPage().build();
}

/** The most recently built Tools page, whose selected slot the top-bar `Holders` button uses. */
let activePage: ToolsPage | undefined;

/** Cutter geometry of slot `n` for the [U89] holder preview. */
function previewToolFor(n: number): HolderPreviewTool {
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

/**
 * Opens [U89] on the holder of the tool selected on the Tools page (else the spindle tool), with
 * that tool in the preview ([R288]). Ignored while tool editing is locked.
 */
export function openHoldersForSelectedTool(): void {
  if (toolEditingLocked()) return;
  const n = activePage?.selectedTool() ?? currentModal.tool;
  if (!Number.isInteger(n) || n < 1 || n > TOOL_COUNT) {
    openToolHolderDialog();
    return;
  }
  openToolHolderDialog(tools[n].holderId ?? effectiveToolParams(n).holderId, previewToolFor(n));
}

/** The Tools top-bar `Holders` button (`#tools-holders-btn`, [R288]), disabled while tool editing is locked. */
export function toolHoldersButton(): HTMLButtonElement {
  const btn = labelledButton('tools-holders-btn', Icon.holder, 'Holders', 'Manage tool holders',
      () => openHoldersForSelectedTool());
  const update = () => {
    const locked = toolEditingLocked();
    if (btn.disabled != locked) btn.disabled = locked;
  };
  connectionChannel.register(update, 'tools-holders-btn');
  toolTableChannel.register(update, 'tools-holders-btn');
  statusReportChannel.register(e => {
    if (e.nameChanged()) update();
  }, 'tools-holders-btn');
  update();
  return btn;
}

const pageClass = cssClass("toolsPage", css`
  display: grid;
  grid-template-columns: minmax(330px, 1.45fr) minmax(220px, 0.9fr) minmax(310px, 1fr);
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
  position: relative;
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

const warnRowStyle = css`
  background: var(--warning-soft);
  box-shadow: inset 4px 0 0 0 var(--warning);
`

const offsetWarnRowClass = cssClass("toolsRowOffsetWarn", warnRowStyle)
const unmeasuredRowClass = cssClass("toolsRowUnmeasured", warnRowStyle)

const loadedRowClass = cssClass("toolsRowLoaded", css`
  background: var(--btn-on-bg);
`)

const selectedRowClass = cssClass("toolsRowSelected", css`
  box-shadow: inset 0 0 0 2px var(--accent);
`)

const selectedWarnRowStyle = css`
  box-shadow: inset 4px 0 0 0 var(--warning), inset 0 0 0 2px var(--accent);
`

cssClass("toolsRowSelected.toolsRowOffsetWarn", selectedWarnRowStyle)
cssClass("toolsRowSelected.toolsRowUnmeasured", selectedWarnRowStyle)

const warnLengthStyle = css`
  color: var(--msg-warning);
  font-weight: 700;
`

cssClass("toolsRowOffsetWarn .toolsLength", warnLengthStyle)
cssClass("toolsRowUnmeasured .toolsLength", warnLengthStyle)

const numClass = cssClass("toolsNum", css`
  font-weight: 700;
`)

const nameClass = cssClass("toolsName", css`
  display: flex;
  align-items: center;
  gap: 0.35em;
  min-width: 0;
  overflow: hidden;
  white-space: normal;
`)

const nameTextClass = cssClass("toolsNameText", css`
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`)

const lengthClass = cssClass("toolsLength", css`
  font-variant-numeric: tabular-nums;
  min-width: 3.4em;
  text-align: right;
`)

const mutedClass = cssClass("toolsMuted", css`
  color: var(--muted);
`)

const mutedBtnClass = cssClass("toolsMutedBtn", css``)

cssClass("toolsMutedBtn .numFieldInlineValue", css`
  color: var(--muted);
  font-weight: 600;
`)

const tagClass = cssClass("toolsTag", css`
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  font-size: 0.78em;
  line-height: 1.2;
  padding: 0.05em 0.5em;
  border-radius: var(--radius-pill);
  color: white;
  white-space: nowrap;
`)

const refTagClass = cssClass("toolsTagRef", css`background: #8a8a8a;`)
const probeTagClass = cssClass("toolsTagProbe", css`background: #c8374b;`)
const loadedTagClass = cssClass("toolsTagLoaded", css`background: #3f9a3f;`)
const programTagClass = cssClass("toolsTagProgram", css`background: var(--accent);`)
const warnTagClass = cssClass("toolsTagWarn", css`background: #ffc433; color: black;`)
const warnBadgeTagStyle = css`
  flex-shrink: 0;
  padding: 0.05em 0.5em;
  font-size: 0.78em;
  line-height: 1.2;
`
const offsetWarnTagClass = cssClass("toolsTagOffsetWarn", warnBadgeTagStyle)
const unmeasuredTagClass = cssClass("toolsTagUnmeasured", warnBadgeTagStyle)

const sideClass = cssClass("toolsSide", css`
  display: grid;
  grid-template-columns: 1fr 1fr;
  grid-auto-rows: max-content;
  gap: 8px;
  align-content: start;
  overflow-y: auto;
  min-height: 0;
  font-size: var(--text-small);
`)

const fullSpanClass = cssClass("toolsFullSpan", css`
  grid-column: 1 / -1;
`)

const titleRowClass = cssClass("toolsTitleRow", css`
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 10px;
  align-items: center;
`)

const clearBtnClass = cssClass("toolsClearBtn", css`
  height: var(--ctrl-sm);
  width: auto;
  padding: 0 12px;
  background-color: var(--card-bg);
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 600;
  white-space: nowrap;
`)

cssClass("toolsClearBtn:hover:not(:disabled)", css`
  background-color: var(--menu-hover);
`)

cssClass("toolsClearBtn:disabled", css`
  background-color: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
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

const measureClass = cssClass("toolsMeasure", css`
  grid-column: 1 / -1;
  height: 48px;
  margin-top: 4px;
  font-size: var(--text-small);
`)

const holderControlClass = cssClass("toolsHolderControl", css`
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px;
  align-items: stretch;
`)

const holdersBtnClass = cssClass("toolsHoldersBtn", css`
  height: var(--ctrl-md);
  width: auto;
  padding: 0 14px;
  background-color: var(--card-bg);
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 600;
  white-space: nowrap;
`)

cssClass("toolsHoldersBtn:hover:not(:disabled)", css`
  background-color: var(--menu-hover);
`)

cssClass("toolsHoldersBtn:disabled", css`
  background-color: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
`)
