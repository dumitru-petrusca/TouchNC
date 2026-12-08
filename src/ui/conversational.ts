import {panel} from './ui';
import {button, labelledButton} from './button';
import {Icon} from './icons';
import {Numpad, NumpadType} from './numpad';
import {css, cssClass, setToggled} from './commonStyles';
import {cssVar} from './theme';
import {sendCommandAndGetStatus} from '../http/http';
import {currentState, wposToXYZ} from '../machine/machine';
import {currentModal, currentToMm, isInchMode, mmToCurrent} from '../machine/modal';
import {onToolsChanged, tools} from '../machine/tools';
import {positionChannel, stateChannel, toolChannel, unitChannel} from '../events/eventbus';
import {TAB_MANUAL, TAB_PROGRAM} from '../config/preferences';
import {FS, FSType} from '../fs/fs';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {AlertDialog} from '../dialog/alertdlg';
import {InputDialog} from '../dialog/inputdlg';
import {messages} from '../messages/messages';
import {diameterFromDescription} from '../toolpath/gcodeModel';
import {selectTab} from './tabs';
import {loadGeneratedGCode, runLoadedProgram, setIdleRunOverride} from './program';
import {mdiRows} from './mdi';
import {MANUAL_OPS, ManualOp, moveCommands, Param, Point, Values, withDefaults} from './conversational/op';
import {MILL_OPS, MillOp, MillParam, MillParamSection, MillProgramResult, withMillDefaults} from './conversational/millOps';
import {ConversationalPreview3D, PreviewSummary} from './conversational/preview3d';

/**
 * The Manual page:
 *  - MDI: type and send G-code commands directly.
 *  - Positioning ops (Circle, Grid): 2D point patterns stepped through with "Next".
 *  - Milling ops (Face, Circ Pocket, Rect Pocket, Slot): conversational G-code generators with
 *    live 3D toolpath + stock simulation preview right here, plus Run (handoff to Program tab),
 *    Send to Program, and Save to SD card.
 */

const STORAGE_KEY = 'touchnc.manual';
const CONV_TEMP_FILE = '_conv.nc';

interface Stored {
  op: string
  values: Record<string, Values>
  millValues: Record<string, Values>
  millSubTab: MillParamSection
  clearance: number
}

function loadStored(): Stored {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return {
      op: s.op ?? MDI,
      values: s.values ?? {},
      millValues: s.millValues ?? {},
      millSubTab: s.millSubTab == 'cutting' ? 'cutting' : 'geometry',
      clearance: typeof s.clearance == 'number' ? s.clearance : 5,
    };
  } catch (e) {
    return {op: MDI, values: {}, millValues: {}, millSubTab: 'geometry', clearance: 5};
  }
}

const decimals = () => isInchMode() ? 3 : 2;
const fmt = (v: number) => v.toFixed(decimals());
const fmtMm = (mm: number) => mmToCurrent(mm).toFixed(decimals());
const fmtFeedMm = (mmPerMin: number) => isInchMode() ? mmToCurrent(mmPerMin).toFixed(1) : String(Math.round(mmPerMin));
const unitSuffix = () => isInchMode() ? 'in' : 'mm';
const feedSuffix = () => isInchMode() ? 'ipm' : 'mm/m';

/** The work position in the current units (for Circle / Grid 2D ops). */
const machineXYZ = () => (currentState.wpos ?? [0, 0, 0]).map(v => mmToCurrent(v));

/** Extracts a cutter diameter in mm from the active tool table entry's name, if present. */
function activeToolInfo(): { number: number, name: string, diameterMm?: number } {
  const n = currentModal.tool;
  const entry = tools[n];
  const name = entry?.name ?? '';
  const diameterMm = name ? diameterFromDescription(name) : undefined;
  return {number: n, name, diameterMm};
}

class ManualPage {
  private stored = loadStored()
  private mode: 'mdi' | 'point' | 'mill' = 'mdi'
  private op: ManualOp = MANUAL_OPS[0]
  private millOp: MillOp = MILL_OPS[0]
  private target = 0
  private done = new Set<number>()
  private points: Point[] = []
  private lastMillResult?: MillProgramResult
  private lastMillSummary?: PreviewSummary
  private uploading = false

  private readonly canvas = document.createElement('canvas')
  private readonly preview3d = new ConversationalPreview3D()
  private readonly opButtons = new Map<string, HTMLButtonElement>()
  private readonly setup = panel('manual-setup', setupClass)
  private readonly millSetup = panel('conv-setup', millSetupClass)
  private readonly millSubTabs = panel('', subTabsClass)
  private readonly millFields = panel('conv-fields', millFieldsClass)
  private readonly millActions = panel('conv-actions', millActionsClass)
  private readonly goBtn = labelledButton('manual-go', Icon.play, 'Next', 'Move the machine to the selected point (then the next one is selected)', () => this.go())
  private readonly runBtn = labelledButton('conv-run', Icon.play, 'Run', 'Upload to SD, open in Program tab, and run', () => this.runMillOp())
  private readonly sendBtn = button('conv-program', 'Program', 'Upload to SD and inspect on the Program tab', () => this.sendToProgram(), '', actionBtnClass)
  private readonly saveBtn = button('conv-save', 'Save\u2026', 'Save G-code file to SD card', () => this.saveToSD(), '', actionBtnClass)
  private readonly mdiPanel = mdiRows(MDI_LINES)
  private preview?: HTMLElement
  /** Preview transform: work coordinates to canvas pixels (for 2D Circle/Grid). */
  private view = {scale: 1, ox: 0, oy: 0}
  private pointRadius = 18

