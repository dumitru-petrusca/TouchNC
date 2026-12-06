import {currentState, wposToXYZ} from '../machine/machine';
import {btnClass, css, cssClass, setToggled} from '../ui/commonStyles';
import {label, panel} from '../ui/ui';
import {Numpad, NumpadType} from '../ui/numpad';
import {closeModal, pushModal} from '../dialog/modaldlg';
import {contentClass, modalClass, titleClass, titleRowClass} from '../dialog/dialogStyles';
import {Coordinate, GCodeFile, positionChannel, progressChannel} from '../events/eventbus';
import {buildModel, GCodeModel, Tool} from './gcodeModel';
import {simulateStock} from './stockSim';
import {resolveStock, STOCK_ORIGINS, StockBox, StockSettings, StockShape} from './stockBox';
import {simulateGrid} from './heightGrid';
import {chooseSimulation, SimMode} from './simMethod';
import {Viewer3D, ViewName} from './viewer3d';
import {btnIcon, button} from '../ui/button';
import {Icon} from '../ui/icons';
import {messages} from '../messages/messages';
import {describeLines, Issue, MachineEnvelope, validateProgram} from './validate';
import {xHomeDir, xHomePos, xMaxTravel, yHomeDir, yHomePos, yMaxTravel} from '../machine/machine';
import {jobBar} from './jobBar';

/**
 * G-code preview: 3D toolpaths plus the simulated stock after material removal.
 * Owns the DOM of the preview area (canvas, toolbar, status line, settings) and keeps
 * the public API of the previous canvas-based display used by ui/program.ts.
 */

interface Overrides {
  stock: StockSettings
  mode: SimMode
}

interface FileSettings {
  overrides: Overrides
  edited: Set<string>
}

function newFileSettings(): FileSettings {
  return {overrides: {mode: 'auto', stock: {shape: 'auto', origin: 'auto'}}, edited: new Set()};
}

class ToolPathDisplay {
  private gcodeFile?: GCodeFile
  private root?: HTMLElement
  private viewer?: Viewer3D
  private status?: HTMLElement
  /** The settings dialog's rows while it is open. */
  private settingsBody?: HTMLElement
  private lastStock?: StockBox
  private lastMethod = ''
  private toggles = new Map<string, HTMLButtonElement[]>()
  private model?: GCodeModel
  private stock?: StockBox
  /** Settings per file path, kept in memory while the app runs. */
  private perFile = new Map<string, FileSettings>()
  private current: FileSettings = newFileSettings()

  private get overrides(): Overrides {
    return this.current.overrides;
  }

  /** Settings changed by the user; the others follow the guess. */
  private get edited(): Set<string> {
    return this.current.edited;
  }
  private simToken = 0
  private lastTool: Tool = {diameter: 6.35, shape: 'flat', angle: 90, source: 'default'}
  /** A new file was loaded: pick the default visibility of the toolpaths for its kind of job. */
  private newFile = false
  private lastWarnings = ''
  private issues: Issue[] = []

  /** The preview element: a container for the 3D view with its overlays. */
  element(id: string): HTMLElement {
    const root = document.createElement('div');
    root.id = id;
    root.className = viewerRootClass.name;
    const canvasHolder = document.createElement('div');
    canvasHolder.className = canvasHolderClass.name;
    root.appendChild(canvasHolder);

    this.status = document.createElement('div');
    this.status.className = statusClass.name;
    root.appendChild(this.status);



    this.root = root;
    // WebGL needs the element to be attached and sized: create the viewer lazily
    requestAnimationFrame(() => {
      if (!this.viewer && this.ensureViewer(canvasHolder) && this.gcodeFile?.content) {
        this.showToolPath(wposToXYZ(currentState));
      }
    });
    return root;
  }

