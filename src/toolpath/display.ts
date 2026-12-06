import {currentState, wposToXYZ} from '../machine/machine';
import {css, cssClass} from '../ui/commonStyles';
import {Coordinate, GCodeFile, positionChannel, progressChannel} from '../events/eventbus';
import {buildModel, GCodeModel, Tool} from './gcodeModel';
import {simulateStock} from './stockSim';
import {parseLength, resolveStock, STOCK_ORIGINS, StockBox, StockSettings, StockShape} from './stockBox';
import {simulateGrid} from './heightGrid';
import {chooseSimulation, SimMode} from './simMethod';
import {Viewer3D, ViewName} from './viewer3d';
import {btnIcon, button} from '../ui/button';
import {Icon} from '../ui/icons';
import {messages} from '../messages/messages';
import {describeLines, Issue, MachineEnvelope, validateProgram} from './validate';
import {xHomeDir, xHomePos, xMaxTravel, yHomeDir, yHomePos, yMaxTravel} from '../machine/machine';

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
  /** What the user typed in the number fields, e.g. '3in'. */
  texts: Map<string, string>
}

function newFileSettings(): FileSettings {
  return {overrides: {mode: 'auto', stock: {shape: 'auto', origin: 'auto'}}, edited: new Set(), texts: new Map()};
}

class ToolPathDisplay {
  private gcodeFile?: GCodeFile
  private root?: HTMLElement
  private viewer?: Viewer3D
  private status?: HTMLElement
  private settings?: HTMLElement
  private toggles = new Map<string, HTMLButtonElement[]>()
  private gearButtons: HTMLButtonElement[] = []
  private model?: GCodeModel
  private stock?: StockBox
  /** Settings per file path, kept in memory while the app runs. */
  private perFile = new Map<string, FileSettings>()
  private current: FileSettings = newFileSettings()
  private inputs = new Map<string, HTMLInputElement>()
  private selects = new Map<string, HTMLSelectElement>()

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


