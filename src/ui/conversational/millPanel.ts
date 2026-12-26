import {element, panel} from '../ui';
import {button, labelledButton} from '../button';
import {Icon} from '../icons';
import {NumpadType} from '../numpad';
import {btnPrimaryClass, setToggled} from '../commonStyles';
import {currentState, motionBlockReason, refuseIfMotionBlocked, wposToXYZ} from '../../machine/machine';
import {currentModal, currentToMm, isInchMode, mmToCurrent} from '../../machine/modal';
import {isProbeTool, tools} from '../../machine/tools';
import {TAB_PROGRAM} from '../../config/preferences';
import {FS, FSType} from '../../fs/fs';
import {ConfirmDialog} from '../../dialog/confirmdlg';
import {AlertDialog} from '../../dialog/alertdlg';
import {InputDialog} from '../../dialog/inputdlg';
import {messages} from '../../messages/messages';
import {diameterFromDescription} from '../../toolpath/gcodeModel';
import {PrimaryAction, selectTab} from '../tabs';
import {primaryActionChannel} from '../../events/eventbus';
import {loadGeneratedGCode, runLoadedProgram} from '../program';
import {Values} from './op';
import {MILL_OPS, MillOp, MillParam, MillParamSection, MillProgramResult, withMillDefaults} from './millOps';
import {ConversationalPreview3D, PreviewSummary} from './preview3d';
import {decimals, numberButton} from './common';
import {
  actionBtnClass, choiceBtnClass, choiceGroupClass, choiceLabelClass, choiceRowClass, fieldCellClass, hereBtnClass,
  microLabelClass, millActionsClass, millFieldsClass, millSetupClass, millValBtnClass, pairRowClass, runBtnClass,
  subTabBtnClass, subTabsClass, summaryChipClass, toolSyncBtnClass, xyRowClass,
} from './styles';

/**
 * The milling ops of the Manual page (Face, Circ Pocket, Rect Pocket, Slot, see millOps.ts): the
 * Geometry / Cutting parameter form, the live 3D toolpath + stock simulation preview, and the actions:
 * Run (handoff to the Program tab), Send to Program, and Save to SD card.
 */

/** The part of the Manual page's stored state used by the milling ops. */
export interface MillStore {
  millValues: Record<string, Values>
  millSubTab: MillParamSection
}

const CONV_TEMP_FILE = '_conv.nc';

const fmtMm = (mm: number) => mmToCurrent(mm).toFixed(decimals());
const fmtFeedMm = (mmPerMin: number) => isInchMode() ? mmToCurrent(mmPerMin).toFixed(1) : String(Math.round(mmPerMin));
const unitSuffix = () => isInchMode() ? 'in' : 'mm';
const feedSuffix = () => isInchMode() ? 'ipm' : 'mm/m';

/** Extracts a cutter diameter in mm from the active tool table entry's name, if present (excluding touch probes). */
function activeToolInfo(): { number: number, name: string, diameterMm?: number } {
  const n = currentModal.tool;
  if (isProbeTool(n)) return {number: n, name: '', diameterMm: undefined};
  const entry = tools[n];
  const name = entry?.name ?? '';
  const diameterMm = name ? diameterFromDescription(name) : undefined;
  return {number: n, name, diameterMm};
}

const RUN_TITLE = 'Upload to SD, open in Program tab, and run';

export class MillPanel {
  /** The parameter form and the action buttons, for the page's setup column. */
  readonly setup = panel('conv-setup', millSetupClass)
  private readonly preview3d = new ConversationalPreview3D()
  private readonly subTabs = panel('', subTabsClass)
  private readonly fields = panel('conv-fields', millFieldsClass)
  private readonly actions = panel('conv-actions', millActionsClass)
  private readonly runBtn = labelledButton('conv-run', Icon.play, 'Run', RUN_TITLE, () => this.run())
  private readonly sendBtn = button('conv-program', 'Program', 'Upload to SD and inspect on the Program tab', () => this.sendToProgram(), '', actionBtnClass)
  private readonly saveBtn = button('conv-save', 'Save\u2026', 'Save G-code file to SD card', () => this.saveToSD(), '', actionBtnClass)
  private op: MillOp = MILL_OPS[0]
  private lastResult?: MillProgramResult
  private lastSummary?: PreviewSummary
  private uploading = false
  /** The milling ops are the page's current mode. */
  private active = false

