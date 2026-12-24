import {element, panel} from '../ui';
import {button, iconText} from '../button';
import {Icon} from '../icons';
import {NumpadType} from '../numpad';
import {btnPrimaryClass, css, cssClass, setToggled} from '../commonStyles';
import {cssVar} from '../theme';
import {ConfirmDialog} from '../../dialog/confirmdlg';
import {sendCommandAndGetStatus} from '../../http/http';
import {currentState, setWorkPosition} from '../../machine/machine';
import {recordWorkZeroProbed} from '../../machine/workZeroProbe';
import {currentToMm, isMmMode, mmToCurrent, mmToDisplay} from '../../machine/modal';
import {effectiveToolParams, getProbeTool} from '../../machine/tools';
import {
  CenterFitResult,
  CenterMode,
  CenterPoint,
  CornerMode,
  DEFAULT_TIP_DIA_MM,
  EdgeMode,
  fitCenter,
  isCornerMode,
  isEdgeMode,
} from './centerMath';
import {decimals, numberButton} from './common';
import {SetupOriginPanel} from './setupOriginPanel';
import {
  measureActionsRowClass, measureCaptureRowClass, measureClearBtnClass, measureHintClass,
  measureKvKeyClass, measureKvRowClass, measureKvValClass, measureOkTextClass,
  measureRecordBtnClass, measureResultClass, measureWarnClass, measureZeroBtnClass,
} from './styles';

/**
 * Interactive Measure panel for the Manual tab ([U81], [R173]):
 *  - 4 categories (15 modes):
 *    1. Center: `ID` (bore), `OD` (boss), `Inside` (inner walls / pocket), `Outside` (outer walls / block).
 *    2. Edge: `X+`, `X−`, `Y+`, `Y−` (single-edge touch with `±Tip Ø / 2` offset).
 *    3. Corner: `BL`, `BR`, `TL`, `TR` (2-wall corner finder with automatic wall assignment).
 *    4. Inspect: `Angle` (tramming skew & runout), `Dist` (2-pt caliper with live preview from P1),
 *       `Z` (Z surface / gauge-block touch-off with XZ side view).
 *  - Recorded XY points are independent work-coordinate snapshots (mm) so editing DRO axes does
 *    not alter earlier points; `Set X0`/`Set Y0`/`Set X0 Y0` shifts them into the new origin.
 */

export interface CenterStore {
  centerTipDia?: number;
  /** True when the user manually overrode Probe / Tip Ø after syncing from the probe tool. */
  centerTipDiaManual?: boolean;
  /** Last probe tool diameter (mm) synced into `centerTipDia` ([R173], [R283]). */
  centerTipDiaProbe?: number;
  centerMode?: CenterMode;
  centerZOffset?: number;
  /** The `Setup` category (probe a CAM setup's origin, [R186]) is shown. */
  centerSetupOrigin?: boolean;
}

export type MeasureCategory = 'center' | 'edge' | 'corner' | 'inspect';

export const ALL_CENTER_MODES: readonly CenterMode[] = [
  'id', 'od', 'inside', 'outside',
  'edge-x+', 'edge-x-', 'edge-y+', 'edge-y-',
  'corner-bl', 'corner-br', 'corner-tl', 'corner-tr',
  'angle', 'distance', 'z-surface',
];

function categoryOf(mode: CenterMode): MeasureCategory {
  if (isEdgeMode(mode)) return 'edge';
  if (isCornerMode(mode)) return 'corner';
  if (mode == 'angle' || mode == 'distance' || mode == 'z-surface') return 'inspect';
  return 'center';
}

const CATEGORIES: {id: MeasureCategory; label: string; defaultMode: CenterMode}[] = [
  {id: 'center', label: 'Center', defaultMode: 'id'},
  {id: 'edge', label: 'Edge', defaultMode: 'edge-x+'},
  {id: 'corner', label: 'Corner', defaultMode: 'corner-bl'},
  {id: 'inspect', label: 'Inspect', defaultMode: 'angle'},
];

const CENTER_MODES: {mode: CenterMode; label: string; title: string}[] = [
  {mode: 'id', label: 'ID', title: 'Inside bore (3+ points around inside wall)'},
  {mode: 'od', label: 'OD', title: 'Outside boss (3+ points around outside wall)'},
  {mode: 'inside', label: 'Inside', title: 'Opposing inner walls / pocket (2 pts single-axis, 4 pts XY)'},
  {mode: 'outside', label: 'Outside', title: 'Opposing outer walls / block (2 pts single-axis, 4 pts XY)'},
];

const EDGE_MODES: {mode: EdgeMode; label: string; title: string; icon: string}[] = [
  {
    mode: 'edge-x+',
    label: 'X+',
    title: 'Touch edge moving +X (material on right, edge = X + R)',
    icon: '<rect x="14" y="3" width="7" height="18" fill="currentColor" opacity="0.32"/><line x1="14" y1="3" x2="14" y2="21" stroke="currentColor" stroke-width="2"/><circle cx="7" cy="12" r="3" stroke="currentColor" stroke-width="1.8" fill="none"/><path d="M10 12 H13" stroke="currentColor" stroke-width="1.8"/>',
  },
  {
    mode: 'edge-x-',
    label: 'X\u2212',
    title: 'Touch edge moving \u2212X (material on left, edge = X \u2212 R)',
    icon: '<rect x="3" y="3" width="7" height="18" fill="currentColor" opacity="0.32"/><line x1="10" y1="3" x2="10" y2="21" stroke="currentColor" stroke-width="2"/><circle cx="17" cy="12" r="3" stroke="currentColor" stroke-width="1.8" fill="none"/><path d="M11 12 H14" stroke="currentColor" stroke-width="1.8"/>',
  },
  {
    mode: 'edge-y+',
    label: 'Y+',
    title: 'Touch edge moving +Y (material in back, edge = Y + R)',
    icon: '<rect x="3" y="3" width="18" height="7" fill="currentColor" opacity="0.32"/><line x1="3" y1="10" x2="21" y2="10" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="17" r="3" stroke="currentColor" stroke-width="1.8" fill="none"/><path d="M12 11 V14" stroke="currentColor" stroke-width="1.8"/>',
  },
  {
    mode: 'edge-y-',
    label: 'Y\u2212',
    title: 'Touch edge moving \u2212Y (material in front, edge = Y \u2212 R)',
    icon: '<rect x="3" y="14" width="18" height="7" fill="currentColor" opacity="0.32"/><line x1="3" y1="14" x2="21" y2="14" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="7" r="3" stroke="currentColor" stroke-width="1.8" fill="none"/><path d="M12 10 V13" stroke="currentColor" stroke-width="1.8"/>',
  },
];

const CORNER_MODES: {mode: CornerMode; label: string; title: string; icon: string}[] = [
  {
    mode: 'corner-bl',
    label: 'BL',
    title: 'Bottom-left corner (material in +X, +Y)',
    icon: '<rect x="10" y="3" width="11" height="11" fill="currentColor" opacity="0.32"/><path d="M10 3 V14 H21" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="6" cy="8" r="2.2" fill="currentColor"/><circle cx="16" cy="18" r="2.2" fill="currentColor"/>',
  },
  {
    mode: 'corner-br',
    label: 'BR',
    title: 'Bottom-right corner (material in \u2212X, +Y)',
    icon: '<rect x="3" y="3" width="11" height="11" fill="currentColor" opacity="0.32"/><path d="M14 3 V14 H3" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="18" cy="8" r="2.2" fill="currentColor"/><circle cx="8" cy="18" r="2.2" fill="currentColor"/>',
  },
  {
    mode: 'corner-tl',
    label: 'TL',
    title: 'Top-left corner (material in +X, \u2212Y)',
    icon: '<rect x="10" y="10" width="11" height="11" fill="currentColor" opacity="0.32"/><path d="M10 21 V10 H21" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="6" cy="16" r="2.2" fill="currentColor"/><circle cx="16" cy="6" r="2.2" fill="currentColor"/>',
  },
  {
    mode: 'corner-tr',
    label: 'TR',
    title: 'Top-right corner (material in \u2212X, \u2212Y)',
    icon: '<rect x="3" y="10" width="11" height="11" fill="currentColor" opacity="0.32"/><path d="M14 21 V10 H3" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="18" cy="16" r="2.2" fill="currentColor"/><circle cx="8" cy="6" r="2.2" fill="currentColor"/>',
  },
];

const INSPECT_MODES: {mode: CenterMode; label: string; title: string}[] = [
  {mode: 'angle', label: 'Angle', title: 'Measure edge angle & vise tramming skew (2+ points)'},
  {mode: 'distance', label: 'Dist', title: '2-point caliper: ΔX, ΔY, distance and angle'},
  {mode: 'z-surface', label: 'Z', title: 'Touch off Z top surface with optional gauge block / feeler'},
];

const FIT_COLOR = '#2f74d0';
const WALL_STROKE = '#5ea4f8';
const MATERIAL_FILL = 'rgba(92, 134, 178, 0.24)';
const GAUGE_FILL = 'rgba(232, 168, 56, 0.35)';
const GAUGE_STROKE = '#e8a838';
const TIP_FILL = 'rgba(47, 116, 208, 0.28)';
const LIVE_TIP_FILL = 'rgba(46, 154, 58, 0.28)';
const CENTER_COLOR = '#e8590c';
const MACHINE_COLOR = '#2e9a3a';
const WARN_COLOR = '#ffb547';
const ERR_COLOR = '#d94a4a';
const DUPLICATE_TOL_MM = 0.005;

function currentWorkXYZ(): {x: number; y: number; z: number} {
  const wpos = currentState.wpos ?? [0, 0, 0];
  return {x: wpos[0] ?? 0, y: wpos[1] ?? 0, z: wpos[2] ?? 0};
}

function unitSuffix(): string {
  return isMmMode() ? 'mm' : 'in';
}