  /**
   * The viewer's buttons (views, fit, toggles, settings) as standard app buttons, for the screen
   * layout to place, e.g. on the feed / RPM override row.
   */
  toolbar(): HTMLElement {
    const bar = document.createElement('div');
    bar.className = toolbarClass.name;
    const views: [ViewName, string, Icon][] = [['top', 'Top', Icon.viewTop], ['front', 'Front', Icon.viewFront],
      ['left', 'Left', Icon.viewLeft], ['right', 'Right', Icon.viewRight], ['iso', 'Iso', Icon.viewIso]];
    for (const [view, label, icon] of views) {
      bar.appendChild(button('', btnIcon(icon), `${label} view`, () => this.viewer?.setView(view)));
    }
    bar.appendChild(button('', btnIcon(Icon.fitView), 'Centre and fit the drawing', () => this.viewer?.fit()));
    const toggles: [string, Icon, string][] = [['paths', Icon.toolpaths, 'Show toolpaths'],
      ['rapids', Icon.rapids, 'Show rapid moves'], ['stock', Icon.stock, 'Show the stock after material removal']];
    for (const [key, icon, title] of toggles) {
      const b = button('', btnIcon(icon), title, () => {
        const v = this.viewer?.getVisibility() as any;
        if (v) {
          this.viewer!.setVisibility({[key]: !v[key]});
          this.updateToggles();
        }
      });
      this.toggles.set(key, [...(this.toggles.get(key) ?? []), b]);
      bar.appendChild(b);
    }
    bar.appendChild(button('', btnIcon(Icon.cog), 'Stock and simulation settings', () => this.openSettings()));
    this.updateToggles();
    return bar;
  }

  private ensureViewer(holder?: HTMLElement): Viewer3D | undefined {
    if (!this.viewer && this.root) {
      holder = holder ?? this.root.firstElementChild as HTMLElement;
      try {
        this.viewer = new Viewer3D(holder);
      } catch (e) {
        this.setStatus(`3D view unavailable: ${e}`, true);
        return undefined;
      }
      this.updateToggles();
    }
    return this.viewer;
  }


  private updateToggles() {
    const v = this.viewer?.getVisibility() as any;
    if (v) {
      // the selected-state colour used by the other toggle buttons of the app (e.g. jog speeds)
      this.toggles.forEach((buttons, key) => buttons.forEach(b => setToggled(b, !!v[key])));
    }
  }

  /**
   * The stock and simulation settings as a dialog of standard buttons. It always shows the values in
   * use: the guesses until the user changes them; Reset goes back to the guesses for this file.
   */
  private openSettings() {
    const body = panel('', settingsGridClass);
    const content = panel('', contentClass.plus(settingsDialogClass), [
      panel('', titleRowClass, label('', 'Stock and simulation', titleClass)),
      body,
      panel('', settingsFooterClass, [
        button('', 'Reset', 'Back to the guessed values for this file', () => this.resetSettings()),
        button('', 'Close', 'Close', () => closeModal()),
      ]),
    ]);
    const dialog = panel('', modalClass, content);
    document.body.appendChild(dialog);
    this.settingsBody = body;
    pushModal(dialog, () => {
      document.body.removeChild(dialog);
      this.settingsBody = undefined;
    });
    this.renderSettings();
  }

  private renderSettings() {
    const body = this.settingsBody;
    if (!body) {
      return;
    }
    const stock = this.lastStock;
    const shape: StockShape = stock?.round ? (stock.inner ? 'tube' : 'cylinder') : 'box';
    const rows: HTMLElement[] = [];
    const row = (text: string, control: HTMLElement) => rows.push(panel('', settingsLabelClass, text), control);
    const group = (options: [string, string][], current: string, set: (v: string) => void) =>
        panel('', settingsGroupClass, options.map(([value, text]) => {
          const b = button('', text, text, () => set(value));
          setToggled(b, value == current);
          return b;
        }));

    row('Stock', group([['box', 'Box'], ['cylinder', 'Cylinder'], ['tube', 'Tube']], shape,
        v => this.changeSetting('shape', () => this.overrides.stock.shape = v as StockShape)));
    if (shape == 'box') {
      row('X', this.lengthButton('length', stock && stock.x1 - stock.x0, v => this.setStockSize('length', v)));
      row('Y', this.lengthButton('width', stock && stock.y1 - stock.y0, v => this.setStockSize('width', v)));
    } else {
      row(shape == 'tube' ? 'Outer diameter' : 'Diameter',
          this.lengthButton('diameter', stock && stock.x1 - stock.x0, v => this.setStockSize('diameter', v)));
      if (shape == 'tube') {
        row('Inner diameter', this.lengthButton('innerDiameter', stock?.inner, v => this.overrides.stock.innerDiameter = v));
      }
    }
    row('Thickness (Z)', this.lengthButton('height', stock && stock.top - stock.bottom, v => this.overrides.stock.height = v));
    if (shape == 'box') {
      row('Origin', this.originSelect(stock ? originOf(stock) : ''));
    }
    row('Simulation', this.lastMethod == 'unsupported'
        ? panel('', settingsLabelClass, 'Not supported for this program')
        : group([['layers', '2.5D'], ['grid', '3D']], this.lastMethod,
            v => this.changeSetting('mode', () => this.overrides.mode = v as SimMode)));
    body.replaceChildren(...rows);
  }