  /** @param save stores `stored` (it is part of the page's stored state) */
  constructor(private readonly stored: MillStore, private readonly save: () => void) {
    this.runBtn.classList.add(btnPrimaryClass.name, runBtnClass.name);
    this.actions.replaceChildren(this.runBtn, this.sendBtn, this.saveBtn);
    this.setup.replaceChildren(this.subTabs, this.fields, this.actions);
  }

  /** The 3D preview, for the page's preview area. */
  get previewElement(): HTMLElement {
    return this.preview3d.root;
  }

  setVisible(visible: boolean) {
    this.active = visible;
    this.preview3d.setVisible(visible);
    this.setup.style.display = visible ? '' : 'none';
    primaryActionChannel.sendEvent();  // the run button runs this op's program only while it is shown
  }

  /** Shows `op` and its preview. */
  selectOp(op: MillOp) {
    this.op = op;
    // On first visit before customizing Tool Ø, adopt active tool's parsed diameter if available.
    if (!this.stored.millValues[op.name]) {
      const info = activeToolInfo();
      if (info.diameterMm) {
        this.stored.millValues[op.name] = {toolDia: info.diameterMm};
        this.save();
      }
    }
    this.buildSetup();
    this.refreshPreview(true);
  }

  /** The units or the tools changed: show the values in the new units and regenerate. */
  refresh() {
    this.buildSetup();
    this.refreshPreview(false);
  }

  /** Machine state or position changed. */
  refreshLive() {
    this.preview3d.updateToolPosition(wposToXYZ(currentState));
    this.syncActionButtons();
  }

  private get values(): Values {
    return withMillDefaults(this.op, this.stored.millValues[this.op.name]);
  }

  private setValue(key: string, v: number) {
    this.stored.millValues[this.op.name] = {...this.values, [key]: v};
    this.save();
    this.buildSetup();
    this.refreshPreview(false);
  }

  private setValues(patch: Values) {
    this.stored.millValues[this.op.name] = {...this.values, ...patch};
    this.save();
    this.buildSetup();
    this.refreshPreview(false);
  }

  private setSubTab(tab: MillParamSection) {
    this.stored.millSubTab = tab;
    this.save();
    this.buildSetup();
  }

  private paramByKey(key: string): MillParam | undefined {
    return this.op.params.find(p => p.key == key);
  }

  private buildSetup() {
    const sub = this.stored.millSubTab;
    const geomTab = button('conv-tab-geom', 'Geometry', 'Feature dimensions and position', () => this.setSubTab('geometry'), '', subTabBtnClass);
    const cutTab = button('conv-tab-cut', 'Cutting', 'Tool, spindle, feeds, and stepover', () => this.setSubTab('cutting'), '', subTabBtnClass);
    setToggled(geomTab, sub == 'geometry');
    setToggled(cutTab, sub == 'cutting');
    this.subTabs.replaceChildren(geomTab, cutTab);

    const v = this.values;
    const nodes: HTMLElement[] = [];

    if (sub == 'geometry') {
      const originP = this.paramByKey('origin');
      if (originP) {
        nodes.push(this.choiceRow(originP, v[originP.key]));
      }

      // Position row: X, Y, plus a one-tap "Here" button grabbing current work XY
      const xKey = this.paramByKey('cx') ? 'cx' : 'x';
      const yKey = this.paramByKey('cy') ? 'cy' : 'y';
      const xP = this.paramByKey(xKey)!;
      const yP = this.paramByKey(yKey)!;
      const hereBtn = button('conv-here', 'Here', 'Use current work X and Y position', () => {
        const wpos = currentState.wpos ?? [0, 0, 0];
        this.setValues({
          [xKey]: Number(wpos[0].toFixed(3)),
          [yKey]: Number(wpos[1].toFixed(3)),
        });
      }, '', hereBtnClass);
      nodes.push(panel('', xyRowClass, [
        this.fieldCell(xP, v[xP.key]),
        this.fieldCell(yP, v[yP.key]),
        panel('', fieldCellClass, [panel('', microLabelClass, 'Work XY'), hereBtn]),
      ]));

      // Remaining geometry fields
      const skip = new Set(['origin', xKey, yKey]);
      const rest = this.op.params.filter(p => p.section == 'geometry' && !skip.has(p.key));
      this.appendFieldRows(nodes, rest, v);

      // Clickable summary of active cutting parameters so feeds/RPM are always visible
      const cutSummary = this.cuttingSummaryText(v);
      const summaryBtn = button('conv-cut-summary', '', 'Edit tool, spindle, and feeds', () => this.setSubTab('cutting'), '', summaryChipClass);
      summaryBtn.innerHTML = `<span>${cutSummary}</span><span class="convChipArrow">\u203a</span>`;
      nodes.push(summaryBtn);
    } else {
      // Cutting tab: Tool Ø row with optional auto-fill from active tool name
      const toolP = this.paramByKey('toolDia')!;
      const tInfo = activeToolInfo();
      if (tInfo.diameterMm != undefined) {
        const fromToolBtn = button('conv-from-tool', `Use T${tInfo.number} (\u00d8${fmtMm(tInfo.diameterMm)})`,
            `Set Tool \u00d8 from ${tInfo.name}`, () => this.setValue('toolDia', tInfo.diameterMm!), '', toolSyncBtnClass);
        nodes.push(panel('', pairRowClass, [
          this.fieldCell(toolP, v[toolP.key]),
          panel('', fieldCellClass, [panel('', microLabelClass, tInfo.name || `Tool ${tInfo.number}`), fromToolBtn]),
        ]));
      } else {
        nodes.push(this.fieldCell(toolP, v[toolP.key]));
      }

      const rest = this.op.params.filter(p => p.section == 'cutting' && p.key != 'toolDia');
      this.appendFieldRows(nodes, rest, v);
    }

    this.fields.replaceChildren(...nodes);
  }