function fmtCoord(mm: number): string {
  return mmToDisplay(mm);
}

function fmtErr(mm: number): string {
  const d = isMmMode() ? 3 : 4;
  return mmToCurrent(mm).toFixed(d);
}

function fmtGcode(mm: number): string {
  const d = decimals() + 1;
  return Number(mmToCurrent(mm).toFixed(d)).toString();
}

export class CenterPanel {
  /** The 2D live measurement preview canvas. */
  readonly canvas = document.createElement('canvas');
  /** The right-hand controls & recorded-points panel. */
  readonly setup = panel('center-setup', centerSetupClass);

  private points: CenterPoint[] = [];
  private visible = false;
  private hint = '';
  private readonly lastModeByCategory = new Map<MeasureCategory, CenterMode>([
    ['center', 'id'],
    ['edge', 'edge-x+'],
    ['corner', 'corner-bl'],
    ['inspect', 'angle'],
  ]);

  private readonly catButtons = new Map<MeasureCategory, HTMLButtonElement>();
  private readonly catRows = new Map<MeasureCategory, HTMLElement>();
  private readonly modeButtons = new Map<CenterMode, HTMLButtonElement>();
  private readonly tipRow: HTMLElement;
  private readonly tipLabelEl: HTMLElement;
  private readonly tipHost = panel('', centerTipHostClass);
  private readonly zPresetsRow: HTMLElement;
  private readonly captureRow: HTMLElement;
  private readonly recordBtn: HTMLButtonElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly resultEl = panel('center-result', measureResultClass);
  private readonly listEl = panel('center-points', centerListClass);
  private readonly zeroBtn: HTMLButtonElement;
  private readonly goBtn: HTMLButtonElement;
  private readonly actionsRow: HTMLElement;
  private readonly modeRows: HTMLElement[];
  private readonly setupCatBtn: HTMLButtonElement;
  /** `Setup` category: probe the active CAM setup's origin ([R186], [R187]). */
  readonly setupOrigin = new SetupOriginPanel(() => this.tipDiaMm, () => {
    if (this.visible && this.setupMode) this.draw();
  });

  constructor(private readonly stored: CenterStore, private readonly save: () => void) {
    this.lastModeByCategory.set(categoryOf(this.mode), this.mode);

    const catRow = panel('center-categories', centerCatRowClass, CATEGORIES.map(c => {
      const b = button(`center-cat-${c.id}`, c.label, `${c.label} measurement modes`, () => {
        this.setMode(this.lastModeByCategory.get(c.id) ?? c.defaultMode);
      }, '', centerCatBtnClass);
      this.catButtons.set(c.id, b);
      return b;
    }));
    this.setupCatBtn = button('center-cat-setup', 'Setup', 'Probe the work origin of the active CAM setup', () => {
      this.stored.centerSetupOrigin = true;
      this.hint = '';
      this.save();
      this.renderAll();
    }, '', centerCatBtnClass);
    catRow.appendChild(this.setupCatBtn);

    const centerRow = panel('center-modes', centerModeRowClass, CENTER_MODES.map(m => {
      const b = button(`center-mode-${m.mode}`, m.label, m.title, () => this.setMode(m.mode), '', centerModeBtnClass);
      this.modeButtons.set(m.mode, b);
      return b;
    }));
    const edgeRow = panel('center-edge-modes', centerModeRowClass, EDGE_MODES.map(m => {
      const b = button(`center-mode-${m.mode}`, '', m.title, () => this.setMode(m.mode), '', centerModeBtnClass.plus(centerIconBtnClass));
      b.innerHTML = `<svg viewBox="0 0 24 24" width="1.15em" height="1.15em">${m.icon}</svg><span>${m.label}</span>`;
      this.modeButtons.set(m.mode, b);
      return b;
    }));
    const cornerRow = panel('center-corner-modes', centerModeRowClass, CORNER_MODES.map(m => {
      const b = button(`center-mode-${m.mode}`, '', m.title, () => this.setMode(m.mode), '', centerModeBtnClass.plus(centerIconBtnClass));
      b.innerHTML = `<svg viewBox="0 0 24 24" width="1.15em" height="1.15em">${m.icon}</svg><span>${m.label}</span>`;
      this.modeButtons.set(m.mode, b);
      return b;
    }));
    const inspectRow = panel('center-inspect-modes', centerInspectRowClass, INSPECT_MODES.map(m => {
      const b = button(`center-mode-${m.mode}`, m.label, m.title, () => this.setMode(m.mode), '', centerModeBtnClass);
      this.modeButtons.set(m.mode, b);
      return b;
    }));

    this.catRows.set('center', centerRow);
    this.catRows.set('edge', edgeRow);
    this.catRows.set('corner', cornerRow);
    this.catRows.set('inspect', inspectRow);
    this.modeRows = [centerRow, edgeRow, cornerRow, inspectRow];
    const modeGrid = panel('', centerModeGridClass, [catRow, centerRow, edgeRow, cornerRow, inspectRow]);

    this.tipLabelEl = element('span', '', centerTipLabelClass, 'Probe / Tip \u00d8');
    this.tipRow = panel('', centerTipRowClass, [this.tipLabelEl, this.tipHost]);
    this.zPresetsRow = panel('center-z-presets', centerZPresetsClass, []);

    this.recordBtn = button('center-record', 'Record Point', 'Record current XY position', () => this.recordPoint(), '', btnPrimaryClass.plus(measureRecordBtnClass));
    this.clearBtn = button('center-clear', 'Clear', 'Clear all recorded points', () => this.clearPoints(), '', measureClearBtnClass);
    this.captureRow = panel('', measureCaptureRowClass, [this.recordBtn, this.clearBtn]);

    this.zeroBtn = button('center-zero', iconText(Icon.delete, 'Set X0 Y0'), 'Set measured feature as work zero', () => this.setFeatureZero(), '', measureZeroBtnClass);
    this.goBtn = button('center-go', iconText(Icon.gotoZero, 'Go Center'), 'Move to the measured feature at current Z', () => this.goToFeature(), '', centerGoBtnClass);
    this.actionsRow = panel('center-actions', measureActionsRowClass, [this.zeroBtn, this.goBtn]);

    this.setup.replaceChildren(modeGrid, this.tipRow, this.zPresetsRow, this.captureRow, this.resultEl, this.listEl, this.actionsRow, this.setupOrigin.el);
    this.syncProbeTipDiameter();
    this.renderAll();
  }

  /**
   * Auto-initializes and re-syncs Probe / Tip Ø from the configured touch probe's `diameterMm`
   * ([R173], [R283]), while preserving manual overrides until the probe tool's `diameterMm` changes.
   */
  syncProbeTipDiameter(): boolean {
    const probe = getProbeTool();
    const probeDia = probe ? (probe.diameterMm ?? effectiveToolParams(probe.number).diameterMm) : undefined;
    if (probeDia == undefined || !(probeDia > 0)) return false;
    const probeChanged = this.stored.centerTipDiaProbe == undefined
        || Math.abs(this.stored.centerTipDiaProbe - probeDia) > 1e-6;
    if (!probeChanged && this.stored.centerTipDiaManual) {
      return false;
    }
    const cur = this.stored.centerTipDia;
    const needsUpdate = cur == undefined || Math.abs(cur - probeDia) > 1e-6 || probeChanged || this.stored.centerTipDiaManual;
    if (!needsUpdate) return false;
    this.stored.centerTipDia = probeDia;
    this.stored.centerTipDiaProbe = probeDia;
    this.stored.centerTipDiaManual = false;
    this.save();
    return true;
  }

  private get mode(): CenterMode {
    const m = this.stored.centerMode;
    return m && ALL_CENTER_MODES.includes(m) ? m : 'id';
  }

  private get tipDiaMm(): number {
    return typeof this.stored.centerTipDia == 'number' && this.stored.centerTipDia >= 0
      ? this.stored.centerTipDia
      : DEFAULT_TIP_DIA_MM;
  }

  private get zOffsetMm(): number {
    return typeof this.stored.centerZOffset == 'number' && this.stored.centerZOffset >= 0
      ? this.stored.centerZOffset
      : 0;
  }

  private setMode(mode: CenterMode) {
    this.stored.centerMode = mode;
    this.stored.centerSetupOrigin = false;
    this.lastModeByCategory.set(categoryOf(mode), mode);
    this.hint = '';
    this.save();
    this.renderAll();
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    this.canvas.style.display = visible ? '' : 'none';
    this.setup.style.display = visible ? '' : 'none';
    if (visible) {
      this.syncProbeTipDiameter();
      this.renderAll();
    }
  }

  /** Re-render controls and canvas (e.g. when units or theme change). */
  refresh() {
    this.syncProbeTipDiameter();
    this.renderAll();
  }

  /** Machine state or position changed. */
  refreshLive() {
    if (!this.visible) {
      return;
    }
    this.renderAll();
  }

  private fit(): CenterFitResult {
    return fitCenter(this.points, this.tipDiaMm, this.mode);
  }

  private recordPoint() {
    if (this.mode == 'z-surface') return;
    const pos = currentWorkXYZ();
    if (this.points.some(p => Math.hypot(p.x - pos.x, p.y - pos.y) < DUPLICATE_TOL_MM)) {
      this.hint = 'Same point as an existing touch — move to a new edge first.';
      this.renderAll();
      return;
    }
    if ((this.mode == 'inside' || this.mode == 'outside') && this.points.length >= 4) {
      this.hint = '4 walls already recorded — delete a point or tap Clear to start over.';
      this.renderAll();
      return;
    }
    if ((isCornerMode(this.mode) || this.mode == 'distance') && this.points.length >= 2) {
      this.hint = '2 points already recorded — delete a point or tap Clear to re-measure.';
      this.renderAll();
      return;
    }
    this.hint = '';
    this.points.push({x: pos.x, y: pos.y});
    this.renderAll();
  }