  /** A length (mm) as a button that opens the numpad; values the user set are bold. */
  private lengthButton(key: string, value: number | undefined, set: (v: number) => void): HTMLElement {
    const text = value != undefined ? `${+value.toFixed(2)} mm` : '\u2014';
    const b = button('', text, 'Change', () => new Numpad(NumpadType.FLOAT, () => value != undefined ? '' + +value.toFixed(2) : '', s => {
      const v = Number(s);
      if (isFinite(v) && v > 0) {
        this.changeSetting(key, () => set(v));
      }
    }));
    b.classList.toggle(settingsEditedClass.name, this.edited.has(key));
    return b;
  }

  private originSelect(current: string): HTMLElement {
    const select = document.createElement('select');
    select.className = `${btnClass.name} ${settingsSelectClass.name}`;
    for (const [value, text] of STOCK_ORIGINS.filter(([v]) => v != 'auto')) {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = text;
      select.appendChild(o);
    }
    select.value = current;
    select.onchange = () => this.changeSetting('origin', () => this.overrides.stock.origin = select.value as StockSettings['origin']);
    return select;
  }

  private changeSetting(key: string, change: () => void) {
    this.edited.add(key);
    change();
    this.refresh();
  }

  private resetSettings() {
    this.current = newFileSettings();
    if (this.gcodeFile) {
      this.perFile.set(this.gcodeFile.path, this.current);
    }
    this.refresh();
    this.renderSettings();
  }

  /**
   * A stock size set in the settings. The box size (X, Y) and the cylinder diameter describe the
   * same stock, so the last one set wins and the other shape follows it (inscribed cylinder,
   * box around the cylinder): setting one clears the other.
   */
  private setStockSize(key: 'length' | 'width' | 'diameter', v: number | undefined) {
    const stock = this.overrides.stock;
    stock[key] = v;
    if (v == undefined) {
      return;
    }
    for (const other of key == 'diameter' ? ['length', 'width'] as const : ['diameter'] as const) {
      stock[other] = undefined;
      this.edited.delete(other);
    }
  }

  private setStatus(text: string, warning = false, title = '') {
    if (this.status) {
      this.status.textContent = text;
      this.status.title = title;
      this.status.classList.toggle(warningClass.name, warning);
    }
  }

  // ------------------------------------------------------------------ public API (used by ui/program.ts)

  setGcodeFile(gCodeFile: GCodeFile) {
    this.gcodeFile = gCodeFile;
    this.newFile = true;
    // each file has its own settings: the ones entered for it before, or fresh guesses
    let settings = this.perFile.get(gCodeFile.path);
    if (!settings) {
      settings = newFileSettings();
      this.perFile.set(gCodeFile.path, settings);
    }
    this.current = settings;
    this.lastWarnings = '';
    this.toolsModel = undefined;
    this.modelListeners.forEach(l => l());
  }

  showToolPath(initialPosition: Coordinate) {
    const viewer = this.ensureViewer();
    if (!viewer || !this.gcodeFile) {
      return;
    }
    let model: GCodeModel;
    try {
      model = buildModel(this.gcodeFile.content, initialPosition);
    } catch (e) {
      console.error(e);
      this.setStatus(`Cannot read G-code: ${e}`, true);
      return;
    }
    this.model = model;
    jobBar().setModel(model);
    this.modelListeners.forEach(l => l());
    this.lastTool = model.tools.length ? model.tools[model.tools.length - 1] : this.lastTool;
    viewer.setModel(model);
    this.simulate();
    this.drawTool(initialPosition);
  }

  /** Re-runs with the current overrides. */
  refresh() {
    if (this.gcodeFile?.content) {
      this.showToolPath(wposToXYZ(currentState));
    }
  }