  private appendFieldRows(nodes: HTMLElement[], params: MillParam[], v: Values) {
    let i = 0;
    while (i < params.length) {
      const p = params[i];
      if (p.kind == 'choice') {
        nodes.push(this.choiceRow(p, v[p.key]));
        i++;
      } else if (p.compact && i + 1 < params.length && params[i + 1].compact && params[i + 1].kind != 'choice') {
        nodes.push(panel('', pairRowClass, [
          this.fieldCell(p, v[p.key]),
          this.fieldCell(params[i + 1], v[params[i + 1].key]),
        ]));
        i += 2;
      } else {
        nodes.push(this.fieldCell(p, v[p.key]));
        i++;
      }
    }
  }

  private fieldCell(p: MillParam, valueMm: number): HTMLElement {
    const labelSuffix = p.kind == 'length' ? ` (${unitSuffix()})` : p.kind == 'feed' ? ` (${feedSuffix()})` : '';
    const micro = panel('', microLabelClass, p.label + labelSuffix);
    const displayVal = this.formatParam(p, valueMm);
    const numType = p.kind == 'rpm' || p.kind == 'percent' ? NumpadType.INTEGER : NumpadType.FLOAT;
    const getInput = () => {
      if (p.kind == 'length') return '' + Number(mmToCurrent(valueMm).toFixed(decimals()));
      if (p.kind == 'feed') return '' + Number(mmToCurrent(valueMm).toFixed(isInchMode() ? 1 : 0));
      return '' + Number(valueMm.toFixed(2));
    };
    const btn = numberButton(`conv-param-${p.key}`, displayVal, numType, getInput, raw => {
      let val = p.kind == 'length' || p.kind == 'feed' ? currentToMm(raw) : raw;
      if (p.kind == 'rpm' || p.kind == 'percent') {
        val = Math.round(val);
      }
      const lo = p.min ?? -1e6, hi = p.max ?? 1e6;
      this.setValue(p.key, Math.min(hi, Math.max(lo, val)));
    }, millValBtnClass);
    return panel('', fieldCellClass, [micro, btn]);
  }

  private choiceRow(p: MillParam, value: number): HTMLElement {
    const idx = Math.round(value);
    const btns = (p.choices ?? []).map((text, i) => {
      const b = button(`conv-choice-${p.key}-${i}`, text, `${p.label}: ${text}`, () => this.setValue(p.key, i), '', choiceBtnClass);
      setToggled(b, idx == i);
      return b;
    });
    return panel('', choiceRowClass, [
      panel('', choiceLabelClass, p.label),
      panel('', choiceGroupClass, btns),
    ]);
  }

