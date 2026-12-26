import {panel} from './ui';
import {button} from './button';
import {setToggled} from './commonStyles';
import {modalChannel, statusReportChannel, themeChannel, toolTableChannel} from '../events/eventbus';
import {mdiRows} from './mdi';
import type {PrimaryAction, TabPage} from './tabs';
import {MANUAL_OPS, ManualOp, Values} from './conversational/op';
import {MILL_OPS, MillOp, MillParamSection} from './conversational/millOps';
import {PointPanel} from './conversational/pointPanel';
import {ALL_CENTER_MODES, CenterPanel} from './conversational/centerPanel';
import {CenterMode, DEFAULT_TIP_DIA_MM} from './conversational/centerMath';
import {MillPanel} from './conversational/millPanel';
import {mdiPanelClass, opBtnClass, opsClass, opsDividerClass, pageClass, previewClass, topClass} from './conversational/styles';

/**
 * The Manual page:
 *  - MDI: type and send G-code commands directly.
 *  - Positioning ops (Circle, Grid): 2D point patterns stepped through with "Next" (pointPanel.ts).
 *  - Milling ops (Face, Circ Pocket, Rect Pocket, Slot): conversational G-code generators with
 *    live 3D toolpath + stock simulation preview right here, plus Run (handoff to Program tab),
 *    Send to Program, and Save to SD card (millPanel.ts).
 */

const STORAGE_KEY = 'touchnc.manual';

interface Stored {
  op: string
  values: Record<string, Values>
  millValues: Record<string, Values>
  millSubTab: MillParamSection
  clearance: number
  centerTipDia?: number
  centerTipDiaManual?: boolean
  centerTipDiaProbe?: number
  centerMode?: CenterMode
  centerZOffset?: number
}

function loadStored(): Stored {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    const cm = s.centerMode;
    const centerMode: CenterMode = ALL_CENTER_MODES.includes(cm) ? cm : 'id';
    return {
      op: s.op ?? MDI,
      values: s.values ?? {},
      millValues: s.millValues ?? {},
      millSubTab: s.millSubTab == 'cutting' ? 'cutting' : 'geometry',
      clearance: typeof s.clearance == 'number' ? s.clearance : 5,
      centerTipDia: typeof s.centerTipDia == 'number' && s.centerTipDia >= 0 ? s.centerTipDia : undefined,
      centerTipDiaManual: typeof s.centerTipDiaManual == 'boolean' ? s.centerTipDiaManual : undefined,
      centerTipDiaProbe: typeof s.centerTipDiaProbe == 'number' && s.centerTipDiaProbe > 0 ? s.centerTipDiaProbe : undefined,
      centerMode,
      centerZOffset: typeof s.centerZOffset == 'number' && s.centerZOffset >= 0 ? s.centerZOffset : 0,
    };
  } catch (e) {
    return {op: MDI, values: {}, millValues: {}, millSubTab: 'geometry', clearance: 5, centerTipDia: DEFAULT_TIP_DIA_MM, centerMode: 'id', centerZOffset: 0};
  }
}

type Mode = 'mdi' | 'center' | 'point' | 'mill'

class ManualPage {
  private stored = loadStored()
  private mode: Mode = 'mdi'
  private readonly point = new PointPanel(this.stored, () => this.save())
  private readonly center = new CenterPanel(this.stored, () => this.save())
  private readonly mill = new MillPanel(this.stored, () => this.save())
  private readonly opButtons = new Map<string, HTMLButtonElement>()
  private readonly mdiPanel = mdiRows(MDI_LINES)
  private preview?: HTMLElement