  build(): HTMLElement {
    const opButton = (name: string, label: string, title: string, icon: string, click: () => void) => {
      const b = button(`manual-op-${name}`, '', title, click, '', opBtnClass);
      b.innerHTML = `<svg viewBox="0 0 24 24" width="1.25em" height="1.25em" fill="none" stroke="currentColor" stroke-width="1.6">${icon}</svg><span>${label}</span>`;
      this.opButtons.set(name, b);
      return b;
    };

    const ops = panel('manual-ops', opsClass, [
      opButton(MDI, 'MDI', 'Type and send G-code commands', MDI_ICON, () => this.selectMdi()),
      ...MANUAL_OPS.map(op => opButton(op.name, op.label, op.title, op.icon, () => this.selectPointOp(op))),
      panel('', opsDividerClass),
      ...MILL_OPS.map(op => opButton(op.name, op.label, op.title, op.icon, () => this.selectMillOp(op))),
    ]);

    const preview = this.preview = panel('manual-preview', previewClass, [this.canvas, this.preview3d.root]);
    this.mdiPanel.classList.add(mdiPanelClass.name);
    this.canvas.onpointerup = e => this.tap(e);
    new ResizeObserver(() => {
      if (this.mode == 'point') {
        this.draw();
      }
    }).observe(preview);

    this.goBtn.classList.add(goClass.name);
    this.runBtn.classList.add(runBtnClass.name);
    this.millActions.replaceChildren(this.runBtn, this.sendBtn, this.saveBtn);
    this.millSetup.replaceChildren(this.millSubTabs, this.millFields, this.millActions);

    positionChannel.register(() => this.refreshLive(), 'manual-page');
    stateChannel.register(() => this.refreshLive(), 'manual-page');
    unitChannel.register(() => this.onUnitsOrToolsChanged(), 'manual-page');
    toolChannel.register(() => this.onUnitsOrToolsChanged(), 'manual-page');
    onToolsChanged(() => this.onUnitsOrToolsChanged());
    window.addEventListener('themechange', () => {
      if (this.mode == 'point') {
        this.draw();
      }
    });

    const savedPoint = MANUAL_OPS.find(o => o.name == this.stored.op);
    const savedMill = MILL_OPS.find(o => o.name == this.stored.op);
    if (savedPoint) {
      this.selectPointOp(savedPoint);
    } else if (savedMill) {
      this.selectMillOp(savedMill);
    } else {
      this.selectMdi();
    }

    return panel('manual', pageClass, [panel('', topClass, [ops, preview, this.setup, this.millSetup, this.mdiPanel])]);
  }