  private formatParam(p: MillParam, valueMm: number): string {
    switch (p.kind) {
      case 'length': return fmtMm(valueMm);
      case 'feed': return fmtFeedMm(valueMm);
      case 'rpm': return String(Math.round(valueMm));
      case 'percent': return `${Math.round(valueMm)}%`;
      case 'angle': return `${+valueMm.toFixed(1)}\u00b0`;
      case 'choice': return p.choices?.[Math.round(valueMm)] ?? '';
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

  private refreshPreview(forceFit: boolean) {
    const v = this.values;
    const toolNum = currentModal.tool > 0 ? currentModal.tool : 1;
    const res = this.op.generate(v, {inches: isInchMode(), toolNumber: toolNum});
    this.lastResult = res;
    this.lastSummary = this.preview3d.renderProgram(
        this.op.title,
        this.op.subtitle(v, isInchMode()),
        res,
        wposToXYZ(currentState),
        forceFit,
    );
    this.syncActionButtons();
  }

  private syncActionButtons() {
    if (!this.active) {
      return;
    }
    const valid = !!this.lastSummary?.valid && !!this.lastResult?.gcode;
    const idle = currentState.name == 'Idle';
    const busy = this.uploading;
    // E-Stop/Fault active (even while Idle): Run is disabled and its tooltip says why ([R360])
    const blocked = motionBlockReason();
    this.runBtn.disabled = !valid || !idle || busy || Boolean(blocked);
    this.runBtn.title = blocked ?? RUN_TITLE;
    this.sendBtn.disabled = !valid || !idle || busy;
    this.saveBtn.disabled = !valid || busy;
    primaryActionChannel.sendEvent();
  }

  /**
   * The run button's action while Idle and these ops are shown on the Manual page: run the
   * generated program (as the Run button here does), or nothing to run while it is invalid or uploading.
   */
  primaryAction(): PrimaryAction | undefined {
    if (!this.active) {
      return undefined;
    }
    const valid = !!this.lastSummary?.valid && !!this.lastResult?.gcode;
    return {enabled: valid && !this.uploading, label: 'Run', run: () => this.run()};
  }

  private uploadGenerated(filename: string, gcode: string): Promise<string> {
    this.uploading = true;
    this.syncActionButtons();
    return new FS(FSType.SDCard).uploadTextFile(filename, gcode, '/').finally(() => {
      this.uploading = false;
      this.syncActionButtons();
    });
  }

  private run() {
    // No conversational op run while E-Stop/Fault is active or in alarm ([R360])
    if (refuseIfMotionBlocked()) {
      return;
    }
    if (this.uploading || currentState.name != 'Idle' || !this.lastResult?.gcode || !this.lastSummary?.valid) {
      return;
    }
    const v = this.values;
    const gcode = this.lastResult.gcode;
    const title = this.op.title;
    const detail = `${this.op.subtitle(v, isInchMode())}\n${Math.round(v.rpm)} RPM \u00b7 F${fmtFeedMm(v.feed)} ${feedSuffix()} \u00b7 ${this.lastSummary.durationText}`;
    new ConfirmDialog(['Run ', element('b', '', undefined, title), `?\n${detail}`], () => {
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
    if (this.uploading || currentState.name != 'Idle' || !this.lastResult?.gcode || !this.lastSummary?.valid) {
      return;
    }
    const gcode = this.lastResult.gcode;
    const title = this.op.title;
    this.uploadGenerated(CONV_TEMP_FILE, gcode).then(path => {
      selectTab(TAB_PROGRAM);
      loadGeneratedGCode(path, gcode);
      messages.info(`Loaded ${title} into Program (${path})`);
    }).catch(reason => {
      new AlertDialog('Failed to upload program', `Could not write /${CONV_TEMP_FILE} to SD card: ${reason}`);
    });
  }

  private saveToSD() {
    if (this.uploading || !this.lastResult?.gcode || !this.lastSummary?.valid) {
      return;
    }
    const gcode = this.lastResult.gcode;
    new InputDialog('Save to SD card', '', this.op.fileName(this.values, isInchMode()), rawName => {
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
}