  private removePoint(index: number) {
    this.hint = '';
    this.points.splice(index, 1);
    this.renderAll();
  }

  private clearPoints() {
    this.hint = '';
    this.points = [];
    this.renderAll();
  }

  private setFeatureZero() {
    const res = this.fit();
    if (currentState.name != 'Idle') return;
    const cur = currentWorkXYZ();
    if (res.kind == 'z-surface') {
      setWorkPosition(`Z${fmtGcode(this.zOffsetMm)}`).then(() => recordWorkZeroProbed(['Z']), () => {});
    } else if (res.kind == 'circle' || res.kind == 'rect') {
      setWorkPosition(`X${fmtGcode(cur.x - res.cx)} Y${fmtGcode(cur.y - res.cy)}`).then(() => recordWorkZeroProbed(['X', 'Y']), () => {});
      this.points = this.points.map(p => ({x: p.x - res.cx, y: p.y - res.cy}));
      this.renderAll();
    } else if (res.kind == 'corner') {
      setWorkPosition(`X${fmtGcode(cur.x - res.cornerX)} Y${fmtGcode(cur.y - res.cornerY)}`).then(() => recordWorkZeroProbed(['X', 'Y']), () => {});
      this.points = this.points.map(p => ({x: p.x - res.cornerX, y: p.y - res.cornerY}));
      this.renderAll();
    } else if (res.kind == 'planes') {
      if (res.pair.axis == 'x') {
        setWorkPosition(`X${fmtGcode(cur.x - res.pair.center)}`).then(() => recordWorkZeroProbed(['X']), () => {});
        this.points = this.points.map(p => ({x: p.x - res.pair.center, y: p.y}));
      } else {
        setWorkPosition(`Y${fmtGcode(cur.y - res.pair.center)}`).then(() => recordWorkZeroProbed(['Y']), () => {});
        this.points = this.points.map(p => ({x: p.x, y: p.y - res.pair.center}));
      }
      this.renderAll();
    } else if (res.kind == 'edge') {
      if (res.axis == 'x') {
        setWorkPosition(`X${fmtGcode(cur.x - res.position)}`).then(() => recordWorkZeroProbed(['X']), () => {});
        this.points = this.points.map(p => ({x: p.x - res.position, y: p.y}));
      } else {
        setWorkPosition(`Y${fmtGcode(cur.y - res.position)}`).then(() => recordWorkZeroProbed(['Y']), () => {});
        this.points = this.points.map(p => ({x: p.x, y: p.y - res.position}));
      }
      this.renderAll();
    }
  }

  private goToFeature() {
    const res = this.fit();
    if (currentState.name != 'Idle') return;
    const u = unitSuffix();
    if (res.kind == 'circle' || res.kind == 'rect') {
      const label = `X${fmtCoord(res.cx)} Y${fmtCoord(res.cy)} ${u}`;
      new ConfirmDialog(
        `Move XY to center (${label}) at current Z? Make sure the tool is clear.`,
        () => {
          sendCommandAndGetStatus(`G90 G0 X${fmtGcode(res.cx)} Y${fmtGcode(res.cy)}`);
        },
      );
    } else if (res.kind == 'corner') {
      const label = `X${fmtCoord(res.cornerX)} Y${fmtCoord(res.cornerY)} ${u}`;
      new ConfirmDialog(
        `Move XY to corner (${label}) at current Z? Make sure the tool is clear.`,
        () => {
          sendCommandAndGetStatus(`G90 G0 X${fmtGcode(res.cornerX)} Y${fmtGcode(res.cornerY)}`);
        },
      );
    } else if (res.kind == 'planes') {
      const isX = res.pair.axis == 'x';
      const targetMm = res.pair.center;
      const axisU = isX ? 'X' : 'Y';
      const label = `${axisU}${fmtCoord(targetMm)} ${u}`;
      new ConfirmDialog(
        `Move ${axisU} to center (${label}) at current Z? Make sure the tool is clear.`,
        () => {
          sendCommandAndGetStatus(`G90 G0 ${axisU}${fmtGcode(targetMm)}`);
        },
      );
    } else if (res.kind == 'edge') {
      const isX = res.axis == 'x';
      const targetMm = res.position;
      const axisU = isX ? 'X' : 'Y';
      const label = `${axisU}${fmtCoord(targetMm)} ${u}`;
      new ConfirmDialog(
        `Move ${axisU} to edge (${label}) at current Z? Make sure the tool is clear.`,
        () => {
          sendCommandAndGetStatus(`G90 G0 ${axisU}${fmtGcode(targetMm)}`);
        },
      );
    }
  }

  private get setupMode(): boolean {
    return this.stored.centerSetupOrigin === true;
  }

  private renderAll() {
    if (this.renderSetupMode()) return;
    const res = this.fit();
    const idle = currentState.name == 'Idle';
    const isZ = this.mode == 'z-surface';
    const cat = categoryOf(this.mode);

    this.catButtons.forEach((b, c) => setToggled(b, c == cat));
    this.catRows.forEach((row, c) => {
      row.style.display = c == cat ? '' : 'none';
    });
    this.modeButtons.forEach((b, m) => setToggled(b, m == this.mode));

    // Parameter row: Gauge/Block Z in Z-surface mode, Probe/Tip Ø in XY modes (hidden in Angle)
    this.tipRow.style.display = this.mode == 'angle' ? 'none' : '';
    this.zPresetsRow.style.display = isZ ? '' : 'none';
    this.captureRow.style.display = isZ ? 'none' : '';
    this.listEl.style.display = isZ ? 'none' : '';

    if (isZ) {
      this.tipLabelEl.textContent = 'Gauge / Block Z';
      const zText = `${fmtCoord(this.zOffsetMm)} ${unitSuffix()}`;
      const zRaw = fmtCoord(this.zOffsetMm);
      const zBtn = numberButton('center-z-offset', zText, NumpadType.FLOAT, () => zRaw, v => {
        this.stored.centerZOffset = Math.max(0, currentToMm(v));
        this.save();
        this.renderAll();
      }, centerTipBtnClass);
      this.tipHost.replaceChildren(zBtn);

      const presets: {label: string; mm: number}[] = isMmMode()
        ? [{label: '0 (Direct)', mm: 0}, {label: '0.10 mm', mm: 0.1}, {label: '25.4 mm (1")', mm: 25.4}]
        : [{label: '0 (Direct)', mm: 0}, {label: '0.004"', mm: 0.1016}, {label: '1.000"', mm: 25.4}];
      this.zPresetsRow.replaceChildren(...presets.map(p => {
        const b = button('', p.label, `Set Gauge Z to ${p.label}`, () => {
          this.stored.centerZOffset = p.mm;
          this.save();
          this.renderAll();
        }, '', centerPresetBtnClass);
        setToggled(b, Math.abs(this.zOffsetMm - p.mm) < 1e-3);
        return b;
      }));
    } else {
      this.renderTipDiameterButton();
    }

    const canZero =
      res.kind == 'z-surface' ||
      (res.kind == 'circle' && !res.provisional) ||
      res.kind == 'planes' ||
      res.kind == 'rect' ||
      res.kind == 'edge' ||
      res.kind == 'corner';
    const canGo =
      res.kind == 'circle' ||
      res.kind == 'planes' ||
      res.kind == 'rect' ||
      res.kind == 'edge' ||
      res.kind == 'corner';

    if (isZ) {
      this.zeroBtn.replaceChildren(...iconText(Icon.delete, 'Set Z0'));
      this.goBtn.replaceChildren(...iconText(Icon.gotoZero, 'Go'));
    } else if (res.kind == 'edge') {
      const axisU = res.axis.toUpperCase();
      this.zeroBtn.replaceChildren(...iconText(Icon.delete, `Set ${axisU}0`));
      this.goBtn.replaceChildren(...iconText(Icon.gotoZero, `Go ${axisU} Edge`));
    } else if (res.kind == 'planes') {
      const axisU = res.pair.axis.toUpperCase();
      this.zeroBtn.replaceChildren(...iconText(Icon.delete, `Set ${axisU}0`));
      this.goBtn.replaceChildren(...iconText(Icon.gotoZero, `Go ${axisU}`));
    } else if (res.kind == 'corner' || isCornerMode(this.mode)) {
      this.zeroBtn.replaceChildren(...iconText(Icon.delete, 'Set X0 Y0'));
      this.goBtn.replaceChildren(...iconText(Icon.gotoZero, 'Go Corner'));
    } else if (isEdgeMode(this.mode)) {
      const axisU = this.mode == 'edge-x+' || this.mode == 'edge-x-' ? 'X' : 'Y';
      this.zeroBtn.replaceChildren(...iconText(Icon.delete, `Set ${axisU}0`));
      this.goBtn.replaceChildren(...iconText(Icon.gotoZero, `Go ${axisU} Edge`));
    } else {
      this.zeroBtn.replaceChildren(...iconText(Icon.delete, 'Set X0 Y0'));
      this.goBtn.replaceChildren(...iconText(Icon.gotoZero, 'Go Center'));
    }

    this.clearBtn.disabled = this.points.length == 0;
    this.zeroBtn.disabled = !canZero || !idle;
    this.goBtn.disabled = !canGo || !idle;

    this.renderResult(res);
    this.renderPointsList(res);
    if (this.visible) {
      this.draw(res);
    }
  }

