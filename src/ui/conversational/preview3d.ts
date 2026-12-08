import {panel} from '../ui';
import {btnIcon, button} from '../button';
import {Icon} from '../icons';
import {css, cssClass, setToggled} from '../commonStyles';
import {Coordinate} from '../../events/eventbus';
import {buildModel, GCodeModel, Tool} from '../../toolpath/gcodeModel';
import {StockBox} from '../../toolpath/stockBox';
import {simulateStock} from '../../toolpath/stockSim';
import {Viewer3D, ViewName} from '../../toolpath/viewer3d';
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
  private readonly toggles = new Map<string, HTMLButtonElement>()
  private viewer?: Viewer3D
  /** Why the 3D viewer could not be created (e.g. no WebGL), shown when there is nothing more important. */
  private viewerError?: string
  private simToken = 0
  private simTimer?: ReturnType<typeof setTimeout>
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
    const toolbar = this.createToolbar();
    this.root = panel('conv-preview-3d', rootClass, [this.holder, info, toolbar]);
    this.root.style.display = 'none';
  }

  private createToolbar(): HTMLElement {
    const bar = panel('', toolbarClass);
    const views: [ViewName, string, Icon][] = [
      ['top', 'Top view', Icon.viewTop],
      ['iso', 'Isometric view', Icon.viewIso],
    ];
    for (const [view, title, icon] of views) {
      bar.appendChild(button('', btnIcon(icon), title, () => this.viewer?.setView(view), '', toolBtnClass));
    }
    bar.appendChild(button('', btnIcon(Icon.fitView), 'Zoom to fit', () => this.viewer?.fit(), '', toolBtnClass));

    const layerToggles: [keyof ReturnType<Viewer3D['getVisibility']>, Icon, string][] = [
      ['paths', Icon.toolpaths, 'Show toolpaths'],
      ['rapids', Icon.rapids, 'Show rapid moves'],
      ['stock', Icon.stock, 'Show simulated stock'],
    ];
    for (const [key, icon, title] of layerToggles) {
      const b = button('', btnIcon(icon), title, () => {
        const v = this.viewer?.getVisibility();
        if (v) {
          this.viewer!.setVisibility({[key]: !v[key]});
          this.syncToggles();
        }
      }, '', toolBtnClass);
      this.toggles.set(key, b);
      bar.appendChild(b);
    }
    return bar;
  }

  private syncToggles() {
    const v = this.viewer?.getVisibility();
    if (v) {
      this.toggles.forEach((b, key) => setToggled(b, !!(v as any)[key]));
    }
  }

  private ensureViewer(): Viewer3D | undefined {
    if (!this.viewer && this.holder.isConnected) {
      try {
        this.viewer = new Viewer3D(this.holder);
        this.viewerError = undefined;
        this.syncToggles();
      } catch (e) {
        this.viewerError = `3D preview unavailable: ${e}`;
        this.showAlert(this.viewerError, true);
        return undefined;
      }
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
    const token = ++this.simToken;
    if (this.simTimer) {
      clearTimeout(this.simTimer);
      this.simTimer = undefined;
    }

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
      this.syncToggles();
      this.simTimer = setTimeout(() => {
        if (token != this.simToken) {
          return;
        }
        simulateStock(model, result.stock).then(mesh => {
          if (token != this.simToken || !this.viewer) {
            return;
          }
          this.viewer.setStock(result.stock, mesh);
        }).catch(e => console.warn('Conversational stock simulation:', e));
      }, 90);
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
  border-radius: 5px;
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
  border-radius: 4px;
  font-size: 1.45rem;
  font-weight: 600;
  line-height: 1.25;
`)

const alertErrorClass = cssClass("convPreviewAlertErr", css`
  background: rgba(224, 62, 62, 0.18);
  border: 1px solid #e03e3e;
  color: var(--msg-error);
`)

const alertWarnClass = cssClass("convPreviewAlertWarn", css`
  background: rgba(229, 160, 0, 0.18);
  border: 1px solid #e5a000;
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
