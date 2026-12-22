import {panel} from '../ui';
import {Icon} from '../icons';
import {css, cssClass} from '../commonStyles';
import {Coordinate} from '../../events/eventbus';
import {buildModel, GCodeModel, Tool} from '../../toolpath/gcodeModel';
import {simulateStock} from '../../toolpath/stockSim';
import {Viewer3D} from '../../toolpath/viewer3d';
import {PreviewController} from '../../toolpath/previewController';
import {DEFAULT_RAPID, estimateJobTime, formatDuration, RapidRates} from '../../toolpath/jobTime';
import {machineSettings} from '../../config/machinesettings';
import {validateProgram} from '../../toolpath/validate';
import {MillProgramResult} from './millOps';

export interface PreviewSummary {
  valid: boolean
  durationText: string
  passes: number
  errors: string[]
  warnings: string[]
}

function rapidRates(): RapidRates {
  const rate = (axis: string) => machineSettings.get<number>(`/axes/${axis}/max_rate_mm_per_min`)?.getValue() || DEFAULT_RAPID;
  return {x: rate('x'), y: rate('y'), z: rate('z')};
}

/**
 * Self-contained live 3D toolpath + stock simulation preview used inside the Manual tab
 * when designing conversational milling operations (Facing, Pockets, Slot).
 */
export class ConversationalPreview3D {
  readonly root: HTMLElement
  private readonly holder: HTMLElement
  private readonly titleEl: HTMLElement
  private readonly metaEl: HTMLElement
  private readonly alertEl: HTMLElement
  /** The viewer, the toolbar buttons and the simulation scheduling (shared with the Program page's preview). */
  private readonly preview = new PreviewController(e => {
    this.viewerError = `3D preview unavailable: ${e}`;
    this.showAlert(this.viewerError, true);
  })
  /** Why the 3D viewer could not be created (e.g. no WebGL), shown when there is nothing more important. */
  private viewerError?: string
  private lastTool?: Tool
  private lastFitKey = ''
  private lastResult?: { title: string, subtitle: string, result: MillProgramResult, pos: Coordinate }

  constructor() {
    this.holder = panel('', holderClass);
    this.titleEl = panel('', titleClass, '');
    this.metaEl = panel('', metaClass, '');
    this.alertEl = panel('', alertClass, '');
    this.alertEl.style.display = 'none';

    const info = panel('', infoOverlayClass, [this.titleEl, this.metaEl, this.alertEl]);
    const toolbar = panel('', toolbarClass, this.preview.toolbarButtons({
      views: [['top', 'Top view', Icon.viewTop], ['iso', 'Isometric view', Icon.viewIso]],
      fitTitle: 'Zoom to fit',
      layerTitles: {paths: 'Show toolpaths', rapids: 'Show rapid moves', stock: 'Show simulated stock'},
      buttonClass: toolBtnClass,
    }));
    this.root = panel('conv-preview-3d', rootClass, [this.holder, info, toolbar]);
    this.root.style.display = 'none';
  }

  private get viewer(): Viewer3D | undefined {
    return this.preview.viewer;
  }

  private ensureViewer(): Viewer3D | undefined {
    if (!this.viewer && this.holder.isConnected) {
      const viewer = this.preview.ensureViewer(this.holder);
      if (viewer) {
        this.viewerError = undefined;
      }
      return viewer;
    }
    return this.viewer;
  }

  setVisible(visible: boolean) {
    const wasHidden = this.root.style.display == 'none';
    this.root.style.display = visible ? '' : 'none';
    if (visible && wasHidden && this.lastResult) {
      requestAnimationFrame(() => {
        if (this.root.style.display == 'none' || !this.lastResult) {
          return;
        }
        const {title, subtitle, result, pos} = this.lastResult;
        this.renderProgram(title, subtitle, result, pos, true);
      });
    }
  }

  updateToolPosition(pos: Coordinate) {
    if (this.viewer && this.lastTool) {
      this.viewer.setToolPosition(pos.x, pos.y, pos.z, this.lastTool);
    }
  }

