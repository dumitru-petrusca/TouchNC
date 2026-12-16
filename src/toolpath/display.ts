import {currentState, wposToXYZ} from '../machine/machine';
import {currentModal} from '../machine/modal';
import {machineSettings} from '../config/machinesettings';
import {btnClass, css, cssClass, setToggled} from '../ui/commonStyles';
import {panel, unsafeWhileRunning} from '../ui/ui';
import {Numpad, NumpadType} from '../ui/numpad';
import {DialogShell, dialogButton} from '../dialog/dialogShell';
import {Coordinate, GCodeFile, modalChannel, programModelChannel, statusReportChannel} from '../events/eventbus';
import {buildModel, GCodeModel, Tool} from './gcodeModel';
import {simulateStock} from './stockSim';
import {resolveStock, SimIssue, STOCK_ORIGINS, StockBox, StockSettings, StockShape} from './stockBox';
import {simulateGrid} from './heightGrid';
import {chooseSimulation, MAX_GRID_CELL, MAX_GRID_CELLS, SimMode} from './simMethod';
import {Viewer3D} from './viewer3d';
import {PreviewController} from './previewController';
import {btnIcon, button} from '../ui/button';
import {Icon, svgIcon} from '../ui/icons';
import {messages} from '../messages/messages';
import {describeLines, Issue, MachineEnvelope, validateProgram} from './validate';
import {machineLimits} from '../machine/machine';
import {jobBar} from './jobBar';
import {DEFAULT_RAPID, formatDuration, RapidRates} from './jobTime';
import {SimPlayer, SimPlayerState} from './simPlayer';
import {
  formatMrr, formatWatts, hotSpots, loadCss, Material, materialKc, MoveLoads, programMaterial,
} from './cutLoad';
import {chartData, LoadChart, loadLimit, saveLimit} from './loadChart';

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

const PROGRAM_LOCKED_STATES = ['Run', 'Hold', 'Door0', 'Door1'];

function simRapidRates(): RapidRates {
  const rate = (axis: string) => {
    const v = machineSettings.getOrDefault(`/axes/${axis}/max_rate_mm_per_min`, DEFAULT_RAPID);
    return v > 0 ? v : DEFAULT_RAPID;
  };
  return {x: rate('x'), y: rate('y'), z: rate('z')};
}

class ToolPathDisplay {
  private gcodeFile?: GCodeFile
  private root?: HTMLElement
  /** The viewer, the toolbar buttons and the simulation scheduling (shared with the Manual page's preview). */
  private readonly preview = new PreviewController(e => this.setStatus(`3D view unavailable: ${e}`, true))
  private status?: HTMLElement
  private simBar?: HTMLElement
  private simPlayBtn?: HTMLButtonElement
  private simPrevBtn?: HTMLButtonElement
  private simNextBtn?: HTMLButtonElement
  private simSpeedBtn?: HTMLButtonElement
  private simScrub?: HTMLInputElement
  private simInfo?: HTMLElement
  private simResetBtn?: HTMLButtonElement
  private simChartBtn?: HTMLButtonElement
  private simLoadBtn?: HTMLButtonElement
  private chart?: LoadChart
  /** The load chart is open ([R166]); kept across files. */
  private chartOpen = false
  private material: Material = materialKc()
  /** Cutting loads of the current program ([R160]): none yet, being computed, ready or failed. */
  private loadState: 'none' | 'computing' | 'ready' | 'failed' = 'none'
  private loadToken = 0
  /** True while the 3D (grid) stock simulation, which brings the loads with it, is running. */
  private gridPending = false
  /** The user's spindle power limit (W) ([R168]). */
  private limit: number | undefined = loadLimit()
  private simLastPlaying?: boolean
  private readonly player = new SimPlayer({
    getViewer: () => this.viewer,
    onChange: state => this.renderSimBar(state),
    onExit: () => {
      this.drawTool(wposToXYZ(currentState));
      this.setProgress(currentState.sdPercent);
    },
  })
  /** The settings dialog's rows while it is open. */
  private settingsBody?: HTMLElement
  private lastStock?: StockBox
  private lastMethod = ''
  private model?: GCodeModel
  private stock?: StockBox
  /** Settings per file path, kept in memory while the app runs. */
  private perFile = new Map<string, FileSettings>()
  private current: FileSettings = newFileSettings()