  private simulate() {
    const model = this.model!;
    const viewer = this.viewer!;
    const token = ++this.simToken;
    const stock = model.hasCuts() ? resolveStock(model, this.overrides.stock) : undefined;
    this.lastStock = stock;
    this.validate(model, stock);
    const choice = chooseSimulation(model, stock, this.edited.has('mode') ? this.overrides.mode : 'auto');
    this.lastMethod = choice.method;
    this.renderSettings();
    console.log(`Simulation: ${choice.method} (${choice.reason})`);
    if (this.newFile) {
      // dense 3D rasters hide the simulated surface: start with the toolpaths off for those
      this.newFile = false;
      viewer.setVisibility({paths: choice.method != 'grid'});
      this.updateToggles();
    }
    if (choice.method == 'unsupported' || !stock) {
      this.stock = undefined;
      viewer.setStock(undefined, undefined);
      this.setStatus('Simulation not supported', false, choice.reason);
      return;
    }
    this.stock = stock;
    viewer.setStock(stock, undefined);
    viewer.fit();
    this.setStatus('');
    // let the browser paint the toolpaths before the simulation runs
    setTimeout(() => {
      if (token != this.simToken) {
        return;
      }
      const run = choice.method == 'grid' ? simulateGrid(model, stock) : simulateStock(model, stock);
      run.then(mesh => {
        if (token != this.simToken) {
          return;
        }
        console.log(`Simulation: ${mesh.millis.toFixed(0)} ms`);
        viewer.setStock(stock, mesh);
        mesh.warnings.forEach(w => console.warn(`G-code preview: ${w}`));  // the validation reports these
      }).catch(e => {
        console.error(e);
        if (token == this.simToken) {
          this.setStatus(`Simulation failed: ${e}`, true);
        }
      });
    }, 30);
  }

  /**
   * Checks the program (see validate.ts) and reports the result in the messages panel, once per file
   * and stock (not again on every redraw).
   */
  private validate(model: GCodeModel, stock: StockBox | undefined) {
    this.issues = validateProgram(this.gcodeFile?.content ?? '', model, stock, machineEnvelope());
    const name = escapeHtml(this.gcodeFile?.path ?? 'G-code');
    const key = `${name}|${this.issues.map(i => i.severity + i.message + i.lines.length).join('|')}`;
    if (key == this.lastWarnings) {
      return;
    }
    this.lastWarnings = key;
    const errors = this.issues.filter(i => i.severity == 'error').length;
    const warnings = this.issues.length - errors;
    if (this.issues.length == 0) {
      messages.info(`${name}: checked, no problems found`);
      return;
    }
    const summary = `${name}: ${errors} error${errors == 1 ? '' : 's'}, ${warnings} warning${warnings == 1 ? '' : 's'}`;
    (errors ? messages.error : messages.warning).call(messages, summary);
    for (const issue of this.issues) {
      const where = describeLines(issue.lines);
      const text = `\u2022 ${escapeHtml(issue.message)}${where ? ` (${where})` : ''}`;
      (issue.severity == 'error' ? messages.error : messages.warning).call(messages, text);
    }
  }

  /** Problems that FluidNC would reject or that are likely to crash, for the current program. */
  validationErrors(): Issue[] {
    return this.issues.filter(i => i.severity == 'error');
  }

  redraw(dTheta: number, dPhi: number) {
    this.viewer?.rotate(dTheta, dPhi);
  }

  drawTool(tp: Coordinate) {
    this.viewer?.setToolPosition(tp.x, tp.y, tp.z, this.lastTool);
  }

  private modelListeners: (() => void)[] = []
  /** The loaded file parsed for its tools when the viewer has not built the model (e.g. not shown yet). */
  private toolsModel?: GCodeModel

  /** Called when a program is loaded or cleared. */
  onModelChange(listener: () => void) {
    this.modelListeners.push(listener);
  }

  /** The numbered tools of the loaded program, once each, in order of number. */
  programTools(): Tool[] {
    const byNumber = new Map<number, Tool>();
    let model = this.model;
    if (!model && this.gcodeFile?.content) {
      try {
        model = this.toolsModel ??= buildModel(this.gcodeFile.content, new Coordinate(0, 0, 0));
      } catch (e) {
        // unreadable: no tools
      }
    }
    for (const t of model?.tools ?? []) {
      if (t.number != undefined && !byNumber.has(t.number)) {
        byNumber.set(t.number, t);
      }
    }
    return [...byNumber.values()].sort((a, b) => a.number! - b.number!);
  }