  /** Renders the generated program and debounces the 3D stock mesh boolean simulation. */
  renderProgram(title: string, subtitle: string, result: MillProgramResult, pos: Coordinate, forceFit = false): PreviewSummary {
    this.lastResult = {title, subtitle, result, pos};
    this.titleEl.textContent = title;
    this.preview.cancelSimulation();

    const viewer = this.ensureViewer();

    if (result.errors.length > 0 || !result.gcode) {
      this.metaEl.textContent = subtitle;
      this.showAlert(result.errors[0] || 'Invalid parameters', true);
      if (viewer) {
        viewer.setModel(undefined);
        viewer.setStock(result.stock, undefined);
        viewer.fit();
      }
      return {valid: false, durationText: '', passes: 0, errors: result.errors, warnings: []};
    }

    let model: GCodeModel;
    try {
      model = buildModel(result.gcode, pos);
    } catch (e) {
      const msg = `Cannot build toolpath: ${e}`;
      this.metaEl.textContent = subtitle;
      this.showAlert(msg, true);
      return {valid: false, durationText: '', passes: 0, errors: [msg], warnings: []};
    }

    const job = estimateJobTime(model, rapidRates());
    const durationText = `~${formatDuration(job.total)}`;
    const passText = `${result.passes} ${result.passes == 1 ? 'pass' : 'passes'}`;
    this.metaEl.textContent = `${subtitle} \u00b7 ${passText} \u00b7 ${durationText}`;

    const issues = validateProgram(result.gcode, model, result.stock);
    const errors = issues.filter(i => i.severity == 'error').map(i => i.message);
    const warnings = issues.filter(i => i.severity == 'warning').map(i => i.message);
    if (errors.length > 0) {
      this.showAlert(errors[0], true);
    } else if (warnings.length > 0) {
      this.showAlert(warnings[0], false);
    } else if (!viewer && this.viewerError) {
      this.showAlert(this.viewerError, true);  // nothing else to say: keep explaining the empty preview
    } else {
      this.hideAlert();
    }

    if (model.tools.length > 0) {
      this.lastTool = model.tools[0];
    }

    if (viewer) {
      viewer.setModel(model);
      viewer.setStock(result.stock, undefined);
      // setModel() fits paths-only before stock is attached, so always re-fit after setting stock
      // (viewer.fit() keeps the user's current orbit direction).
      const fitKey = `${title}|${Math.round(result.stock.x0)}:${Math.round(result.stock.x1)}:${Math.round(result.stock.y0)}:${Math.round(result.stock.y1)}:${Math.round(result.stock.bottom)}`;
      this.lastFitKey = fitKey;
      if (forceFit) {
        viewer.setView('iso');
      } else {
        viewer.fit();
      }
      if (this.lastTool) {
        viewer.setToolPosition(pos.x, pos.y, pos.z, this.lastTool);
      }
      this.preview.syncToggles();
      this.preview.simulateLater(90, () => simulateStock(model, result.stock),
          (viewer, mesh) => viewer.setStock(result.stock, mesh),
          e => console.warn('Conversational stock simulation:', e));
    }

    return {valid: errors.length == 0, durationText, passes: result.passes, errors, warnings};
  }

  private showAlert(text: string, isError: boolean) {
    this.alertEl.textContent = text;
    this.alertEl.style.display = '';
    this.alertEl.classList.toggle(alertErrorClass.name, isError);
    this.alertEl.classList.toggle(alertWarnClass.name, !isError);
  }

  private hideAlert() {
    this.alertEl.style.display = 'none';
    this.alertEl.textContent = '';
  }
}

const rootClass = cssClass("convPreview3d", css`
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
`)

const holderClass = cssClass("convPreviewHolder", css`
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
`)

const infoOverlayClass = cssClass("convPreviewInfo", css`
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--viewer-bg) 80%, transparent);
  pointer-events: none;
  user-select: none;
  max-width: calc(100% - 260px);
`)

const titleClass = cssClass("convPreviewTitle", css`
  font-size: 1.9rem;
  font-weight: 600;
  color: var(--text);
  line-height: 1.2;
`)

const metaClass = cssClass("convPreviewMeta", css`
  font-size: 1.55rem;
  color: var(--muted);
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
`)

const alertClass = cssClass("convPreviewAlert", css`
  margin-top: 3px;
  padding: 3px 8px;
  border-radius: var(--radius-sm);
  font-size: 1.45rem;
  font-weight: 600;
  line-height: 1.25;
`)

const alertErrorClass = cssClass("convPreviewAlertErr", css`
  background: var(--danger-soft);
  border: 1px solid var(--danger);
  color: var(--msg-error);
`)

const alertWarnClass = cssClass("convPreviewAlertWarn", css`
  background: var(--warning-soft);
  border: 1px solid var(--warning);
  color: var(--msg-warning);
`)

const toolbarClass = cssClass("convPreviewToolbar", css`
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 2;
  display: flex;
  gap: 5px;
`)

const toolBtnClass = cssClass("convPreviewBtn", css`
  width: 38px;
  height: 38px;
  min-width: 38px;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
`)