  private get viewer(): Viewer3D | undefined {
    return this.preview.viewer;
  }

  private get overrides(): Overrides {
    return this.current.overrides;
  }

  /** Settings changed by the user; the others follow the guess. */
  private get edited(): Set<string> {
    return this.current.edited;
  }
  private lastTool: Tool = {diameter: 6.35, shape: 'flat', angle: 90, source: 'default'}
  /** A new file was loaded: pick the default visibility of the toolpaths for its kind of job. */
  private newFile = false
  private lastWarnings = ''
  private lastSimWarnings = ''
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

    this.simBar = this.buildSimBar();
    root.appendChild(this.simBar);
    const limitBtn = button('load-limit', '', 'Spindle power limit: tap to change', () => this.editLimit(), '', chartLimitBtnClass);
    this.chart = new LoadChart({seek: move => this.player.jumpToMove(move)}, limitBtn, {
      panel: chartPanelClass.name, header: chartHeaderClass.name, op: chartOpClass.name, status: chartStatusClass.name,
      plot: chartPlotClass.name, canvas: chartCanvasClass.name, cursor: chartCursorClass.name,
    });
    this.chart.setLimit(this.limit);
    root.appendChild(this.chart.element);
    this.player.setProgramLocked(PROGRAM_LOCKED_STATES.includes(currentState.name));
    this.renderSimBar(this.player.getState());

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
    bar.append(...this.preview.toolbarButtons({
      views: [['top', 'Top view', Icon.viewTop], ['front', 'Front view', Icon.viewFront], ['left', 'Left view', Icon.viewLeft],
        ['right', 'Right view', Icon.viewRight], ['iso', 'Iso view', Icon.viewIso]],
      fitTitle: 'Centre and fit the drawing',
      layerTitles: {paths: 'Show toolpaths', rapids: 'Show rapid moves', stock: 'Show the stock after material removal'},
    }));
    bar.appendChild(button('', btnIcon(Icon.cog), 'Stock and simulation settings', () => this.openSettings()));
    return bar;
  }

  private ensureViewer(holder?: HTMLElement): Viewer3D | undefined {
    if (!this.viewer && this.root) {
      return this.preview.ensureViewer(holder ?? this.root.firstElementChild as HTMLElement);
    }
    return this.viewer;
  }

  /**
   * The stock and simulation settings as a dialog of standard buttons. It always shows the values in
   * use: the guesses until the user changes them; Reset goes back to the guesses for this file.
   */
  private openSettings() {
    const body = panel('', settingsGridClass);
    const shell: DialogShell = new DialogShell({
      title: 'Stock and simulation',
      body,
      actions: [
        dialogButton('', 'Reset', () => this.resetSettings(), 'normal', 'Back to the guessed values for this file'),
        dialogButton('', 'Close', () => shell.close()),
      ],
      contentCss: settingsDialogClass,
      onClosed: () => this.settingsBody = undefined,
    });
    this.settingsBody = body;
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
    this.lastSimWarnings = '';
    this.toolsModel = undefined;
    programModelChannel.sendEvent();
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
    programModelChannel.sendEvent();
    this.lastTool = this.activeTool(model);
    viewer.setModel(model);
    this.simulate();
    this.drawTool(initialPosition);
  }

  /** Tool to show on the 3D cone: the loaded tool when the program uses it, else the program's first tool. */
  private activeTool(model?: GCodeModel): Tool {
    if (!model?.tools.length) {
      return this.lastTool;
    }
    return model.tools.find(t => t.number == currentModal.tool) ?? model.tools[0];
  }

  onToolChanged() {
    if (this.model?.tools.length) {
      this.lastTool = this.activeTool(this.model);
      this.drawTool(wposToXYZ(currentState));
    }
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
    this.preview.cancelSimulation();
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
      this.preview.syncToggles();
    }
    if (choice.method == 'unsupported' || !stock) {
      this.stock = undefined;
      this.resetLoads();
      this.player.clear();
      viewer.setStock(undefined, undefined);
      this.setStatus('Simulation not supported', false, choice.reason);
      return;
    }
    this.stock = stock;
    this.material = materialKc(programMaterial(this.gcodeFile?.content));
    this.player.load(model, stock, simRapidRates());
    this.resetLoads();
    this.gridPending = choice.method == 'grid';
    if (this.chartOpen) {
      this.startLoads();
    }
    viewer.setStock(stock, undefined);
    viewer.fit();
    this.setStatus('');
    if (PROGRAM_LOCKED_STATES.includes(currentState.name)) {
      this.player.startLiveRun();
      this.player.syncLiveRun(currentState.sdPercent, wposToXYZ(currentState));
    }
    const gridOptions = {material: this.material, rapid: simRapidRates()};
    // let the browser paint the toolpaths before the simulation runs
    this.preview.simulateLater(30, () => choice.method == 'grid' ? simulateGrid(model, stock, gridOptions) : simulateStock(model, stock), (viewer, mesh) => {
      console.log(`Simulation: ${mesh.millis.toFixed(0)} ms`);
      viewer.setStock(stock, mesh);
      mesh.warnings.forEach(w => console.warn(`G-code preview: ${w}`));  // the validation reports these
      this.reportSimulationIssues(mesh.issues ?? []);
      if (this.gridPending) {
        // the 3D simulation brings the cutting loads with it ([R167])
        this.gridPending = false;
        if (mesh.load) {
          this.setLoads(mesh.load);
        } else if (this.loadState == 'computing') {
          this.loadState = 'none';
          this.startLoads();
        }
      }
    }, (e, current) => {
      console.error(e);
      if (current) {
        this.setStatus(`Simulation failed: ${e}`, true);
      }
    });
  }

  /**
   * Checks the program (see validate.ts) and reports the result in the messages panel, once per file
   * and stock (not again on every redraw).
   */
  private validate(model: GCodeModel, stock: StockBox | undefined) {
    this.issues = validateProgram(this.gcodeFile?.content ?? '', model, stock, machineEnvelope());
    // plain text: messages.ts escapes it where it builds HTML (BUG.md #58)
    const name = this.gcodeFile?.path ?? 'G-code';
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
      const text = `\u2022 ${issue.message}${where ? ` (${where})` : ''}`;
      (issue.severity == 'error' ? messages.error : messages.warning).call(messages, text);
    }
  }

  /**
   * Problems only the simulation finds (shank hits, undercuts the 3D grid cannot show), reported in
   * the messages panel after the validation, once per file and stock (not again on every redraw).
   */
  private reportSimulationIssues(issues: SimIssue[]) {
    const name = this.gcodeFile?.path ?? 'G-code';
    const key = `${name}|${issues.map(i => i.message + i.lines.length).join('|')}`;
    if (issues.length == 0 || key == this.lastSimWarnings) {
      return;
    }
    this.lastSimWarnings = key;
    messages.warning(`${name}: ${issues.length} simulation warning${issues.length == 1 ? '' : 's'}`);
    for (const issue of issues) {
      const where = describeLines(issue.lines);
      messages.warning(`\u2022 ${issue.message}${where ? ` (${where})` : ''}`);
    }
  }

  /** Problems that FluidNC would reject or that are likely to crash, for the current program. */
  validationErrors(): Issue[] {
    return this.issues.filter(i => i.severity == 'error');
  }

  /** Forgets the loads of the previous program and cancels their computation. */
  private resetLoads() {
    this.loadToken++;
    this.loadState = 'none';
    this.gridPending = false;
    this.chart?.setData(undefined);
    this.chart?.setStatus('');
  }

  private setLoads(loads: MoveLoads) {
    this.loadState = 'ready';
    this.player.setLoads(loads);
    const model = this.player.program, timeline = this.player.timeline;
    this.chart?.setData(model && timeline ? chartData(model, loads, timeline) : undefined);
    this.chart?.setStatus('');
    this.renderSimBar(this.player.getState());
  }

  /** Shows or hides the load chart; the first opening computes the loads ([R166], [R167]). */
  toggleLoadChart() {
    this.chartOpen = !this.chartOpen;
    if (this.chartOpen && this.loadState == 'none') {
      this.startLoads();
    }
    this.renderSimBar(this.player.getState());
    if (this.chartOpen) {
      this.chart?.redraw();
    }
  }

  /**
   * Computes the cutting loads in the background ([R167]): a height-grid simulation with progress, or,
   * while the 3D stock simulation is still running, its result.
   */
  private startLoads() {
    const model = this.model, stock = this.stock;
    if (!model || !stock || this.loadState == 'computing' || this.loadState == 'ready') {
      return;
    }
    this.loadState = 'computing';
    this.chart?.setStatus('Computing load\u2026');
    if (this.gridPending) {
      return;
    }
    if (!gridFits(stock)) {
      this.loadState = 'failed';
      this.chart?.setStatus('Load not available: stock too large');
      return;
    }
    const token = ++this.loadToken;
    simulateGrid(model, stock, {
      material: this.material, rapid: simRapidRates(),
      onProgress: f => {
        if (token == this.loadToken) {
          this.chart?.setStatus(`Computing load\u2026 ${Math.round(f * 100)}%`);
        }
      },
    }).then(mesh => {
      if (token != this.loadToken) {
        return;
      }
      if (mesh.load) {
        this.setLoads(mesh.load);
      } else {
        this.loadState = 'failed';
        this.chart?.setStatus('Load not available');
      }
    }, e => {
      if (token == this.loadToken) {
        console.warn('Cutting load simulation failed', e);
        this.loadState = 'failed';
        this.chart?.setStatus('Load not available');
      }
    });
  }

  /** Edits the spindle power limit with the numpad; blank or 0 clears it ([R168]). */
  private editLimit() {
    new Numpad(NumpadType.FLOAT, () => this.limit ? '' + this.limit : '', s => {
      const v = Number(s);
      this.limit = s.trim() != '' && isFinite(v) && v > 0 ? v : undefined;
      saveLimit(this.limit);
      this.chart?.setLimit(this.limit);
      this.renderSimBar(this.player.getState());
    });
  }

  /** The worst moves by load ([R165]); tapping one jumps live playback to it. */
  private openHotSpots() {
    const loads = this.player.moveLoads;
    if (!loads || !this.model) {
      return;
    }
    const spots = hotSpots(this.model, loads, 5);
    const body = panel('', hotSpotsClass);
    const shell: DialogShell = new DialogShell({
      title: 'Hot spots',
      body,
      actions: [dialogButton('', 'Close', () => shell.close())],
    });
    if (spots.length == 0) {
      body.append(panel('', settingsLabelClass, 'No cutting load'));
      return;
    }
    for (const s of spots) {
      const parts = [`Line ${s.line}`, formatWatts(s.power), formatMrr(s.mrr)];
      if (s.engagement > 0) {
        parts.push(`ae ${Math.round(s.engagement * 100)}%`);
      }
      if (s.opName) {
        parts.push(s.opName);
      }
      const text = parts.join(' \u00b7 ');
      const row = button('', text, `Jump to line ${s.line}`, () => {
        shell.close();
        this.player.jumpToMove(s.moveIndex);
      }, '', hotSpotRowClass);
      row.style.borderLeft = `0.5em solid ${loadCss(s.power, this.limit ?? loads.scaleMax)}`;
      body.append(row);
    }
  }

  redraw(dTheta: number, dPhi: number) {
    this.viewer?.rotate(dTheta, dPhi);
  }

  drawTool(tp: Coordinate) {
    if (this.player.isActive) {
      return;
    }
    this.viewer?.setToolPosition(tp.x, tp.y, tp.z, this.lastTool);
  }

  /** The loaded file parsed for its tools when the viewer has not built the model (e.g. not shown yet). */
  private toolsModel?: GCodeModel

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
    if (this.player.isActive) {
      return;
    }
    if (this.model) {
      this.viewer?.setProgress(percent > 0 ? percent / 100 * this.model.length : -1);
    }
  }

  /** True when live dry-run simulation is actively replacing the static stock view. */
  isSimulating(): boolean {
    return this.player.isActive;
  }

  /** Stops any active dry-run simulation and restores the static finished-stock view. */
  stopSimulation() {
    this.player.stop();
  }

  /**
   * Updates the {ProgramLocked} state: stops dry-run playback and hides #sim-bar while locked,
   * and starts passive live Dexel carving synced to the running machine ([I1], [R157]).
   */
  setProgramLocked(locked: boolean) {
    this.player.setProgramLocked(locked);
    if (locked) {
      this.player.startLiveRun();
      this.player.syncLiveRun(currentState.sdPercent, wposToXYZ(currentState));
    }
  }

  /** Advances passive live carving to match live controller progress and work position ([R157]). */
  syncLiveRun(sdPercent: number, tp: Coordinate) {
    this.player.syncLiveRun(sdPercent, tp);
  }

  /** Accessor for the playback controller (used by tests). */
  simPlayer(): SimPlayer {
    return this.player;
  }

  private buildSimBar(): HTMLElement {
    const bar = unsafeWhileRunning(document.createElement('div'));
    bar.id = 'sim-bar';
    bar.className = simBarClass.name;
    bar.style.display = 'none';

    const prev = button('sim-prev-op', svgIcon(Icon.skipPrev, '1.15em', '1.15em'), 'Previous operation',
      () => this.player.prevOp(), '', simBtnClass);
    const play = button('sim-play', svgIcon(Icon.play, '1.15em', '1.15em'), 'Play simulation',
      () => this.player.togglePlay(), '', simBtnClass);
    const next = button('sim-next-op', svgIcon(Icon.skipNext, '1.15em', '1.15em'), 'Next operation',
      () => this.player.nextOp(), '', simBtnClass);
    const speed = button('sim-speed', '10\u00d7', 'Playback speed',
      () => this.player.cycleSpeed(), '', simSpeedBtnClass);

    const scrub = document.createElement('input');
    scrub.id = 'sim-scrub';
    scrub.type = 'range';
    scrub.min = '0';
    scrub.max = '1000';
    scrub.step = '1';
    scrub.value = '0';
    scrub.title = 'Scrub simulation timeline';
    scrub.className = simScrubClass.name;
    scrub.oninput = () => this.player.scrubFraction(Number(scrub.value) / 1000);

    const info = document.createElement('span');
    info.id = 'sim-info';
    info.className = simInfoClass.name;

    const reset = button('sim-reset', 'Done', 'Return to finished stock',
      () => this.player.stop(), '', simResetBtnClass);

    const chart = button('sim-load-chart', 'Load', 'Show the cutting load chart',
      () => this.toggleLoadChart(), '', simChartBtnClass);
    const load = button('sim-load', '', 'Cutting load of the current move; tap for the hot spots',
      () => this.openHotSpots(), '', simLoadBtnClass);

    bar.append(prev, play, next, speed, scrub, info, chart, load, reset);
    this.simChartBtn = chart;
    this.simLoadBtn = load;
    this.simPrevBtn = prev;
    this.simPlayBtn = play;
    this.simNextBtn = next;
    this.simSpeedBtn = speed;
    this.simScrub = scrub;
    this.simInfo = info;
    this.simResetBtn = reset;
    this.simLastPlaying = undefined;
    return bar;
  }

  private renderSimBar(state: SimPlayerState) {
    if (!this.simBar) {
      return;
    }
    this.simBar.style.display = state.available ? '' : 'none';
    const chartShown = state.available && this.chartOpen;
    if (this.chart) {
      this.chart.element.style.display = chartShown ? '' : 'none';
    }
    if (this.viewer) {
      const targetReserved = state.available ? (chartShown ? 54 + CHART_HEIGHT : 54) : 0;
      if (this.viewer.reservedBottom != targetReserved) {
        this.viewer.reservedBottom = targetReserved;
      }
    }
    if (!state.available) {
      return;
    }
    if (this.simPlayBtn && this.simLastPlaying !== state.playing) {
      this.simLastPlaying = state.playing;
      const icon = state.playing ? Icon.pause : Icon.play;
      this.simPlayBtn.replaceChildren(svgIcon(icon, '1.15em', '1.15em'));
      this.simPlayBtn.title = state.playing ? 'Pause simulation' : 'Play simulation';
      setToggled(this.simPlayBtn, state.playing);
    }
    if (this.simSpeedBtn) {
      this.simSpeedBtn.textContent = `${state.speed}\u00d7`;
    }
    if (this.simScrub) {
      const frac = state.totalTimeSec > 0 ? Math.max(0, Math.min(1, state.currentTimeSec / state.totalTimeSec)) : 0;
      this.simScrub.value = String(Math.round(frac * 1000));
    }
    if (this.simInfo) {
      const timeText = `${formatDuration(state.currentTimeSec)} / ${formatDuration(state.totalTimeSec)}`;
      const opText = state.opCount > 1
        ? `${state.opIndex + 1}/${state.opCount} ${state.opName}`
        : (state.opName && state.opName != 'Program' ? state.opName : '');
      this.simInfo.textContent = opText ? `${opText} \u00b7 ${timeText}` : timeText;
      this.simInfo.title = this.simInfo.textContent;
    }
    if (this.simResetBtn) {
      this.simResetBtn.disabled = !state.active;
    }
    if (this.simPrevBtn) {
      this.simPrevBtn.disabled = state.opCount == 0;
    }
    if (this.simNextBtn) {
      this.simNextBtn.disabled = state.opCount == 0;
    }
    if (this.simChartBtn) {
      setToggled(this.simChartBtn, this.chartOpen);
    }
    this.chart?.setCursor(state.active ? state.currentTimeSec : undefined);
    if (this.simLoadBtn) {
      this.simLoadBtn.style.display = state.hasLoads ? '' : 'none';
      const power = state.load ? formatWatts(state.load.power) : '\u2014 W';
      const mrr = state.load ? formatMrr(state.load.mrr) : '';
      const text = `${power}${mrr ? ` \u00b7 ${mrr}` : ''}`;
      if (this.simLoadBtn.textContent != text) {
        this.simLoadBtn.textContent = text;
      }
      this.simLoadBtn.style.background = state.load ? loadCss(state.load.power, this.limit ?? state.loadMax) : '';
      this.simLoadBtn.style.color = state.load ? '#000' : '';
    }
  }

  clear() {
    this.preview.cancelSimulation();
    this.player.clear();
    jobBar().setModel(undefined);
    this.gcodeFile = undefined;
    this.newFile = false;
    this.model = undefined;
    this.toolsModel = undefined;
    this.issues = [];
    this.lastWarnings = '';
    this.lastSimWarnings = '';
    programModelChannel.sendEvent();
    this.stock = undefined;
    this.resetLoads();
    this.viewer?.setModel(undefined);
    this.setStatus('');
  }
}