  private renderResult(res: CenterFitResult) {
    const rows: HTMLElement[] = [];
    const u = unitSuffix();
    if (res.kind == 'z-surface') {
      const z = currentWorkXYZ().z;
      rows.push(
        this.kvRow('Current Z', `${fmtCoord(z)} ${u}`),
        this.kvRow('Set Z0 sends', `Z = ${fmtCoord(this.zOffsetMm)} ${u}`),
        element('div', '', centerSubNoteClass, 'Touch tool to top of stock (or gauge block) and tap Set Z0.'),
      );
    } else if (res.kind == 'need-points') {
      if (res.mode == 'distance' && this.points.length == 1) {
        const live = currentWorkXYZ();
        const p0 = this.points[0];
        const dx = live.x - p0.x, dy = live.y - p0.y;
        const dist = Math.hypot(dx, dy);
        const ang = Math.atan2(dy, dx) * (180 / Math.PI);
        rows.push(
          this.kvRow('Live Dist', `${fmtCoord(dist)} ${u}  (${ang.toFixed(1)}\u00b0)`),
          this.kvRow('\u0394X / \u0394Y', `${dx >= 0 ? '+' : ''}${fmtCoord(dx)}   ${dy >= 0 ? '+' : ''}${fmtCoord(dy)}`),
          element('div', '', centerSubNoteClass, 'Move to P2 and tap Record Point to lock measurement.'),
        );
      } else {
        const remaining = res.needed - res.count;
        const desc = res.mode == 'id'
          ? `Touch ${remaining} more point${remaining == 1 ? '' : 's'} on the inside bore wall.`
          : res.mode == 'od'
          ? `Touch ${remaining} more point${remaining == 1 ? '' : 's'} around the outside boss.`
          : res.mode == 'inside'
          ? `Touch ${remaining} more opposing inner wall${remaining == 1 ? '' : 's'} (or 4 for XY).`
          : res.mode == 'outside'
          ? `Touch ${remaining} more opposing outer wall${remaining == 1 ? '' : 's'} (or 4 for XY).`
          : res.mode == 'edge-x+'
          ? 'Touch wall moving +X (material on right) and tap Record Point.'
          : res.mode == 'edge-x-'
          ? 'Touch wall moving \u2212X (material on left) and tap Record Point.'
          : res.mode == 'edge-y+'
          ? 'Touch wall moving +Y (material in back) and tap Record Point.'
          : res.mode == 'edge-y-'
          ? 'Touch wall moving \u2212Y (material in front) and tap Record Point.'
          : isCornerMode(res.mode)
          ? `Touch ${remaining} more wall${remaining == 1 ? '' : 's'} (1 X wall & 1 Y wall, any order).`
          : res.mode == 'angle'
          ? `Touch ${remaining} more point${remaining == 1 ? '' : 's'} along the edge or vise jaw.`
          : 'Touch P1 and tap Record Point (live caliper updates as you move).';
        rows.push(element('div', '', measureHintClass, desc));
      }
    } else if (res.kind == 'collinear') {
      rows.push(element('div', '', measureWarnClass, 'Points are nearly collinear — spread touches around the circle.'));
    } else if (res.kind == 'corner') {
      rows.push(
        this.kvRow('Corner', `X ${fmtCoord(res.cornerX)}   Y ${fmtCoord(res.cornerY)}`),
        this.kvRow('Tip Offset', `${res.sx > 0 ? '+' : '\u2212'}X  ${res.sy > 0 ? '+' : '\u2212'}Y  (${fmtCoord(this.tipDiaMm / 2)} ${u})`),
      );
      if (res.ambiguous) {
        rows.push(element('div', '', measureWarnClass, 'Touches look on the same side — make sure P1 & P2 touch one X wall and one Y wall.'));
      }
    } else if (res.kind == 'angle') {
      const refU = res.refAxis.toUpperCase();
      const skewStr = `${res.skewDeg >= 0 ? '+' : ''}${res.skewDeg.toFixed(3)}\u00b0 from ${refU}`;
      const runoutStr = isMmMode()
        ? `${res.runoutPer100.toFixed(3)} mm / 100 mm`
        : `${(res.runoutPer100 / 100).toFixed(4)} in / in`;
      rows.push(
        this.kvRow('Skew', skewStr),
        this.kvRow('Runout', runoutStr),
        this.kvRow('Angle / Span', `${res.angleDeg.toFixed(2)}\u00b0  (${fmtCoord(res.span)} ${u})`),
      );
      if (this.points.length >= 3) {
        rows.push(this.kvRow('Straightness', `\u00b1${fmtErr(res.maxDeviation)} ${u}`));
      }
    } else if (res.kind == 'distance') {
      rows.push(
        this.kvRow('Distance', `${fmtCoord(res.dist)} ${u}  (${res.angleDeg.toFixed(1)}\u00b0)`),
        this.kvRow('\u0394X / \u0394Y', `${res.dx >= 0 ? '+' : ''}${fmtCoord(res.dx)}   ${res.dy >= 0 ? '+' : ''}${fmtCoord(res.dy)}`),
      );
      if (this.tipDiaMm > 0) {
        rows.push(this.kvRow('ID / OD Span', `${fmtCoord(res.idSpan)} / ${fmtCoord(res.odSpan)} ${u}`));
      }
    } else if (res.kind == 'edge') {
      const axisU = res.axis.toUpperCase();
      const signStr = res.materialSign > 0 ? '+' : '\u2212';
      rows.push(
        this.kvRow(`Edge ${axisU}`, `${axisU} ${fmtCoord(res.position)} ${u}`),
        this.kvRow('Tip Offset', `${signStr}${fmtCoord(this.tipDiaMm / 2)} ${u}`),
      );
      if (this.points.length >= 2) {
        const spEl = this.kvRow('Spread', `${fmtErr(res.spread)} ${u} (${this.points.length} pts)`);
        if (res.spread > 0.05) {
          spEl.classList.add(centerErrTextClass.name);
        } else if (res.spread > 0.02) {
          spEl.classList.add(centerWarnTextClass.name);
        } else {
          spEl.classList.add(measureOkTextClass.name);
        }
        rows.push(spEl);
      } else {
        rows.push(element('div', '', centerSubNoteClass, 'Optional: record more points along the edge to average & check skew.'));
      }
    } else if (res.kind == 'planes') {
      const isX = res.pair.axis == 'x';
      const axisU = isX ? 'X' : 'Y';
      const label = res.mode == 'inside' ? `Inside ${axisU}` : `Outside ${axisU}`;
      rows.push(
        this.kvRow(`${axisU} Center`, `${axisU} ${fmtCoord(res.pair.center)} ${u}`),
        this.kvRow(label, `${fmtCoord(res.pair.featureWidth)} ${u}`),
      );
      if (res.pair.tipTooLarge) {
        rows.push(element('div', '', measureWarnClass, 'Touch span is smaller than Tip \u00d8.'));
      } else if (res.warning == 'same-axis') {
        rows.push(element('div', '', measureWarnClass, `P3 & P4 are also on ${axisU} — touch the ${isX ? 'Y' : 'X'} walls for 2D center.`));
      } else {
        rows.push(element('div', '', centerSubNoteClass, `Optional: touch 2 ${isX ? 'Y' : 'X'} walls to also find ${isX ? 'Y' : 'X'} center.`));
      }
    } else if (res.kind == 'rect') {
      const label = res.mode == 'inside' ? 'Pocket' : 'Block';
      rows.push(
        this.kvRow('Center', `X ${fmtCoord(res.cx)}   Y ${fmtCoord(res.cy)}`),
        this.kvRow(label, `${fmtCoord(res.widthX)} \u00d7 ${fmtCoord(res.widthY)} ${u}`),
      );
      if (res.tipTooLarge) {
        rows.push(element('div', '', measureWarnClass, 'Touch span is smaller than Tip \u00d8.'));
      }
    } else {
      const diaLabel = res.mode == 'id' ? 'ID \u00d8' : 'OD \u00d8';
      if (res.provisional) {
        rows.push(
          this.kvRow('Provisional', `X ${fmtCoord(res.cx)}   Y ${fmtCoord(res.cy)}`),
          this.kvRow(diaLabel, `~${fmtCoord(res.featureDiameter)} ${u}`),
          element('div', '', centerSubNoteClass, 'Assumes P1 & P2 are opposite. Go Center, then touch 2 more points 90\u00b0 away.'),
        );
        if (this.hint) rows.push(element('div', '', measureWarnClass, this.hint));
        this.resultEl.replaceChildren(...rows);
        return;
      }
      rows.push(
        this.kvRow('Center', `X ${fmtCoord(res.cx)}   Y ${fmtCoord(res.cy)}`),
        this.kvRow(diaLabel, `${fmtCoord(res.featureDiameter)} ${u}  (${Math.round(res.arcSpanDeg)}\u00b0)`),
      );
      if (this.points.length >= 4) {
        const errEl = this.kvRow('Fit Error', `max ${fmtErr(res.maxError)} · rms ${fmtErr(res.rmsError)} ${u}`);
        if (res.maxError > 0.05) {
          errEl.classList.add(centerErrTextClass.name);
        } else if (res.maxError > 0.02) {
          errEl.classList.add(centerWarnTextClass.name);
        } else {
          errEl.classList.add(measureOkTextClass.name);
        }
        rows.push(errEl);
      } else {
        rows.push(element('div', '', centerSubNoteClass, 'Exact 3-pt circle — add a 4th touch to check fit error.'));
      }
      if (res.tipTooLarge) {
        rows.push(element('div', '', measureWarnClass, 'Fitted radius is smaller than Tip radius.'));
      } else if (res.narrowArc) {
        rows.push(element('div', '', measureWarnClass, `Narrow arc (${Math.round(res.arcSpanDeg)}\u00b0) — spread touches wider.`));
      }
    }
    if (this.hint) {
      rows.push(element('div', '', measureWarnClass, this.hint));
    }
    this.resultEl.replaceChildren(...rows);
  }

  private kvRow(key: string, val: string): HTMLElement {
    return panel('', measureKvRowClass, [
      element('span', '', measureKvKeyClass, key),
      element('span', '', measureKvValClass, val),
    ]);
  }