  build(): HTMLElement {
    const opButton = (name: string, label: string, title: string, icon: string, click: () => void) => {
      const b = button(`manual-op-${name}`, '', title, click, '', opBtnClass);
      b.innerHTML = `<svg viewBox="0 0 24 24" width="1.25em" height="1.25em" fill="none" stroke="currentColor" stroke-width="1.6">${icon}</svg><span>${label}</span>`;
      this.opButtons.set(name, b);
      return b;
    };

    const ops = panel('manual-ops', opsClass, [
      opButton(MEASURE, 'Measure', 'Measure edges and find 2-wall or circle centers', MEASURE_ICON, () => this.selectMeasure()),
      opButton(MDI, 'MDI', 'Type and send G-code commands', MDI_ICON, () => this.selectMdi()),
      ...MANUAL_OPS.map(op => opButton(op.name, op.label, op.title, op.icon, () => this.selectPointOp(op))),
      panel('', opsDividerClass),
      ...MILL_OPS.map(op => opButton(op.name, op.label, op.title, op.icon, () => this.selectMillOp(op))),
    ]);

    const preview = this.preview = panel('manual-preview', previewClass, [
      this.point.canvas,
      this.center.canvas,
      this.mill.previewElement,
    ]);
    this.mdiPanel.classList.add(mdiPanelClass.name);
    new ResizeObserver(() => {
      if (this.mode == 'point') {
        this.point.draw();
      } else if (this.mode == 'center') {
        this.center.draw();
      }
    }).observe(preview);

    statusReportChannel.register(e => {
      if (e.positionChanged() || e.nameChanged() || e.pinsChanged()) {
        this.refreshLive();
      }
    }, 'manual-page');
    modalChannel.register(e => {
      if (e.unitsChanged() || e.toolChanged()) {
        this.onUnitsOrToolsChanged();
      }
    }, 'manual-page');
    toolTableChannel.register(() => {
      this.center.syncProbeTipDiameter();
      this.onUnitsOrToolsChanged();
    }, 'manual-page');
    themeChannel.register(() => {
      if (this.mode == 'point') {
        this.point.draw();
      } else if (this.mode == 'center') {
        this.center.draw();
      }
    }, 'manual-page');

    const savedPoint = MANUAL_OPS.find(o => o.name == this.stored.op);
    const savedMill = MILL_OPS.find(o => o.name == this.stored.op);
    if (this.stored.op == MEASURE || this.stored.op == 'center') {
      this.selectMeasure();
    } else if (savedPoint) {
      this.selectPointOp(savedPoint);
    } else if (savedMill) {
      this.selectMillOp(savedMill);
    } else {
      this.selectMdi();
    }

    return panel('manual', pageClass, [panel('', topClass, [ops, preview, this.point.setup, this.center.setup, this.mill.setup, this.mdiPanel])]);
  }

  /** The run button's action while Idle: only the milling ops have one (run the generated program). */
  primaryAction(): PrimaryAction | undefined {
    return this.mill.primaryAction();
  }

  private save() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this.stored));
  }

  private onUnitsOrToolsChanged() {
    if (this.mode == 'point') {
      this.point.changed();
    } else if (this.mode == 'center') {
      this.center.refresh();
    } else if (this.mode == 'mill') {
      this.mill.refresh();
    }
  }

  private refreshLive() {
    if (this.mode == 'point') {
      this.point.refreshLive();
    } else if (this.mode == 'center') {
      this.center.refreshLive();
    } else if (this.mode == 'mill') {
      this.mill.refreshLive();
    }
  }

  // ---- mode switching

  private setMode(mode: Mode, activeName: string) {
    this.mode = mode;
    this.stored.op = activeName;
    this.save();
    this.opButtons.forEach((b, name) => setToggled(b, name == activeName));

    this.mdiPanel.style.display = mode == 'mdi' ? 'grid' : 'none';
    if (this.preview) {
      this.preview.style.display = mode == 'mdi' ? 'none' : '';
    }
    this.point.setVisible(mode == 'point');
    this.center.setVisible(mode == 'center');
    this.mill.setVisible(mode == 'mill');
  }

  private selectMdi() {
    this.setMode('mdi', MDI);
  }

  private selectMeasure() {
    this.setMode('center', MEASURE);
  }

  private selectPointOp(op: ManualOp) {
    this.setMode('point', op.name);
    this.point.selectOp(op);
  }

  private selectMillOp(op: MillOp) {
    this.setMode('mill', op.name);
    this.mill.selectOp(op);
  }

}

const MEASURE = 'measure';
const MEASURE_ICON = '<circle cx="12" cy="12" r="7"/><path d="M12 2 V6 M12 18 V22 M2 12 H6 M18 12 H22"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/>';
const MDI = 'mdi';
const MDI_LINES = 8;
const MDI_ICON = '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9 L10 12 L7 15 M12 15 H17"/>';

/** The Manual page, and the run button action it offers: running the program of its milling op. */
export function manualPage(): TabPage {
  const page = new ManualPage();
  return {content: page.build(), primaryAction: () => page.primaryAction()};
}