/** True when the height grid can simulate this stock (for the cutting loads of 2.5D programs). */
function gridFits(stock: StockBox): boolean {
  return Math.sqrt((stock.x1 - stock.x0) * (stock.y1 - stock.y0) / MAX_GRID_CELLS) <= MAX_GRID_CELL;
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
  const x = machineLimits.x.range();
  const y = machineLimits.y.range();
  if (!x || !y) {
    return undefined;
  }
  const wco: [number, number] = [currentState.mpos[0] - currentState.wpos[0], currentState.mpos[1] - currentState.wpos[1]];
  return {min: [x.min, y.min], max: [x.max, y.max], wco};
}


export const display = new ToolPathDisplay();

// the tool follows the work position, the path's colouring the SD job's progress,
// and dry-run simulation stops immediately whenever {ProgramLocked} becomes true ([I1], [R157]).
statusReportChannel.register(e => {
  if (e.nameChanged()) {
    display.setProgramLocked(PROGRAM_LOCKED_STATES.includes(e.state.name));
  }
  if (e.positionChanged()) {
    display.drawTool(wposToXYZ(e.state));
  }
  if (e.progressChanged()) {
    display.setProgress(e.state.sdPercent);
  }
  if (e.positionChanged() || e.progressChanged() || e.nameChanged()) {
    display.syncLiveRun(e.state.sdPercent, wposToXYZ(e.state));
  }
});