  private renderPointsList(res: CenterFitResult) {
    if (this.mode == 'z-surface') {
      this.listEl.replaceChildren();
      return;
    }
    const items = this.points.map((pt, i) => {
      const isWorst = res.kind == 'circle' && this.points.length >= 4 && i == res.worstIndex && res.maxError > 0.02;
      let errText = '';
      if (res.kind == 'circle' && this.points.length >= 4) {
        errText = `${res.residuals[i] >= 0 ? '+' : ''}${fmtErr(res.residuals[i])}`;
      } else if (res.kind == 'edge' && this.points.length >= 2) {
        errText = `${res.residuals[i] >= 0 ? '+' : ''}${fmtErr(res.residuals[i])}`;
      }
      const del = button(`center-del-${i}`, '\u00d7', `Remove point P${i + 1}`, () => this.removePoint(i), '', centerDelBtnClass);
      const row = panel('', centerPointRowClass, [
        element('span', '', centerPointIdxClass, `P${i + 1}`),
        element('span', '', centerPointCoordClass, `X ${fmtCoord(pt.x)}`),
        element('span', '', centerPointCoordClass, `Y ${fmtCoord(pt.y)}`),
        element('span', '', centerPointErrClass, errText),
        del,
      ]);
      if (isWorst) {
        row.classList.add(centerPointWorstClass.name);
      }
      return row;
    });
    this.listEl.replaceChildren(...items);
  }

  private renderTipDiameterButton() {
    this.tipLabelEl.textContent = 'Probe / Tip \u00d8';
    const tipText = `${fmtCoord(this.tipDiaMm)} ${unitSuffix()}`;
    const tipRaw = fmtCoord(this.tipDiaMm);
    const tipBtn = numberButton('center-tip', tipText, NumpadType.FLOAT, () => tipRaw, v => {
      const next = Math.max(0, currentToMm(v));
      this.stored.centerTipDia = next;
      const probe = getProbeTool();
      const probeDia = probe ? (probe.diameterMm ?? effectiveToolParams(probe.number).diameterMm) : undefined;
      this.stored.centerTipDiaProbe = probeDia;
      this.stored.centerTipDiaManual = probeDia != undefined && Math.abs(next - probeDia) > 1e-6;
      this.save();
      this.renderAll();
    }, centerTipBtnClass);
    this.tipHost.replaceChildren(tipBtn);
  }

  /** Shows the `Setup` category instead of the XY/Z modes; false when another category is active. */
  private renderSetupMode(): boolean {
    const on = this.setupMode;
    setToggled(this.setupCatBtn, on);
    this.setup.style.gridTemplateRows = on ? 'auto auto minmax(0, 1fr)' : '';
    for (const el of [this.zPresetsRow, this.captureRow, this.resultEl, this.listEl, this.actionsRow]) {
      if (on) el.style.display = 'none';
      else if (el.style.display == 'none' && (el == this.resultEl || el == this.actionsRow)) el.style.display = '';
    }
    this.setupOrigin.setVisible(on && this.visible);
    if (!on) return false;
    this.catButtons.forEach(b => setToggled(b, false));
    this.modeRows.forEach(r => { r.style.display = 'none'; });
    this.tipRow.style.display = '';
    this.renderTipDiameterButton();
    this.setupOrigin.render();
    return true;
  }