  private save() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this.stored));
  }

  private onUnitsOrToolsChanged() {
    if (this.mode == 'point') {
      this.changedPoint();
    } else if (this.mode == 'mill') {
      this.buildMillSetup();
      this.refreshMillPreview(false);
    }
  }

  // ---- mode switching

  private setMode(mode: 'mdi' | 'point' | 'mill', activeName: string) {
    this.mode = mode;
    this.stored.op = activeName;
    this.save();
    this.opButtons.forEach((b, name) => setToggled(b, name == activeName));

    this.mdiPanel.style.display = mode == 'mdi' ? 'grid' : 'none';
    if (this.preview) {
      this.preview.style.display = mode == 'mdi' ? 'none' : '';
    }
    this.canvas.style.display = mode == 'point' ? '' : 'none';
    this.preview3d.setVisible(mode == 'mill');
    this.setup.style.display = mode == 'point' ? '' : 'none';
    this.millSetup.style.display = mode == 'mill' ? '' : 'none';

    if (mode != 'mill') {
      setIdleRunOverride(undefined);
    }
  }

  private selectMdi() {
    this.setMode('mdi', MDI);
  }

  private selectPointOp(op: ManualOp) {
    this.op = op;
    this.target = 0;
    this.setMode('point', op.name);
    this.changedPoint();
  }

  private selectMillOp(op: MillOp) {
    this.millOp = op;
    // On first visit before customizing Tool Ø, adopt active tool's parsed diameter if available.
    if (!this.stored.millValues[op.name]) {
      const info = activeToolInfo();
      if (info.diameterMm) {
        this.stored.millValues[op.name] = {toolDia: info.diameterMm};
      }
    }
    this.setMode('mill', op.name);
    this.buildMillSetup();
    this.refreshMillPreview(true);
  }

  // ---- Point operations (Circle, Grid)

  private get values(): Values {
    return withDefaults(this.op, this.stored.values[this.op.name]);
  }

  private setValue(key: string, v: number) {
    this.stored.values[this.op.name] = {...this.values, [key]: v};
    this.changedPoint();
  }

  private changedPoint() {
    this.save();
    this.points = this.op.points(this.values);
    this.done.clear();
    this.target = Math.min(this.target, Math.max(0, this.points.length - 1));
    this.buildPointSetup();
    this.refreshLive();
  }

  private select(i: number) {
    if (i >= 0 && i < this.points.length) {
      this.target = i;
      this.refreshLive();
    }
  }

  private go() {
    const p = this.points[this.target];
    if (!p || currentState.name != 'Idle') {
      return;
    }
    const commands = moveCommands(p, {
      clearance: this.stored.clearance, lift: true, currentZ: machineXYZ()[2], decimals: decimals() + 1,
    });
    const index = this.target;
    if (this.done.size >= this.points.length) {
      this.done.clear();
    }
    commands.reduce((chain, c) => chain.then(() => sendCommandAndGetStatus(c)), Promise.resolve())
        .then(() => {
          this.done.add(index);
          if (index == this.target) {
            this.target = this.nextUndone(index);
          }
          this.refreshLive();
        });
  }

  private nextUndone(i: number): number {
    for (let k = 1; k <= this.points.length; k++) {
      const j = (i + k) % this.points.length;
      if (!this.done.has(j)) {
        return j;
      }
    }
    return i;
  }

  private buildPointSetup() {
    const rows: HTMLElement[] = [];
    const v = this.values;
    for (const p of this.op.params) {
      rows.push(panel('', paramLabelClass, p.label), this.pointValueButton(p, v[p.key]));
    }
    rows.push(panel('', paramLabelClass, 'Clearance Z'),
        this.numberButton('manual-clearance', fmt(this.stored.clearance), NumpadType.FLOAT, () => '' + this.stored.clearance, x => {
          this.stored.clearance = x;
          this.changedPoint();
        }));
    rows.push(this.goBtn);
    this.setup.replaceChildren(...rows);
  }

  private pointValueButton(p: Param, value: number): HTMLElement {
    if (p.kind == 'toggle') {
      const b = button('', value ? 'On' : 'Off', p.label, () => this.setValue(p.key, value ? 0 : 1));
      setToggled(b, !!value);
      return b;
    }
    const text = p.kind == 'count' ? '' + Math.round(value) : p.kind == 'angle' ? `${+value.toFixed(2)}\u00b0` : fmt(value);
    return this.numberButton('', text, p.kind == 'count' ? NumpadType.INTEGER : NumpadType.FLOAT, () => '' + value, x => {
      const lo = p.min ?? -1e6, hi = p.max ?? 1e6;
      this.setValue(p.key, Math.min(hi, Math.max(lo, p.kind == 'count' ? Math.round(x) : x)));
    });
  }

  // ---- Conversational Milling operations (Face, Circ Pocket, Rect Pocket, Slot)

  private get millValues(): Values {
    return withMillDefaults(this.millOp, this.stored.millValues[this.millOp.name]);
  }

  private setMillValue(key: string, v: number) {
    this.stored.millValues[this.millOp.name] = {...this.millValues, [key]: v};
    this.save();
    this.buildMillSetup();
    this.refreshMillPreview(false);
  }

  private setMillValues(patch: Values) {
    this.stored.millValues[this.millOp.name] = {...this.millValues, ...patch};
    this.save();
    this.buildMillSetup();
    this.refreshMillPreview(false);
  }

  private setMillSubTab(tab: MillParamSection) {
    this.stored.millSubTab = tab;
    this.save();
    this.buildMillSetup();
  }

  private paramByKey(key: string): MillParam | undefined {
    return this.millOp.params.find(p => p.key == key);
  }

  private buildMillSetup() {
    const sub = this.stored.millSubTab;
    const geomTab = button('conv-tab-geom', 'Geometry', 'Feature dimensions and position', () => this.setMillSubTab('geometry'), '', subTabBtnClass);
    const cutTab = button('conv-tab-cut', 'Cutting', 'Tool, spindle, feeds, and stepover', () => this.setMillSubTab('cutting'), '', subTabBtnClass);
    setToggled(geomTab, sub == 'geometry');
    setToggled(cutTab, sub == 'cutting');
    this.millSubTabs.replaceChildren(geomTab, cutTab);

    const v = this.millValues;
    const nodes: HTMLElement[] = [];

    if (sub == 'geometry') {
      const originP = this.paramByKey('origin');
      if (originP) {
        nodes.push(this.millChoiceRow(originP, v[originP.key]));
      }

      // Position row: X, Y, plus a one-tap "Here" button grabbing current work XY
      const xKey = this.paramByKey('cx') ? 'cx' : 'x';
      const yKey = this.paramByKey('cy') ? 'cy' : 'y';
      const xP = this.paramByKey(xKey)!;
      const yP = this.paramByKey(yKey)!;
      const hereBtn = button('conv-here', 'Here', 'Use current work X and Y position', () => {
        const wpos = currentState.wpos ?? [0, 0, 0];
        this.setMillValues({
          [xKey]: Number(wpos[0].toFixed(3)),
          [yKey]: Number(wpos[1].toFixed(3)),
        });
      }, '', hereBtnClass);
      nodes.push(panel('', xyRowClass, [
        this.millFieldCell(xP, v[xP.key]),
        this.millFieldCell(yP, v[yP.key]),
        panel('', fieldCellClass, [panel('', microLabelClass, 'Work XY'), hereBtn]),
      ]));

      // Remaining geometry fields
      const skip = new Set(['origin', xKey, yKey]);
      const rest = this.millOp.params.filter(p => p.section == 'geometry' && !skip.has(p.key));
      this.appendMillFieldRows(nodes, rest, v);

      // Clickable summary of active cutting parameters so feeds/RPM are always visible
      const cutSummary = this.cuttingSummaryText(v);
      const summaryBtn = button('conv-cut-summary', '', 'Edit tool, spindle, and feeds', () => this.setMillSubTab('cutting'), '', summaryChipClass);
      summaryBtn.innerHTML = `<span>${cutSummary}</span><span class="convChipArrow">\u203a</span>`;
      nodes.push(summaryBtn);
    } else {
      // Cutting tab: Tool Ø row with optional auto-fill from active tool name
      const toolP = this.paramByKey('toolDia')!;
      const tInfo = activeToolInfo();
      if (tInfo.diameterMm != undefined) {
        const fromToolBtn = button('conv-from-tool', `Use T${tInfo.number} (\u00d8${fmtMm(tInfo.diameterMm)})`,
            `Set Tool \u00d8 from ${tInfo.name}`, () => this.setMillValue('toolDia', tInfo.diameterMm!), '', toolSyncBtnClass);
        nodes.push(panel('', pairRowClass, [
          this.millFieldCell(toolP, v[toolP.key]),
          panel('', fieldCellClass, [panel('', microLabelClass, tInfo.name || `Tool ${tInfo.number}`), fromToolBtn]),
        ]));
      } else {
        nodes.push(this.millFieldCell(toolP, v[toolP.key]));
      }

      const rest = this.millOp.params.filter(p => p.section == 'cutting' && p.key != 'toolDia');
      this.appendMillFieldRows(nodes, rest, v);
    }

    this.millFields.replaceChildren(...nodes);
  }

  private appendMillFieldRows(nodes: HTMLElement[], params: MillParam[], v: Values) {
    let i = 0;
    while (i < params.length) {
      const p = params[i];
      if (p.kind == 'choice') {
        nodes.push(this.millChoiceRow(p, v[p.key]));
        i++;
      } else if (p.compact && i + 1 < params.length && params[i + 1].compact && params[i + 1].kind != 'choice') {
        nodes.push(panel('', pairRowClass, [
          this.millFieldCell(p, v[p.key]),
          this.millFieldCell(params[i + 1], v[params[i + 1].key]),
        ]));
        i += 2;
      } else {
        nodes.push(this.millFieldCell(p, v[p.key]));
        i++;
      }
    }
  }

  private millFieldCell(p: MillParam, valueMm: number): HTMLElement {
    const labelSuffix = p.kind == 'length' ? ` (${unitSuffix()})` : p.kind == 'feed' ? ` (${feedSuffix()})` : '';
    const micro = panel('', microLabelClass, p.label + labelSuffix);
    const displayVal = this.formatMillParam(p, valueMm);
    const numType = p.kind == 'rpm' || p.kind == 'percent' ? NumpadType.INTEGER : NumpadType.FLOAT;
    const getInput = () => {
      if (p.kind == 'length') return '' + Number(mmToCurrent(valueMm).toFixed(decimals()));
      if (p.kind == 'feed') return '' + Number(mmToCurrent(valueMm).toFixed(isInchMode() ? 1 : 0));
      return '' + Number(valueMm.toFixed(2));
    };
    const btn = this.numberButton(`conv-param-${p.key}`, displayVal, numType, getInput, raw => {
      let val = p.kind == 'length' || p.kind == 'feed' ? currentToMm(raw) : raw;
      if (p.kind == 'rpm' || p.kind == 'percent') {
        val = Math.round(val);
      }
      const lo = p.min ?? -1e6, hi = p.max ?? 1e6;
      this.setMillValue(p.key, Math.min(hi, Math.max(lo, val)));
    }, millValBtnClass);
    return panel('', fieldCellClass, [micro, btn]);
  }

  private millChoiceRow(p: MillParam, value: number): HTMLElement {
    const idx = Math.round(value);
    const btns = (p.choices ?? []).map((text, i) => {
      const b = button(`conv-choice-${p.key}-${i}`, text, `${p.label}: ${text}`, () => this.setMillValue(p.key, i), '', choiceBtnClass);
      setToggled(b, idx == i);
      return b;
    });
    return panel('', choiceRowClass, [
      panel('', choiceLabelClass, p.label),
      panel('', choiceGroupClass, btns),
    ]);
  }

  private formatMillParam(p: MillParam, valueMm: number): string {
    switch (p.kind) {
      case 'length': return fmtMm(valueMm);
      case 'feed': return fmtFeedMm(valueMm);
      case 'rpm': return String(Math.round(valueMm));
      case 'percent': return `${Math.round(valueMm)}%`;
      case 'angle': return `${+valueMm.toFixed(1)}\u00b0`;
      case 'choice': return p.choices?.[Math.round(valueMm)] ?? '';
    }
  }

  private featureSubtitle(v: Values): string {
    const u = unitSuffix();
    switch (this.millOp.name) {
      case 'face':
        return `${fmtMm(v.width)} \u00d7 ${fmtMm(v.length)} \u00d7 ${fmtMm(v.depth)} ${u} \u00b7 \u00d8${fmtMm(v.toolDia)}`;
      case 'circ-pocket':
        return `\u00d8${fmtMm(v.dia)} \u00d7 ${fmtMm(v.depth)} ${u} \u00b7 Tool \u00d8${fmtMm(v.toolDia)}`;
      case 'rect-pocket':
        return `${fmtMm(v.width)} \u00d7 ${fmtMm(v.length)} \u00d7 ${fmtMm(v.depth)} ${u} \u00b7 \u00d8${fmtMm(v.toolDia)}`;
      case 'slot':
        return `${fmtMm(v.length)} \u00d7 ${fmtMm(v.width)} \u00d7 ${fmtMm(v.depth)} ${u}${Math.abs(v.angle) > 0.01 ? ` @ ${+v.angle.toFixed(1)}\u00b0` : ''}`;
      default:
        return '';
    }
  }

  private cuttingSummaryText(v: Values): string {
    const parts = [
      `\u00d8${fmtMm(v.toolDia)} ${unitSuffix()}`,
      `${Math.round(v.rpm)} RPM`,
      `F${fmtFeedMm(v.feed)}`,
      `\u0394Z ${fmtMm(v.stepdown)}`,
      `${Math.round(v.stepover)}%`,
    ];
    if (this.paramByKey('cutDir')) {
      parts.push(Math.round(v.cutDir) == 0 ? 'Climb' : 'Conv');
    } else if (this.paramByKey('pattern')) {
      parts.push(Math.round(v.pattern) == 0 ? 'Zig-Zag' : 'One-Way');
    }
    return parts.join(' \u00b7 ');
  }

  private refreshMillPreview(forceFit: boolean) {
    const v = this.millValues;
    const toolNum = currentModal.tool > 0 ? currentModal.tool : 1;
    const res = this.millOp.generate(v, {inches: isInchMode(), toolNumber: toolNum});
    this.lastMillResult = res;
    this.lastMillSummary = this.preview3d.renderProgram(
        this.millOp.title,
        this.featureSubtitle(v),
        res,
        wposToXYZ(currentState),
        forceFit,
    );
    this.syncMillActionButtons();
  }

  private syncMillActionButtons() {
    if (this.mode != 'mill') {
      return;
    }
    const valid = !!this.lastMillSummary?.valid && !!this.lastMillResult?.gcode;
    const idle = currentState.name == 'Idle';
    const busy = this.uploading;
    this.runBtn.disabled = !valid || !idle || busy;
    this.sendBtn.disabled = !valid || !idle || busy;
    this.saveBtn.disabled = !valid || busy;
    setIdleRunOverride({
      tab: TAB_MANUAL,
      enabled: valid && !busy,
      label: 'Run',
      run: () => this.runMillOp(),
    });
  }

  private uploadGenerated(filename: string, gcode: string): Promise<string> {
    this.uploading = true;
    this.syncMillActionButtons();
    return new FS(FSType.SDCard).uploadTextFile(filename, gcode, '/').finally(() => {
      this.uploading = false;
      this.syncMillActionButtons();
    });
  }

  private runMillOp() {
    if (this.uploading || currentState.name != 'Idle' || !this.lastMillResult?.gcode || !this.lastMillSummary?.valid) {
      return;
    }
    const v = this.millValues;
    const gcode = this.lastMillResult.gcode;
    const title = this.millOp.title;
    const detail = `${this.featureSubtitle(v)}<br>${Math.round(v.rpm)} RPM \u00b7 F${fmtFeedMm(v.feed)} ${feedSuffix()} \u00b7 ${this.lastMillSummary.durationText}`;
    new ConfirmDialog(`Run <b>${title}</b>?<br>${detail}`, () => {
      this.uploadGenerated(CONV_TEMP_FILE, gcode).then(path => {
        selectTab(TAB_PROGRAM);
        loadGeneratedGCode(path, gcode);
        runLoadedProgram();
      }).catch(reason => {
        new AlertDialog('Failed to upload program', `Could not write /${CONV_TEMP_FILE} to SD card: ${reason}`);
      });
    });
  }

  private sendToProgram() {
    if (this.uploading || currentState.name != 'Idle' || !this.lastMillResult?.gcode || !this.lastMillSummary?.valid) {
      return;
    }
    const gcode = this.lastMillResult.gcode;
    const title = this.millOp.title;
    this.uploadGenerated(CONV_TEMP_FILE, gcode).then(path => {
      selectTab(TAB_PROGRAM);
      loadGeneratedGCode(path, gcode);
      messages.info(`Loaded ${title} into Program (${path})`);
    }).catch(reason => {
      new AlertDialog('Failed to upload program', `Could not write /${CONV_TEMP_FILE} to SD card: ${reason}`);
    });
  }

  private defaultFileName(): string {
    const v = this.millValues;
    const num = (mm: number) => String(Number(mmToCurrent(mm).toFixed(isInchMode() ? 2 : 0))).replace(/\./g, '_');
    switch (this.millOp.name) {
      case 'face': return `face_${num(v.width)}x${num(v.length)}.nc`;
      case 'circ-pocket': return `pocket_d${num(v.dia)}.nc`;
      case 'rect-pocket': return `pocket_${num(v.width)}x${num(v.length)}.nc`;
      case 'slot': return `slot_${num(v.length)}x${num(v.width)}.nc`;
      default: return `${this.millOp.filePrefix}.nc`;
    }
  }

  private saveToSD() {
    if (this.uploading || !this.lastMillResult?.gcode || !this.lastMillSummary?.valid) {
      return;
    }
    const gcode = this.lastMillResult.gcode;
    new InputDialog('Save to SD card', '', this.defaultFileName(), rawName => {
      let name = rawName.trim().replace(/[/\\:*?"<>|]/g, '_');
      if (!name) {
        return;
      }
      if (!/\.(nc|gcode|gc|ngc|tap|txt)$/i.test(name)) {
        name += '.nc';
      }
      this.uploadGenerated(name, gcode).then(path => {
        messages.info(`Saved ${path} to SD card`);
      }).catch(reason => {
        new AlertDialog('Failed to save file', `Could not save /${name} to SD card: ${reason}`);
      });
    });
  }

  // ---- Shared numpad button

  private numberButton(id: string, text: string, type: NumpadType, get: () => string, set: (v: number) => void, extraClass?: any): HTMLElement {
    return button(id, text, 'Change', () => new Numpad(type, get, s => {
      const x = Number(s);
      if (isFinite(x)) {
        set(x);
      }
    }), '', extraClass);
  }

  // ---- Live updates & 2D point canvas drawing

  private refreshLive() {
    if (this.mode == 'point') {
      const p = this.points[this.target];
      this.goBtn.disabled = !p || currentState.name != 'Idle';
      this.draw();
    } else if (this.mode == 'mill') {
      this.preview3d.updateToolPosition(wposToXYZ(currentState));
      this.syncMillActionButtons();
    }
  }

  private draw() {
    const canvas = this.canvas, holder = canvas.parentElement;
    if (!holder) {
      return;
    }
    const dpr = window.devicePixelRatio || 1;
    const w = holder.clientWidth, h = holder.clientHeight;
    if (w == 0 || h == 0) {
      return;
    }
    if (canvas.width != Math.round(w * dpr) || canvas.height != Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const text = cssVar('--text') || '#000', muted = cssVar('--muted') || '#888';
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    const small = 2.08 * rem, label = 2.2 * rem;
    ctx.fillStyle = cssVar('--viewer-bg') || '#fff';
    ctx.fillRect(0, 0, w, h);

    const pts = this.points;
    const guide = this.op.guide?.(this.values) ?? {};
    const xs: number[] = pts.map(p => p.x), ys: number[] = pts.map(p => p.y);
    if (guide.circle) {
      xs.push(guide.circle.cx - guide.circle.r, guide.circle.cx + guide.circle.r);
      ys.push(guide.circle.cy - guide.circle.r, guide.circle.cy + guide.circle.r);
    }
    if (xs.length == 0) {
      xs.push(-10, 10);
      ys.push(-10, 10);
    }
    let x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const size = Math.max(x1 - x0, y1 - y0, 1e-3);
    if (Math.hypot(Math.max(x0, Math.min(0, x1)), Math.max(y0, Math.min(0, y1))) < size * 0.5) {
      x0 = Math.min(x0, 0); x1 = Math.max(x1, 0); y0 = Math.min(y0, 0); y1 = Math.max(y1, 0);
    }
    const margin = 9 * rem;
    const scale = Math.min((w - 2 * margin) / Math.max(x1 - x0, 1e-3), (h - 2 * margin) / Math.max(y1 - y0, 1e-3));
    const ox = w / 2 - (x0 + x1) / 2 * scale, oy = h / 2 + (y0 + y1) / 2 * scale;
    this.view = {scale, ox, oy};
    const X = (x: number) => ox + x * scale, Y = (y: number) => oy - y * scale;

    let closest = Infinity;
    for (let i = 1; i < pts.length; i++) {
      closest = Math.min(closest, Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y) * scale);
    }
    const r = this.pointRadius = Math.max(0.7 * rem, Math.min(2.4 * rem, isFinite(closest) ? closest * 0.32 : 2.4 * rem));

    ctx.strokeStyle = muted;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(X(0) - 10, Y(0)); ctx.lineTo(X(0) + 10, Y(0));
    ctx.moveTo(X(0), Y(0) - 10); ctx.lineTo(X(0), Y(0) + 10);
    ctx.stroke();
    ctx.fillStyle = muted;
    ctx.font = `${small}px sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    if (!pts.some(p => Math.hypot(X(p.x) - X(0), Y(p.y) - Y(0)) < 6 * rem)) {
      ctx.fillText('X0 Y0', X(0) + 8, Y(0) + 6);
    }

    ctx.setLineDash([6, 6]);
    ctx.lineWidth = 2;
    ctx.strokeStyle = muted;
    if (guide.circle) {
      ctx.beginPath();
      ctx.arc(X(guide.circle.cx), Y(guide.circle.cy), guide.circle.r * scale, 0, 2 * Math.PI);
      ctx.stroke();
    }
    for (const [a, b] of guide.lines ?? []) {
      ctx.beginPath();
      ctx.moveTo(X(a.x), Y(a.y));
      ctx.lineTo(X(b.x), Y(b.y));
      ctx.stroke();
    }
    ctx.setLineDash([]);

    pts.forEach((p, i) => {
      const px = X(p.x), py = Y(p.y);
      const isTarget = i == this.target;
      ctx.beginPath();
      ctx.arc(px, py, isTarget ? r + 3 : r, 0, 2 * Math.PI);
      ctx.fillStyle = this.done.has(i) ? muted : (cssVar('--viewer-bg') || '#fff');
      ctx.fill();
      ctx.lineWidth = isTarget ? 6 : 2;
      ctx.strokeStyle = isTarget ? TARGET_COLOR : text;
      ctx.stroke();
      if (pts.length <= 100) {
        ctx.fillStyle = isTarget ? TARGET_COLOR : text;
        ctx.font = `bold ${Math.round(Math.max(1.4 * rem, Math.min(label, r)))}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        const ly = py - (isTarget ? r + 3 : r) - 0.4 * rem;
        ctx.lineWidth = 0.6 * rem;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = cssVar('--viewer-bg') || '#fff';
        ctx.strokeText(`${i + 1}`, px, ly);
        ctx.fillText(`${i + 1}`, px, ly);
      }
    });

    const [mx, my] = machineXYZ();
    let px = X(mx), py = Y(my);
    ctx.strokeStyle = MACHINE_COLOR;
    ctx.fillStyle = MACHINE_COLOR;
    ctx.lineWidth = 3;
    if (px >= 0 && px <= w && py >= 0 && py <= h) {
      ctx.beginPath();
      ctx.moveTo(px - 14, py); ctx.lineTo(px + 14, py);
      ctx.moveTo(px, py - 14); ctx.lineTo(px, py + 14);
      ctx.stroke();
    } else {
      const ax = w / 2, ay = h / 2, dx = px - ax, dy = py - ay;
      const t = Math.min((w / 2 - 16) / Math.abs(dx || 1e-9), (h / 2 - 16) / Math.abs(dy || 1e-9));
      px = ax + dx * t; py = ay + dy * t;
      const d = Math.hypot(dx, dy), ux = dx / d, uy = dy / d;
      ctx.beginPath();
      ctx.moveTo(px + ux * 12, py + uy * 12);
      ctx.lineTo(px - ux * 8 - uy * 9, py - uy * 8 + ux * 9);
      ctx.lineTo(px - ux * 8 + uy * 9, py - uy * 8 - ux * 9);
      ctx.closePath();
      ctx.fill();
    }
  }

  private tap(e: PointerEvent) {
    const rect = this.canvas.getBoundingClientRect();
    const tx = e.clientX - rect.left, ty = e.clientY - rect.top;
    const {scale, ox, oy} = this.view;
    let best = -1, bestD = Math.max(28, this.pointRadius + 10);
    this.points.forEach((p, i) => {
      const d = Math.hypot(ox + p.x * scale - tx, oy - p.y * scale - ty);
      if (d < bestD) {
        best = i;
        bestD = d;
      }
    });
    if (best >= 0) {
      this.select(best);
    }
  }
}