modalChannel.register(e => {
  if (e.toolChanged()) {
    display.onToolChanged();
  }
});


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
  grid-template-columns: 1fr 1fr;
  gap: 10px;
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

const simBarClass = cssClass("simBar", css`
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: 8px;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 6px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
`)

const simBtnClass = cssClass("simBtn", css`
  width: auto;
  min-width: 38px;
  height: 36px;
  padding: 0 8px;
  flex-shrink: 0;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
`)

const simSpeedBtnClass = cssClass("simSpeedBtn", css`
  width: auto;
  min-width: 52px;
  height: 36px;
  padding: 0 8px;
  flex-shrink: 0;
  border-radius: 4px;
  font-size: 1.5rem;
  font-variant-numeric: tabular-nums;
`)

const simResetBtnClass = cssClass("simResetBtn", css`
  width: auto;
  min-width: 56px;
  height: 36px;
  padding: 0 10px;
  flex-shrink: 0;
  border-radius: 4px;
  font-size: 1.5rem;
`)

const simScrubClass = cssClass("simScrub", css`
  flex: 1 1 80px;
  min-width: 60px;
  height: 28px;
  margin: 0 4px;
  cursor: pointer;
  accent-color: #2f74d0;
`)

const simInfoClass = cssClass("simInfo", css`
  font-size: 1.45rem;
  color: var(--text);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 240px;
  flex-shrink: 1;
`)