  /** Draws the schematic (when 0 pts), XZ side view (Z mode), or live 2D physical geometry. */
  draw(res: CenterFitResult = this.fit()) {
    const canvas = this.canvas;
    const holder = canvas.parentElement;
    if (!holder) return;
    const dpr = window.devicePixelRatio || 1;
    const w = holder.clientWidth, h = holder.clientHeight;
    if (w == 0 || h == 0) return;
    if (canvas.width != Math.round(w * dpr) || canvas.height != Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const bg = cssVar('--viewer-bg') || '#1e2227';
    const text = cssVar('--text') || '#e8e8e8';
    const muted = cssVar('--muted') || '#8d97a1';
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    if (this.setupMode) {
      this.setupOrigin.draw(ctx, w, h, rem, text, muted);
      return;
    }

    if (this.mode == 'z-surface') {
      this.drawZSurfaceView(ctx, w, h, rem, text);
      return;
    }

    if (this.points.length == 0) {
      this.drawSchematic(ctx, w, h, rem, text, muted);
      return;
    }

    const wPts = this.points;
    const liveXYZ = currentWorkXYZ();
    const liveW: CenterPoint = {x: liveXYZ.x, y: liveXYZ.y};
    const tipR = this.tipDiaMm / 2;
    const xs: number[] = [];
    const ys: number[] = [];
    const addCircleBounds = (cx: number, cy: number, r: number) => {
      xs.push(cx - r, cx + r);
      ys.push(cy - r, cy + r);
    };

    for (const p of wPts) {
      addCircleBounds(p.x, p.y, Math.max(tipR, 0.5));
    }
    addCircleBounds(liveW.x, liveW.y, Math.max(tipR, 0.5));

    if (res.kind == 'circle') {
      const br = Math.max(res.wallRadius, res.centerRadius + tipR);
      addCircleBounds(res.cx, res.cy, br);
    } else if (res.kind == 'planes') {
      if (res.pair.axis == 'x') {
        xs.push(res.pair.wallLo, res.pair.wallHi);
      } else {
        ys.push(res.pair.wallLo, res.pair.wallHi);
      }
    } else if (res.kind == 'rect') {
      xs.push(res.xMin, res.xMax);
      ys.push(res.yMin, res.yMax);
    } else if (res.kind == 'edge') {
      const pad = Math.max(this.tipDiaMm * 2.5, 4);
      if (res.axis == 'x') {
        xs.push(res.position - pad, res.position + pad);
      } else {
        ys.push(res.position - pad, res.position + pad);
      }
    } else if (res.kind == 'corner') {
      const pad = Math.max(this.tipDiaMm * 2.5, 4);
      xs.push(res.cornerX - pad, res.cornerX + pad);
      ys.push(res.cornerY - pad, res.cornerY + pad);
    }

    let x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const span = Math.max(x1 - x0, y1 - y0, Math.max(this.tipDiaMm * 4, 4));
    if (x1 - x0 < span * 0.25) {
      const mid = (x0 + x1) / 2;
      x0 = mid - span * 0.35;
      x1 = mid + span * 0.35;
    }
    if (y1 - y0 < span * 0.25) {
      const mid = (y0 + y1) / 2;
      y0 = mid - span * 0.35;
      y1 = mid + span * 0.35;
    }
    if (Math.hypot(Math.max(x0, Math.min(0, x1)), Math.max(y0, Math.min(0, y1))) < span * 0.5) {
      x0 = Math.min(x0, 0); x1 = Math.max(x1, 0);
      y0 = Math.min(y0, 0); y1 = Math.max(y1, 0);
    }

    const margin = 4.8 * rem;
    const scale = Math.min((w - 2 * margin) / Math.max(x1 - x0, 1e-3), (h - 2 * margin) / Math.max(y1 - y0, 1e-3));
    const ox = w / 2 - (x0 + x1) / 2 * scale;
    const oy = h / 2 + (y0 + y1) / 2 * scale;
    const X = (x: number) => ox + x * scale;
    const Y = (y: number) => oy - y * scale;
    const tipPx = tipR > 0 ? Math.max(5, tipR * scale) : 6;

    // 1. Render physical part geometry
    if (res.kind == 'circle') {
      const cxPx = X(res.cx), cyPx = Y(res.cy);
      const wallPx = res.wallRadius * scale;
      if (res.mode == 'id') {
        this.fillMaterialWithHole(ctx, w, h, () => {
          ctx.arc(cxPx, cyPx, wallPx, 0, 2 * Math.PI);
        });
      } else {
        ctx.beginPath();
        ctx.arc(cxPx, cyPx, wallPx, 0, 2 * Math.PI);
        ctx.fillStyle = MATERIAL_FILL;
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(cxPx, cyPx, wallPx, 0, 2 * Math.PI);
      ctx.strokeStyle = WALL_STROKE;
      ctx.lineWidth = 2.5;
      if (res.provisional) ctx.setLineDash([8, 6]);
      ctx.stroke();
      ctx.setLineDash([]);

      if (tipR > 0) {
        ctx.setLineDash([5, 5]);
        ctx.beginPath();
        ctx.arc(cxPx, cyPx, res.centerRadius * scale, 0, 2 * Math.PI);
        ctx.strokeStyle = muted;
        ctx.lineWidth = 1.25;
        ctx.stroke();
        ctx.setLineDash([]);
      }
      this.drawCenterCross(ctx, cxPx, cyPx, rem, `${res.provisional ? '~' : ''}${res.mode.toUpperCase()} \u00d8 ${fmtCoord(res.featureDiameter)}`);
    } else if (res.kind == 'corner') {
      const cxPx = X(res.cornerX), cyPx = Y(res.cornerY);
      const rx = res.sx > 0 ? cxPx : 0;
      const rw = res.sx > 0 ? Math.max(0, w - cxPx) : Math.max(0, cxPx);
      // +Y is UP on screen (smaller screen Y)
      const ry = res.sy > 0 ? 0 : cyPx;
      const rh = res.sy > 0 ? Math.max(0, cyPx) : Math.max(0, h - cyPx);
      ctx.fillStyle = MATERIAL_FILL;
      ctx.fillRect(rx, ry, rw, rh);

      ctx.strokeStyle = WALL_STROKE;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      // Vertical wall along cornerX extending in sy direction
      ctx.moveTo(cxPx, cyPx);
      ctx.lineTo(cxPx, res.sy > 0 ? 0 : h);
      // Horizontal wall along cornerY extending in sx direction
      ctx.moveTo(cxPx, cyPx);
      ctx.lineTo(res.sx > 0 ? w : 0, cyPx);
      ctx.stroke();

      this.drawCenterCross(ctx, cxPx, cyPx, rem, `(${fmtCoord(res.cornerX)}, ${fmtCoord(res.cornerY)})`);
    } else if (res.kind == 'edge') {
      ctx.fillStyle = MATERIAL_FILL;
      if (res.axis == 'x') {
        const xEdge = X(res.position);
        if (res.materialSign > 0) {
          ctx.fillRect(xEdge, 0, Math.max(0, w - xEdge), h);
        } else {
          ctx.fillRect(0, 0, Math.max(0, xEdge), h);
        }
        ctx.strokeStyle = CENTER_COLOR;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(xEdge, 0); ctx.lineTo(xEdge, h);
        ctx.stroke();
        this.drawDimTag(ctx, xEdge, 2.2 * rem, `Edge X = ${fmtCoord(res.position)} ${unitSuffix()}`, rem, CENTER_COLOR, bg);
      } else {
        const yEdge = Y(res.position);
        if (res.materialSign > 0) {
          ctx.fillRect(0, 0, w, Math.max(0, yEdge));
        } else {
          ctx.fillRect(0, yEdge, w, Math.max(0, h - yEdge));
        }
        ctx.strokeStyle = CENTER_COLOR;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(0, yEdge); ctx.lineTo(w, yEdge);
        ctx.stroke();
        this.drawDimTag(ctx, w / 2, yEdge - 1.2 * rem, `Edge Y = ${fmtCoord(res.position)} ${unitSuffix()}`, rem, CENTER_COLOR, bg);
      }
    } else if (res.kind == 'angle') {
      const cxPx = X(res.ox), cyPx = Y(res.oy);
      const ext = Math.max(w, h);
      // Reference cardinal axis through centroid
      ctx.setLineDash([6, 6]);
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      if (res.refAxis == 'x') {
        ctx.moveTo(0, cyPx); ctx.lineTo(w, cyPx);
      } else {
        ctx.moveTo(cxPx, 0); ctx.lineTo(cxPx, h);
      }
      ctx.stroke();
      ctx.setLineDash([]);

      // Fitted edge line (note screen Y is inverted -> -res.uy)
      ctx.strokeStyle = CENTER_COLOR;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(cxPx - res.ux * ext, cyPx + res.uy * ext);
      ctx.lineTo(cxPx + res.ux * ext, cyPx - res.uy * ext);
      ctx.stroke();

      const tag = `${res.skewDeg >= 0 ? '+' : ''}${res.skewDeg.toFixed(3)}\u00b0 from ${res.refAxis.toUpperCase()}`;
      this.drawDimTag(ctx, w / 2, 2.2 * rem, tag, rem, CENTER_COLOR, bg);
    } else if (res.kind == 'distance') {
      this.drawDistanceOverlay(ctx, X(res.p0.x), Y(res.p0.y), X(res.p1.x), Y(res.p1.y), res.dx, res.dy, res.dist, rem, bg, muted);
    } else if (res.kind == 'need-points' && res.mode == 'distance' && this.points.length == 1) {
      const p0 = wPts[0];
      const dx = liveW.x - p0.x, dy = liveW.y - p0.y;
      this.drawDistanceOverlay(ctx, X(p0.x), Y(p0.y), X(liveW.x), Y(liveW.y), dx, dy, Math.hypot(dx, dy), rem, bg, muted);
    } else if (res.kind == 'planes') {
      const isX = res.pair.axis == 'x';
      const loW = res.pair.wallLo;
      const hiW = res.pair.wallHi;
      const cW = res.pair.center;
      if (isX) {
        const xLo = X(loW), xHi = X(hiW), xC = X(cW);
        ctx.fillStyle = MATERIAL_FILL;
        if (res.mode == 'inside') {
          ctx.fillRect(0, 0, Math.max(0, xLo), h);
          ctx.fillRect(xHi, 0, Math.max(0, w - xHi), h);
        } else {
          ctx.fillRect(xLo, 0, Math.max(0, xHi - xLo), h);
        }
        ctx.strokeStyle = WALL_STROKE;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(xLo, 0); ctx.lineTo(xLo, h);
        ctx.moveTo(xHi, 0); ctx.lineTo(xHi, h);
        ctx.stroke();

        ctx.setLineDash([7, 5]);
        ctx.strokeStyle = CENTER_COLOR;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(xC, 0); ctx.lineTo(xC, h);
        ctx.stroke();
        ctx.setLineDash([]);

        this.drawDimTag(ctx, xC, 2.2 * rem, `X = ${fmtCoord(cW)}  (${fmtCoord(res.pair.featureWidth)} ${unitSuffix()})`, rem, CENTER_COLOR, bg);
      } else {
        const yLo = Y(loW), yHi = Y(hiW), yC = Y(cW);
        const topPx = Math.min(yLo, yHi), botPx = Math.max(yLo, yHi);
        ctx.fillStyle = MATERIAL_FILL;
        if (res.mode == 'inside') {
          ctx.fillRect(0, 0, w, Math.max(0, topPx));
          ctx.fillRect(0, botPx, w, Math.max(0, h - botPx));
        } else {
          ctx.fillRect(0, topPx, w, Math.max(0, botPx - topPx));
        }
        ctx.strokeStyle = WALL_STROKE;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(0, topPx); ctx.lineTo(w, topPx);
        ctx.moveTo(0, botPx); ctx.lineTo(w, botPx);
        ctx.stroke();

        ctx.setLineDash([7, 5]);
        ctx.strokeStyle = CENTER_COLOR;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(0, yC); ctx.lineTo(w, yC);
        ctx.stroke();
        ctx.setLineDash([]);

        this.drawDimTag(ctx, w / 2, yC - 1.4 * rem, `Y = ${fmtCoord(cW)}  (${fmtCoord(res.pair.featureWidth)} ${unitSuffix()})`, rem, CENTER_COLOR, bg);
      }
    } else if (res.kind == 'rect') {
      const leftPx = X(res.xMin);
      const rightPx = X(res.xMax);
      const topPx = Y(res.yMax);
      const botPx = Y(res.yMin);
      const rw = Math.max(0, rightPx - leftPx);
      const rh = Math.max(0, botPx - topPx);
      if (res.mode == 'inside') {
        this.fillMaterialWithHole(ctx, w, h, () => {
          ctx.rect(leftPx, topPx, rw, rh);
        });
      } else {
        ctx.fillStyle = MATERIAL_FILL;
        ctx.fillRect(leftPx, topPx, rw, rh);
      }
      ctx.strokeStyle = WALL_STROKE;
      ctx.lineWidth = 2.5;
      ctx.strokeRect(leftPx, topPx, rw, rh);

      this.drawCenterCross(ctx, X(res.cx), Y(res.cy), rem, `${fmtCoord(res.widthX)} \u00d7 ${fmtCoord(res.widthY)}`);
    }

    // Guide line from last point to live tip while collecting touches
    if (
      (res.kind == 'need-points' && res.mode != 'distance') ||
      (res.kind == 'planes' && this.points.length == 3)
    ) {
      const last = wPts[wPts.length - 1];
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(X(last.x), Y(last.y));
      ctx.lineTo(X(liveW.x), Y(liveW.y));
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 2. Work origin X0 Y0 marker
    ctx.strokeStyle = muted;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(X(0) - 8, Y(0)); ctx.lineTo(X(0) + 8, Y(0));
    ctx.moveTo(X(0), Y(0) - 8); ctx.lineTo(X(0), Y(0) + 8);
    ctx.stroke();
    ctx.fillStyle = muted;
    ctx.font = `${1.45 * rem}px sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('X0 Y0', X(0) + 6, Y(0) + 4);

    // 3. Recorded touch points drawn as actual probe-tip circles
    wPts.forEach((p, i) => {
      const px = X(p.x), py = Y(p.y);
      const isWorst = res.kind == 'circle' && this.points.length >= 4 && i == res.worstIndex && res.maxError > 0.02;
      this.drawTipCircle(ctx, px, py, tipPx, isWorst ? ERR_COLOR : FIT_COLOR, isWorst ? 'rgba(217,74,74,0.32)' : TIP_FILL);
      ctx.fillStyle = isWorst ? WARN_COLOR : text;
      ctx.font = `bold ${1.55 * rem}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(`P${i + 1}`, px, py - tipPx - 4);
    });

    // 4. Live probe tip circle + green crosshair
    const mx = X(liveW.x), my = Y(liveW.y);
    this.drawTipCircle(ctx, mx, my, tipPx, MACHINE_COLOR, LIVE_TIP_FILL, true);
  }

  private drawDistanceOverlay(
    ctx: CanvasRenderingContext2D,
    x0: number, y0: number, x1: number, y1: number,
    dx: number, dy: number, dist: number,
    rem: number, bg: string, muted: string,
  ) {
    // Right-angle ΔX and ΔY dashed legs
    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = muted;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
    ctx.setLineDash([]);

    // Direct distance line
    ctx.strokeStyle = CENTER_COLOR;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();

    const u = unitSuffix();
    this.drawDimTag(ctx, (x0 + x1) / 2, (y0 + y1) / 2 - 0.6 * rem, `D = ${fmtCoord(dist)} ${u}`, rem, CENTER_COLOR, bg);
    ctx.fillStyle = muted;
    ctx.font = `600 ${1.35 * rem}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    if (Math.abs(x1 - x0) > 36) {
      ctx.fillText(`\u0394X ${fmtCoord(Math.abs(dx))}`, (x0 + x1) / 2, y0 + 5);
    }
    if (Math.abs(y1 - y0) > 28) {
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(`\u0394Y ${fmtCoord(Math.abs(dy))}`, x1 + 6, (y0 + y1) / 2);
    }
  }

  /** Draws an XZ side-view diagram for Z Surface touch-off with optional gauge block. */
  private drawZSurfaceView(ctx: CanvasRenderingContext2D, w: number, h: number, rem: number, text: string) {
    const cx = w / 2;
    const stockTop = h * 0.66;
    const stockW = Math.min(w * 0.64, 340);
    const hasBlock = this.zOffsetMm > 1e-4;
    const blockH = hasBlock ? Math.max(24, Math.min(h * 0.18, 56)) : 0;
    const blockW = stockW * 0.44;
    const contactY = stockTop - blockH;

    // Shaded workpiece below Z = 0
    ctx.fillStyle = MATERIAL_FILL;
    ctx.fillRect(cx - stockW / 2, stockTop, stockW, h - stockTop - 2.6 * rem);
    ctx.strokeStyle = WALL_STROKE;
    ctx.lineWidth = 2.5;
    ctx.strokeRect(cx - stockW / 2, stockTop, stockW, h - stockTop - 2.6 * rem);

    // Z = 0 datum dashed line across stock top
    ctx.setLineDash([7, 5]);
    ctx.strokeStyle = CENTER_COLOR;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(w * 0.08, stockTop);
    ctx.lineTo(w * 0.92, stockTop);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = CENTER_COLOR;
    ctx.font = `bold ${1.55 * rem}px sans-serif`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillText('Z = 0 (Workpiece Top)', w * 0.92, stockTop - 5);

    // Optional gauge block / feeler resting on stock top
    if (hasBlock) {
      ctx.fillStyle = GAUGE_FILL;
      ctx.fillRect(cx - blockW / 2, contactY, blockW, blockH);
      ctx.strokeStyle = GAUGE_STROKE;
      ctx.lineWidth = 2;
      ctx.strokeRect(cx - blockW / 2, contactY, blockW, blockH);
      ctx.fillStyle = text;
      ctx.font = `bold ${1.5 * rem}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${fmtCoord(this.zOffsetMm)} ${unitSuffix()}`, cx, contactY + blockH / 2);
    }

    // Spindle / tool cylinder touching contactY from above
    const toolW = Math.min(44, stockW * 0.18);
    const toolTop = Math.max(2.6 * rem, contactY - h * 0.34);
    ctx.fillStyle = LIVE_TIP_FILL;
    ctx.fillRect(cx - toolW / 2, toolTop, toolW, contactY - toolTop);
    ctx.strokeStyle = MACHINE_COLOR;
    ctx.lineWidth = 2.5;
    ctx.strokeRect(cx - toolW / 2, toolTop, toolW, contactY - toolTop);

    // Live Work Z readout near top
    const liveZ = currentWorkXYZ().z;
    ctx.fillStyle = MACHINE_COLOR;
    ctx.font = `bold ${2.1 * rem}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`Work Z: ${fmtCoord(liveZ)} ${unitSuffix()}`, cx, 1.0 * rem);

    const caption = hasBlock
      ? `XZ Side View · Touch gauge block, tap Set Z0 (sets Z = ${fmtCoord(this.zOffsetMm)} ${unitSuffix()})`
      : 'XZ Side View · Touch workpiece top directly, tap Set Z0 (sets Z = 0)';
    ctx.fillStyle = text;
    ctx.font = `600 ${1.45 * rem}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(caption, w / 2, h - 0.8 * rem);
  }

  /** Draws an illustrative schematic when 0 points are recorded so every mode is immediately clear. */
  private drawSchematic(ctx: CanvasRenderingContext2D, w: number, h: number, rem: number, text: string, muted: string) {
    const cx = w / 2;
    const cy = h / 2 - 0.8 * rem;
    const r = Math.min(w, h) * 0.27;
    const tipR = Math.max(9, Math.min(18, r * 0.22));
    const mode = this.mode;

    if (mode == 'id' || mode == 'od') {
      if (mode == 'id') {
        this.fillMaterialWithHole(ctx, w, h, () => {
          ctx.arc(cx, cy, r, 0, 2 * Math.PI);
        });
      } else {
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, 2 * Math.PI);
        ctx.fillStyle = MATERIAL_FILL;
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, 2 * Math.PI);
      ctx.strokeStyle = WALL_STROKE;
      ctx.lineWidth = 2.5;
      ctx.stroke();

      const touchR = mode == 'id' ? r - tipR : r + tipR;
      const angles = [-30, 90, 210];
      angles.forEach((deg, i) => {
        const a = deg * Math.PI / 180;
        const px = cx + touchR * Math.cos(a);
        const py = cy - touchR * Math.sin(a);
        this.drawTipCircle(ctx, px, py, tipR, i == 0 ? MACHINE_COLOR : FIT_COLOR, i == 0 ? LIVE_TIP_FILL : TIP_FILL, i == 0);
        ctx.fillStyle = muted;
        ctx.font = `bold ${1.4 * rem}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(`P${i + 1}`, px, py - tipR - 3);
      });
      this.drawCenterCross(ctx, cx, cy, rem);
    } else if (mode == 'inside') {
      const half = r * 0.85;
      ctx.fillStyle = MATERIAL_FILL;
      ctx.fillRect(0, 0, Math.max(0, cx - half), h);
      ctx.fillRect(cx + half, 0, Math.max(0, w - (cx + half)), h);
      ctx.strokeStyle = WALL_STROKE;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(cx - half, 0); ctx.lineTo(cx - half, h);
      ctx.moveTo(cx + half, 0); ctx.lineTo(cx + half, h);
      ctx.stroke();

      ctx.setLineDash([7, 5]);
      ctx.strokeStyle = CENTER_COLOR;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx, 0); ctx.lineTo(cx, h);
      ctx.stroke();
      ctx.setLineDash([]);

      this.drawTipCircle(ctx, cx - half + tipR, cy, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
      this.drawTipCircle(ctx, cx + half - tipR, cy, tipR, FIT_COLOR, TIP_FILL);
      ctx.fillStyle = muted;
      ctx.font = `bold ${1.4 * rem}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText('P1', cx - half + tipR, cy - tipR - 3);
      ctx.fillText('P2', cx + half - tipR, cy - tipR - 3);
    } else if (mode == 'outside') {
      const half = r * 0.78;
      ctx.fillStyle = MATERIAL_FILL;
      ctx.fillRect(cx - half, 0, half * 2, h);
      ctx.strokeStyle = WALL_STROKE;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(cx - half, 0); ctx.lineTo(cx - half, h);
      ctx.moveTo(cx + half, 0); ctx.lineTo(cx + half, h);
      ctx.stroke();

      ctx.setLineDash([7, 5]);
      ctx.strokeStyle = CENTER_COLOR;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx, 0); ctx.lineTo(cx, h);
      ctx.stroke();
      ctx.setLineDash([]);

      this.drawTipCircle(ctx, cx - half - tipR, cy, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
      this.drawTipCircle(ctx, cx + half + tipR, cy, tipR, FIT_COLOR, TIP_FILL);
      ctx.fillStyle = muted;
      ctx.font = `bold ${1.4 * rem}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText('P1', cx - half - tipR, cy - tipR - 3);
      ctx.fillText('P2', cx + half + tipR, cy - tipR - 3);
    } else if (isCornerMode(mode)) {
      const sx = mode == 'corner-bl' || mode == 'corner-tl' ? 1 : -1;
      const sy = mode == 'corner-bl' || mode == 'corner-br' ? 1 : -1;
      const rx = sx > 0 ? cx : 0;
      const rw = sx > 0 ? Math.max(0, w - cx) : Math.max(0, cx);
      const ry = sy > 0 ? 0 : cy;
      const rh = sy > 0 ? Math.max(0, cy) : Math.max(0, h - cy);
      ctx.fillStyle = MATERIAL_FILL;
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = WALL_STROKE;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(cx, cy); ctx.lineTo(cx, sy > 0 ? 0 : h);
      ctx.moveTo(cx, cy); ctx.lineTo(sx > 0 ? w : 0, cy);
      ctx.stroke();

      const p1x = cx - sx * tipR;
      const p1y = cy - sy * r * 0.7;
      const p2x = cx + sx * r * 0.7;
      const p2y = cy + sy * tipR;
      this.drawTipCircle(ctx, p1x, p1y, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
      this.drawTipCircle(ctx, p2x, p2y, tipR, FIT_COLOR, TIP_FILL);
      this.drawCenterCross(ctx, cx, cy, rem, 'Corner');
    } else if (mode == 'angle') {
      const x0 = cx - r * 1.15, y0 = cy + r * 0.25;
      const x1 = cx + r * 1.15, y1 = cy - r * 0.25;
      ctx.setLineDash([6, 6]);
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x0 - 20, y0); ctx.lineTo(x1 + 20, y0);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.strokeStyle = CENTER_COLOR;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(x0 - 15, y0 + 3); ctx.lineTo(x1 + 15, y1 - 3);
      ctx.stroke();

      this.drawTipCircle(ctx, x0, y0, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
      this.drawTipCircle(ctx, x1, y1, tipR, FIT_COLOR, TIP_FILL);
      ctx.fillStyle = CENTER_COLOR;
      ctx.font = `bold ${1.7 * rem}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText('\u03b8 (skew)', cx + r * 0.35, y0 - 6);
    } else if (mode == 'distance') {
      const x0 = cx - r * 0.9, y0 = cy + r * 0.45;
      const x1 = cx + r * 0.9, y1 = cy - r * 0.45;
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x0, y0); ctx.lineTo(x1, y0); ctx.lineTo(x1, y1);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = CENTER_COLOR;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(x0, y0); ctx.lineTo(x1, y1);
      ctx.stroke();
      this.drawTipCircle(ctx, x0, y0, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
      this.drawTipCircle(ctx, x1, y1, tipR, FIT_COLOR, TIP_FILL);
      ctx.fillStyle = CENTER_COLOR;
      ctx.font = `bold ${1.6 * rem}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText('D', cx, cy - 8);
    } else {
      ctx.fillStyle = MATERIAL_FILL;
      ctx.strokeStyle = CENTER_COLOR;
      ctx.lineWidth = 3;
      if (mode == 'edge-x+') {
        ctx.fillRect(cx, 0, Math.max(0, w - cx), h);
        ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, h); ctx.stroke();
        this.drawTipCircle(ctx, cx - tipR, cy, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
        this.drawApproachArrow(ctx, cx - tipR * 3.4, cy, cx - tipR * 1.4, cy);
      } else if (mode == 'edge-x-') {
        ctx.fillRect(0, 0, Math.max(0, cx), h);
        ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, h); ctx.stroke();
        this.drawTipCircle(ctx, cx + tipR, cy, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
        this.drawApproachArrow(ctx, cx + tipR * 3.4, cy, cx + tipR * 1.4, cy);
      } else if (mode == 'edge-y+') {
        ctx.fillRect(0, 0, w, Math.max(0, cy));
        ctx.beginPath(); ctx.moveTo(0, cy); ctx.lineTo(w, cy); ctx.stroke();
        this.drawTipCircle(ctx, cx, cy + tipR, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
        this.drawApproachArrow(ctx, cx, cy + tipR * 3.4, cx, cy + tipR * 1.4);
      } else {
        ctx.fillRect(0, cy, w, Math.max(0, h - cy));
        ctx.beginPath(); ctx.moveTo(0, cy); ctx.lineTo(w, cy); ctx.stroke();
        this.drawTipCircle(ctx, cx, cy - tipR, tipR, MACHINE_COLOR, LIVE_TIP_FILL, true);
        this.drawApproachArrow(ctx, cx, cy - tipR * 3.4, cx, cy - tipR * 1.4);
      }
    }

    const u = unitSuffix();
    const tipStr = `Tip \u00d8 ${fmtCoord(this.tipDiaMm)} ${u}`;
    const caption = mode == 'id'
      ? `ID Bore · ${tipStr} · Touch 3+ points inside`
      : mode == 'od'
      ? `OD Boss · ${tipStr} · Touch 3+ points outside`
      : mode == 'inside'
      ? `Inside Walls · ${tipStr} · Touch 2 inner walls (4 for XY)`
      : mode == 'outside'
      ? `Outside Walls · ${tipStr} · Touch 2 outer walls (4 for XY)`
      : mode == 'edge-x+'
      ? `Edge X+ · ${tipStr} · Touch moving +X (Edge = X + R)`
      : mode == 'edge-x-'
      ? `Edge X\u2212 · ${tipStr} · Touch moving \u2212X (Edge = X \u2212 R)`
      : mode == 'edge-y+'
      ? `Edge Y+ · ${tipStr} · Touch moving +Y (Edge = Y + R)`
      : mode == 'edge-y-'
      ? `Edge Y\u2212 · ${tipStr} · Touch moving \u2212Y (Edge = Y \u2212 R)`
      : isCornerMode(mode)
      ? `Corner ${mode.slice(-2).toUpperCase()} · ${tipStr} · Touch 1 X wall & 1 Y wall`
      : mode == 'angle'
      ? 'Angle / Tramming · Record 2+ points along an edge or vise jaw'
      : 'Distance Caliper · Record P1 then move (or record P2) to measure';
    ctx.fillStyle = text;
    ctx.font = `600 ${1.55 * rem}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(caption, w / 2, h - 1.0 * rem);
  }

  private drawApproachArrow(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number) {
    const dx = x1 - x0, dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 1) return;
    const ux = dx / len, uy = dy / len;
    ctx.strokeStyle = MACHINE_COLOR;
    ctx.fillStyle = MACHINE_COLOR;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x1 - ux * 9 - uy * 5, y1 - uy * 9 + ux * 5);
    ctx.lineTo(x1 - ux * 9 + uy * 5, y1 - uy * 9 - ux * 5);
    ctx.closePath();
    ctx.fill();
  }

  private fillMaterialWithHole(ctx: CanvasRenderingContext2D, w: number, h: number, drawHole: () => void) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    drawHole();
    ctx.fillStyle = MATERIAL_FILL;
    ctx.fill('evenodd');
    ctx.restore();
  }

  private drawTipCircle(
    ctx: CanvasRenderingContext2D,
    px: number,
    py: number,
    radiusPx: number,
    stroke: string,
    fill: string,
    crosshair = false,
  ) {
    ctx.beginPath();
    ctx.arc(px, py, radiusPx, 0, 2 * Math.PI);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2;
    ctx.stroke();

    if (crosshair) {
      const arm = Math.max(8, radiusPx + 4);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px - arm, py); ctx.lineTo(px + arm, py);
      ctx.moveTo(px, py - arm); ctx.lineTo(px, py + arm);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(px, py, 2.5, 0, 2 * Math.PI);
      ctx.fillStyle = stroke;
      ctx.fill();
    }
  }

  private drawCenterCross(ctx: CanvasRenderingContext2D, cx: number, cy: number, rem: number, label?: string) {
    ctx.strokeStyle = CENTER_COLOR;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(cx - 12, cy); ctx.lineTo(cx + 12, cy);
    ctx.moveTo(cx, cy - 12); ctx.lineTo(cx, cy + 12);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, 3.5, 0, 2 * Math.PI);
    ctx.fillStyle = CENTER_COLOR;
    ctx.fill();
    if (label) {
      ctx.fillStyle = CENTER_COLOR;
      ctx.font = `bold ${1.55 * rem}px sans-serif`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(label, cx + 8, cy - 6);
    }
  }

  private drawDimTag(ctx: CanvasRenderingContext2D, x: number, y: number, text: string, rem: number, color: string, bg: string) {
    ctx.font = `bold ${1.55 * rem}px sans-serif`;
    const tw = ctx.measureText(text).width;
    const padX = 8, padY = 4;
    const rx = Math.max(padX, Math.min(ctx.canvas.clientWidth - tw - padX, x - tw / 2));
    ctx.fillStyle = bg;
    ctx.fillRect(rx - padX, y - 1.55 * rem - padY, tw + padX * 2, 1.55 * rem + padY * 2);
    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(text, rx, y);
  }
}

const centerSetupClass = cssClass("centerSetup", css`
  display: grid;
  grid-template-rows: auto auto auto auto auto minmax(0, 1fr) auto;
  gap: 7px;
  min-height: 0;
  height: 100%;
`)

const centerModeGridClass = cssClass("centerModeGrid", css`
  display: flex;
  flex-direction: column;
  gap: 5px;
`)

const centerCatRowClass = cssClass("centerCatRow", css`
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 5px;
`)

const centerCatBtnClass = cssClass("centerCatBtn", css`
  height: var(--ctrl-sm);
  font-size: 1.65rem;
  font-weight: 700;
  padding: 0 4px;
  white-space: nowrap;
  border-radius: var(--radius-sm);
`)

const centerModeRowClass = cssClass("centerModeRow", css`
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 5px;
`)

const centerInspectRowClass = cssClass("centerInspectRow", css`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 5px;
`)

const centerModeBtnClass = cssClass("centerModeBtn", css`
  height: 38px;
  font-size: 1.7rem;
  font-weight: 600;
  padding: 0 4px;
  white-space: nowrap;
  border-radius: var(--radius-sm);
`)

const centerIconBtnClass = cssClass("centerIconBtn", css`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
`)

const centerTipRowClass = cssClass("centerTipRow", css`
  display: grid;
  grid-template-columns: 1fr 1.1fr;
  align-items: center;
  gap: 8px;
`)

const centerTipLabelClass = cssClass("centerTipLabel", css`
  font-size: 1.7rem;
  color: var(--muted);
  text-align: left;
  white-space: nowrap;
`)

const centerTipHostClass = cssClass("centerTipHost", css`
  min-width: 0;
`)

const centerTipBtnClass = cssClass("centerTipBtn", css`
  height: 38px;
  font-size: 1.85rem;
  font-variant-numeric: tabular-nums;
  padding: 0 8px;
  border-radius: var(--radius-sm);
`)

const centerZPresetsClass = cssClass("centerZPresets", css`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 5px;
`)

const centerPresetBtnClass = cssClass("centerPresetBtn", css`
  height: 34px;
  font-size: 1.55rem;
  padding: 0 4px;
  white-space: nowrap;
  border-radius: var(--radius-sm);
`)

const centerSubNoteClass = cssClass("centerSubNote", css`
  font-size: 1.45rem;
  color: var(--muted);
  line-height: 1.25;
`)

const centerWarnTextClass = cssClass("centerWarnText", css`
  color: var(--msg-warning);
`)

const centerErrTextClass = cssClass("centerErrText", css`
  color: var(--msg-error);
`)

const centerListClass = cssClass("centerList", css`
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  min-height: 0;
`)

const centerPointRowClass = cssClass("centerPointRow", css`
  display: grid;
  grid-template-columns: 32px 1fr 1fr auto 34px;
  align-items: center;
  gap: 6px;
  padding: 3px 6px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-sm);
  font-size: 1.65rem;
  font-variant-numeric: tabular-nums;
`)

const centerPointWorstClass = cssClass("centerPointWorst", css`
  border-color: var(--msg-warning);
`)

const centerPointIdxClass = cssClass("centerPointIdx", css`
  font-weight: 700;
  color: var(--muted);
  text-align: left;
`)

const centerPointCoordClass = cssClass("centerPointCoord", css`
  text-align: right;
  white-space: nowrap;
`)

const centerPointErrClass = cssClass("centerPointErr", css`
  font-size: 1.4rem;
  color: var(--muted);
  text-align: right;
  min-width: 50px;
  white-space: nowrap;
`)

const centerDelBtnClass = cssClass("centerDelBtn", css`
  height: 30px;
  width: 34px;
  font-size: 2.0rem;
  line-height: 1;
  background: transparent;
  color: var(--muted);
  border-radius: var(--radius-sm);
`)

const centerGoBtnClass = cssClass("centerGoBtn", css`
  height: 46px;
  font-size: 1.9rem;
  font-weight: 600;
  background-color: #c86a14;
  color: #ffffff;
  border-radius: var(--radius-sm);
`)