  /** The loaded program's file name, if any. */
  programName(): string | undefined {
    return this.gcodeFile?.content ? this.gcodeFile.path : undefined;
  }

  setProgress(percent: number) {
    if (this.model) {
      this.viewer?.setProgress(percent > 0 ? percent / 100 * this.model.length : -1);
    }
  }

  clear() {
    this.simToken++;
    jobBar().setModel(undefined);
    this.gcodeFile = undefined;
    this.newFile = false;
    this.model = undefined;
    this.toolsModel = undefined;
    this.issues = [];
    this.lastWarnings = '';
    this.modelListeners.forEach(l => l());
    this.stock = undefined;
    this.viewer?.setModel(undefined);
    this.setStatus('');
  }
}

/** Where the work origin is on the stock, as a settings value ('' if not the centre or a corner). */
function originOf(s: StockBox): string {
  const near = (a: number, b: number) => Math.abs(a - b) < 0.01 * Math.max(1, s.x1 - s.x0, s.y1 - s.y0);
  if (near(s.x0, -s.x1) && near(s.y0, -s.y1)) {
    return 'center';
  }
  const v = near(s.y0, 0) ? 'lower' : near(s.y1, 0) ? 'upper' : '';
  const h = near(s.x0, 0) ? 'left' : near(s.x1, 0) ? 'right' : '';
  return v && h ? `${v}-${h}` : '';
}

/** The machine's X/Y travel in machine coordinates, if FluidNC reported it, with the current work offset. */
function machineEnvelope(): MachineEnvelope | undefined {
  if (![xHomePos, yHomePos, xMaxTravel, yMaxTravel, xHomeDir, yHomeDir].every(isFinite)) {
    return undefined;
  }
  const xMin = xHomeDir == 1 ? xHomePos - xMaxTravel : xHomePos;
  const yMin = yHomeDir == 1 ? yHomePos - yMaxTravel : yHomePos;
  const wco: [number, number] = [currentState.mpos[0] - currentState.wpos[0], currentState.mpos[1] - currentState.wpos[1]];
  return {min: [xMin, yMin], max: [xMin + xMaxTravel, yMin + yMaxTravel], wco};
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}


export const display = new ToolPathDisplay();

positionChannel.register(() => display.drawTool(wposToXYZ(currentState)));
progressChannel.register(() => display.setProgress(currentState.sdPercent));


const viewerRootClass = cssClass("viewerRoot", css`
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  box-sizing: border-box;
  border: 0.05rem solid var(--border);
  user-select: none;
`)

const canvasHolderClass = cssClass("viewerCanvas", css`
  position: absolute;
  inset: 0;
`)

const toolbarClass = cssClass("viewerToolbar", css`
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: 1fr;
  gap: 6px;
  width: 100%;
`)




const statusClass = cssClass("viewerStatus", css`
  position: absolute;
  right: 0.4em;
  bottom: 0.4em;
  z-index: 1;
  max-width: 55%;
  font-size: var(--text-small);
  text-align: right;
  color: var(--text);
  background: var(--panel-bg);
  opacity: 0.9;
  padding: 0.15em 0.4em;
  border-radius: 4px;
`)

cssClass("viewerStatus:empty", css`
  display: none;
`)

const warningClass = cssClass("viewerWarning", css`
  color: var(--msg-warning);
`)

const settingsDialogClass = cssClass("viewerSettingsDialog", css`
  width: min(92%, 64rem);
`)

const settingsFooterClass = cssClass("viewerSettingsFooter", css`
  display: grid;
  grid-template-columns: repeat(2, minmax(5em, auto));
  justify-content: end;
  gap: 10px;
  margin-top: 10px;
`)

cssClass("viewerSettingsFooter .btn", css`
  padding: 0 1em;
`)

const settingsGridClass = cssClass("viewerSettingsGrid", css`
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 10px 20px;
  align-items: center;
`)

const settingsLabelClass = cssClass("viewerSettingsLabel", css`
  text-align: left;
  font-size: var(--text-normal);
`)

const settingsGroupClass = cssClass("viewerSettingsGroup", css`
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: 1fr;
  gap: 10px;
`)

const settingsSelectClass = cssClass("viewerSettingsSelect", css`
  text-align: center;
  text-align-last: center;
`)

/** A value the user set (not the guess). */
const settingsEditedClass = cssClass("viewerSettingsEdited", css`
  font-weight: 700;
`)