/** Height (px) of the load chart panel above the playback bar ([R166]). */
const CHART_HEIGHT = 118;

const simChartBtnClass = cssClass("simChartBtn", css`
  width: auto;
  min-width: 64px;
  height: 36px;
  padding: 0 8px;
  flex-shrink: 0;
  border-radius: 4px;
  font-size: 1.3rem;
  white-space: nowrap;
`)

/** The live load gauge ([R164]): current move's power and MRR, coloured by the load ramp. */
const simLoadBtnClass = cssClass("simLoadBtn", css`
  width: auto;
  min-width: 88px;
  height: 36px;
  padding: 0 8px;
  flex-shrink: 0;
  border-radius: 4px;
  font-size: 1.3rem;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
`)

const chartPanelClass = cssClass("loadChart", css`
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: 62px;
  height: 110px;  /* CHART_HEIGHT - 8 */
  z-index: 2;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  padding: 4px 8px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 6px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
`)

const chartHeaderClass = cssClass("loadChartHeader", css`
  display: flex;
  align-items: center;
  gap: 8px;
  height: 28px;
  font-size: var(--text-small);
  color: var(--text);
`)

const chartOpClass = cssClass("loadChartOp", css`
  flex: 1 1 auto;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 600;
`)

const chartStatusClass = cssClass("loadChartStatus", css`
  white-space: nowrap;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
`)

const chartLimitBtnClass = cssClass("loadChartLimit", css`
  width: auto;
  height: 26px;
  padding: 0 8px;
  flex-shrink: 0;
  border-radius: 4px;
  font-size: var(--text-small);
  color: #d93636;
  font-variant-numeric: tabular-nums;
`)

const chartPlotClass = cssClass("loadChartPlot", css`
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
`)

const chartCanvasClass = cssClass("loadChartCanvas", css`
  display: block;
  width: 100%;
  height: 100%;
  touch-action: none;
  cursor: pointer;
`)

const chartCursorClass = cssClass("loadChartCursor", css`
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  margin-left: -1px;
  background: #d400d4;
  pointer-events: none;
`)

const hotSpotsClass = cssClass("hotSpots", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: min(80vw, 40rem);
`)

const hotSpotRowClass = cssClass("hotSpotRow", css`
  text-align: left;
  font-variant-numeric: tabular-nums;
`)