    this.settings = this.createSettings();
    root.appendChild(this.settings);
    // close the settings when clicking or touching anywhere else (the gear button toggles them itself)
    document.addEventListener('pointerdown', e => {
      const target = e.target as Node;
      if (this.settings?.style.display != 'none' && !this.settings!.contains(target)
          && !this.gearButtons.some(g => g.contains(target))) {
        this.settings!.style.display = 'none';
      }
    }, true);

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
    const gear = button('', btnIcon(Icon.cog), 'Stock and simulation settings', () => this.toggleSettings());
    this.gearButtons.push(gear);
    bar.appendChild(gear);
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
      this.toggles.forEach((buttons, key) => buttons.forEach(b => b.style.backgroundColor = v[key] ? '#d0f0d0' : ''));
    }
  }

  /**
   * The settings always show the values in use: guessed ones until the user changes them.
   * Fields the user changed are overrides; clearing a number field returns it to the guess.
   */
  private createSettings(): HTMLElement {
    const panel = document.createElement('div');
    panel.className = settingsClass.name;
    panel.style.display = 'none';
    // keys typed in the settings (arrows, Page Up/Down...) must not reach the keyboard jogging
    for (const type of ['keydown', 'keyup']) {
      panel.addEventListener(type, e => e.stopPropagation());
    }
    const boxRows = [
      this.numberRow('X', 'length', v => this.setStockSize('length', v)),
      this.numberRow('Y', 'width', v => this.setStockSize('width', v)),
    ];
    const cylinderRows = [this.numberRow('Diameter', 'diameter', v => this.setStockSize('diameter', v))];
    const innerRow = this.numberRow('Inner diameter', 'innerDiameter', v => this.overrides.stock.innerDiameter = v);
    const heightRow = this.numberRow('Z (thickness)', 'height', v => this.overrides.stock.height = v);
    const originRow = this.selectRow('Origin', 'origin', STOCK_ORIGINS.filter(([v]) => v != 'auto'),
        v => this.overrides.stock.origin = v as StockSettings['origin']);
    this.showStockRows = (shape: StockShape) => {
      const round = shape == 'cylinder' || shape == 'tube';
      boxRows.forEach(r => r.style.display = round ? 'none' : '');
      cylinderRows.forEach(r => r.style.display = round ? '' : 'none');
      cylinderRows[0].querySelector('span')!.textContent = shape == 'tube' ? 'Outer diameter' : 'Diameter';
      innerRow.style.display = shape == 'tube' ? '' : 'none';
      originRow.style.display = round ? 'none' : '';
    };
    panel.appendChild(this.selectRow('Stock type', 'shape', [['box', 'box'], ['cylinder', 'cylinder'], ['tube', 'tube']], v => {
      this.overrides.stock.shape = v as StockShape;
      this.showStockRows(v as StockShape);
    }));
    [...boxRows, ...cylinderRows, innerRow, heightRow, originRow].forEach(r => panel.appendChild(r));
    this.showStockRows('box');

    panel.appendChild(this.selectRow('Simulation method', 'mode',
        [['layers', '2.5D'], ['grid', '3D'], ['unsupported', 'not supported']], v => this.overrides.mode = v as SimMode));
    const unsupported = this.selects.get('mode')!.options[2];
    unsupported.disabled = true;
    return panel;
  }

  private showStockRows: (shape: StockShape) => void = () => {
  }

  /**
   * A stock size typed in the settings. The box size (X, Y) and the cylinder diameter describe the
   * same stock, so the last one typed wins and the other shape follows it (inscribed cylinder,
   * box around the cylinder): typing one clears the other.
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
      this.current.texts.delete(other);
    }
  }

  /** A length field: plain numbers are mm; "15mm", "1.5cm", '3"', "3in" or "1 1/2in" are converted. */
  private numberRow(label: string, key: string, set: (v: number | undefined) => void): HTMLElement {
    const row = document.createElement('label');
    const text = document.createElement('span');
    text.textContent = label;
    row.appendChild(text);
    const input = document.createElement('input');
    input.type = 'text';
    input.inputMode = 'decimal';
    input.title = 'mm unless a unit is given, e.g. 15mm, 1.5cm, 3", 3in. Clear to use the guess.';
    input.onchange = () => {
      const v = parseLength(input.value);
      const invalid = input.value.trim() != '' && v == undefined;
      input.classList.toggle(invalidClass.name, invalid);
      if (invalid) {
        return;
      }
      if (v == undefined) {
        this.edited.delete(key);  // cleared: back to the guess
        this.current.texts.delete(key);
      } else {
        this.edited.add(key);
        this.current.texts.set(key, input.value);
      }
      set(v);
      this.refresh();
    };
    this.inputs.set(key, input);
    row.appendChild(input);
    return row;
  }

  private selectRow(label: string, key: string, options: [string, string][], set: (value: string) => void): HTMLElement {
    const row = document.createElement('label');
    const text = document.createElement('span');
    text.textContent = label;
    row.appendChild(text);
    const select = document.createElement('select');
    for (const [value, text] of options) {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = text;
      select.appendChild(o);
    }
    select.onchange = () => {
      this.edited.add(key);
      set(select.value);
      this.refresh();
    };
    this.selects.set(key, select);
    row.appendChild(select);
    return row;
  }

  /** Fills the fields the user has not changed with the stock in use. */
  private showStock(stock: StockBox | undefined) {
    const f = (v: number) => (Math.round(v * 100) / 100).toString();
    const setInput = (key: string, v?: number) => {
      const input = this.inputs.get(key);
      if (input && !this.edited.has(key)) {
        input.value = v != undefined ? f(v) : '';
        input.classList.remove(invalidClass.name);
      }
    };
    const setSelect = (key: string, v: string) => {
      const select = this.selects.get(key);
      if (select && !this.edited.has(key)) {
        select.value = v;
      }
    };
    setInput('length', stock && stock.x1 - stock.x0);
    setInput('width', stock && stock.y1 - stock.y0);
    setInput('diameter', stock && stock.x1 - stock.x0);
    setInput('innerDiameter', stock?.inner);
    setInput('height', stock && stock.top - stock.bottom);
    const shape: StockShape = stock?.round ? (stock.inner ? 'tube' : 'cylinder') : 'box';
    setSelect('shape', shape);
    setSelect('origin', stock ? originOf(stock) : '');
    this.showStockRows(shape);
  }

  private toggleSettings() {
    if (this.settings) {
      this.settings.style.display = this.settings.style.display == 'none' ? 'block' : 'none';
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
    this.showEditedSettings();
  }

  /** Puts the values the user entered for the current file back into the fields. */
  private showEditedSettings() {
    this.inputs.forEach((input, key) => {
      input.classList.remove(invalidClass.name);
      input.value = this.edited.has(key) ? this.current.texts.get(key) ?? '' : '';
    });
    const o = this.overrides;
    const values: { [key: string]: string } = {shape: o.stock.shape, origin: o.stock.origin, mode: o.mode};
    this.selects.forEach((select, key) => {
      if (this.edited.has(key)) {
        select.value = values[key];
      }
    });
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
    this.showStock(stock);
    this.validate(model, stock);
    const choice = chooseSimulation(model, stock, this.edited.has('mode') ? this.overrides.mode : 'auto');
    const modeSelect = this.selects.get('mode');
    if (modeSelect && (!this.edited.has('mode') || choice.method == 'unsupported')) {
      modeSelect.value = choice.method;
    }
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

  setProgress(percent: number) {
    if (this.model) {
      this.viewer?.setProgress(percent > 0 ? percent / 100 * this.model.length : -1);
    }
  }

  clear() {
    this.simToken++;
    this.model = undefined;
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
  border: 0.05rem solid #5755d9;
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
  font-size: 0.75em;
  text-align: right;
  color: #333;
  background: rgba(255, 255, 255, 0.8);
  padding: 0.15em 0.4em;
  border-radius: 4px;
`)

cssClass("viewerStatus:empty", css`
  display: none;
`)

const warningClass = cssClass("viewerWarning", css`
  color: #a04000;
`)

const settingsClass = cssClass("viewerSettings", css`
  position: absolute;
  left: 0.3em;
  bottom: 0.3em;
  z-index: 2;
  background: rgba(255, 255, 255, 0.95);
  border: 1px solid #b8c4d6;
  border-radius: 6px;
  padding: 0.5em 0.7em;
  font-size: 0.8em;
  max-width: 19em;
`)


cssClass("viewerSettings label", css`
  display: grid;
  grid-template-columns: 9em 6.4em;
  align-items: center;
  gap: 0.4em;
  margin: 0.2em 0;
  text-align: left;
`)

cssClass("viewerSettings label span", css`
  text-align: left;
  justify-self: start;
`)

const invalidClass = cssClass("viewerInvalid", css`
  outline: 2px solid #d04000;
`)

cssClass("viewerSettings input", css`
  width: 6em;
  font-size: 1em;
`)

cssClass("viewerSettings select", css`
  width: 6.4em;
  font-size: 1em;
`)