const TARGET_COLOR = '#2f74d0';
const MDI = 'mdi';
const MDI_LINES = 8;
const MDI_ICON = '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9 L10 12 L7 15 M12 15 H17"/>';
const MACHINE_COLOR = '#2e9a3a';

export function manualPanel(): HTMLElement {
  return new ManualPage().build();
}

const pageClass = cssClass("manualPage", css`
  display: grid;
  grid-template-rows: minmax(0, 1fr);
  gap: 10px;
  height: 100%;
  min-height: 0;
`)

const topClass = cssClass("manualTop", css`
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr) minmax(350px, 0.48fr);
  gap: 10px;
  min-height: 0;
`)

const opsClass = cssClass("manualOps", css`
  display: flex;
  flex-direction: column;
  gap: 7px;
  overflow-y: auto;
  min-height: 0;
`)

const opsDividerClass = cssClass("manualOpsDiv", css`
  height: 1px;
  background: var(--row-sep);
  margin: 2px 4px;
  flex-shrink: 0;
`)

const opBtnClass = cssClass("manualOpBtn", css`
  height: 48px;
  flex-shrink: 0;
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: flex-start;
  gap: 0.45em;
  padding: 0 0.55em;
  font-size: 2.15rem;
  white-space: nowrap;
`)

const previewClass = cssClass("manualPreview", css`
  position: relative;
  min-height: 0;
  overflow: hidden;
  border: 0.05rem solid var(--border);
`)

cssClass("manualPreview canvas", css`
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  touch-action: manipulation;
`)

const setupClass = cssClass("manualSetup", css`
  display: grid;
  grid-template-columns: 1fr 1.2fr;
  grid-auto-rows: max-content;
  gap: 8px;
  align-content: start;
  overflow-y: auto;
  min-height: 0;
  font-size: var(--text-small);
`)

cssClass("manualSetup .btn", css`
  font-size: var(--text-small);
  height: 46px;
`)

const paramLabelClass = cssClass("manualParamLabel", css`
  display: flex;
  align-items: center;
  text-align: left;
`)

const mdiPanelClass = cssClass("manualMdi", css`
  grid-column: 2 / -1;
  min-height: 0;
  font-size: var(--text-normal);
`)

const goClass = cssClass("manualGo", css`
  grid-column: 1 / -1;
  background-color: #2f74d0;
  color: white;
`)

cssClass("manualSetup .manualGo", css`
  height: 50px;
`)

// ---- Conversational Milling setup styles

const millSetupClass = cssClass("convSetup", css`
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  gap: 8px;
  min-height: 0;
  height: 100%;
`)

const subTabsClass = cssClass("convSubTabs", css`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
`)

const subTabBtnClass = cssClass("convSubTabBtn", css`
  height: 36px;
  font-size: 1.85rem;
  font-weight: 600;
`)

const millFieldsClass = cssClass("convFields", css`
  display: flex;
  flex-direction: column;
  gap: 5px;
  overflow-y: auto;
  min-height: 0;
`)

const pairRowClass = cssClass("convPairRow", css`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 7px;
`)

const xyRowClass = cssClass("convXyRow", css`
  display: grid;
  grid-template-columns: 1fr 1fr 0.72fr;
  gap: 7px;
`)

const fieldCellClass = cssClass("convFieldCell", css`
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
`)

const microLabelClass = cssClass("convMicroLabel", css`
  font-size: 1.35rem;
  color: var(--muted);
  text-align: left;
  line-height: 1.15;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const millValBtnClass = cssClass("convValBtn", css`
  height: 34px;
  font-size: 1.85rem;
  font-variant-numeric: tabular-nums;
  padding: 0 8px;
`)

const hereBtnClass = cssClass("convHereBtn", css`
  height: 34px;
  font-size: 1.65rem;
  padding: 0 6px;
`)

const toolSyncBtnClass = cssClass("convToolSyncBtn", css`
  height: 34px;
  font-size: 1.55rem;
  padding: 0 6px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const choiceRowClass = cssClass("convChoiceRow", css`
  display: grid;
  grid-template-columns: 74px minmax(0, 1fr);
  align-items: center;
  gap: 7px;
`)

const choiceLabelClass = cssClass("convChoiceLabel", css`
  font-size: 1.55rem;
  color: var(--muted);
  text-align: left;
  white-space: nowrap;
`)

const choiceGroupClass = cssClass("convChoiceGroup", css`
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 5px;
`)

const choiceBtnClass = cssClass("convChoiceBtn", css`
  height: 32px;
  font-size: 1.65rem;
  padding: 0 6px;
  white-space: nowrap;
`)

const summaryChipClass = cssClass("convSummaryChip", css`
  margin-top: 4px;
  height: auto;
  min-height: 38px;
  padding: 6px 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 1.45rem;
  text-align: left;
  background: var(--card-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: 4px;
`)

cssClass("convChipArrow", css`
  font-size: 2.1rem;
  color: var(--muted);
  line-height: 1;
  flex-shrink: 0;
`)

const millActionsClass = cssClass("convActions", css`
  display: grid;
  grid-template-columns: 1.35fr 1fr 0.9fr;
  gap: 7px;
  padding-top: 4px;
  border-top: 1px solid var(--row-sep);
`)

const runBtnClass = cssClass("convRunBtn", css`
  height: 46px;
  font-size: 1.95rem;
  font-weight: 600;
  background-color: #2f74d0;
  color: white;
`)

cssClass("convRunBtn:disabled", css`
  background-color: var(--btn-bg);
  color: var(--muted);
  opacity: 0.5;
`)

const actionBtnClass = cssClass("convActionBtn", css`
  height: 46px;
  font-size: 1.8rem;
  padding: 0 8px;
`)
