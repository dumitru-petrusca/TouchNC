jest.mock('../../http/http', () => ({
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendCommand: jest.fn(() => Promise.resolve()),
}));

import '../ui';
import '../icons';
import '../button';
import {sendCommandAndGetStatus} from '../../http/http';
import {processMachineState} from '../../machine/machine';
import {currentModal} from '../../machine/modal';
import {closeModal, getActiveModal} from '../../dialog/modaldlg';
import {fitCenter} from './centerMath';
import {CenterPanel, CenterStore} from './centerPanel';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const sent = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);

function mockCanvasCtx() {
  const noop = () => undefined;
  return {
    setTransform: noop,
    fillRect: noop,
    beginPath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    stroke: noop,
    fill: noop,
    setLineDash: noop,
    fillText: noop,
    strokeText: noop,
  };
}

describe('[R173] fitCenter pure geometry', () => {
  test('0 or 1 points returns need-points', () => {
    expect(fitCenter([])).toEqual({kind: 'need-points', count: 0});
    expect(fitCenter([{x: 1, y: 2}])).toEqual({kind: 'need-points', count: 1});
  });

  test('2 points returns exact midpoint and ID/OD tip-adjusted span', () => {
    const id = fitCenter([{x: 10, y: 4}, {x: 30, y: 4}], 4, 'id');
    expect(id.kind).toBe('midpoint');
    if (id.kind == 'midpoint') {
      expect(id.cx).toBeCloseTo(20, 6);
      expect(id.cy).toBeCloseTo(4, 6);
      expect(id.span).toBeCloseTo(20, 6);
      expect(id.featureSpan).toBeCloseTo(24, 6);
    }
    const od = fitCenter([{x: 10, y: 4}, {x: 30, y: 4}], 4, 'od');
    expect(od.kind == 'midpoint' && od.featureSpan).toBeCloseTo(16, 6);
  });

  test('3 points returns exact circumcircle even at large coordinates', () => {
    const cx = 500.25, cy = -312.75, r = 15;
    const pts = [0, 110, 235].map(deg => {
      const a = deg * Math.PI / 180;
      return {x: cx + r * Math.cos(a), y: cy + r * Math.sin(a)};
    });
    const res = fitCenter(pts, 4, 'id');
    expect(res.kind).toBe('circle');
    if (res.kind == 'circle') {
      expect(res.cx).toBeCloseTo(cx, 6);
      expect(res.cy).toBeCloseTo(cy, 6);
      expect(res.radius).toBeCloseTo(r, 6);
      expect(res.featureDiameter).toBeCloseTo(34, 6);
      expect(res.maxError).toBeLessThan(1e-9);
      expect(res.narrowArc).toBe(false);
    }
  });

  test('3 points spanning a narrow arc (<90°) flags narrowArc', () => {
    const pts = [0, 20, 40].map(deg => {
      const a = deg * Math.PI / 180;
      return {x: 20 * Math.cos(a), y: 20 * Math.sin(a)};
    });
    const res = fitCenter(pts);
    expect(res.kind).toBe('circle');
    if (res.kind == 'circle') {
      expect(res.arcSpanDeg).toBeCloseTo(40, 3);
      expect(res.narrowArc).toBe(true);
    }
  });

  test('collinear points are rejected', () => {
    expect(fitCenter([{x: 0, y: 0}, {x: 10, y: 0}, {x: 20, y: 0}])).toEqual({kind: 'collinear', count: 3});
    expect(fitCenter([{x: 0, y: 0}, {x: 5, y: 5}, {x: 10, y: 10}, {x: 15, y: 15}])).toEqual({kind: 'collinear', count: 4});
  });

  test('[E110] [R173] 4+ points geometric least-squares fit reports residuals and worst outlier', () => {
    const res = fitCenter([
      {x: 10, y: 0},
      {x: 0, y: 10},
      {x: -10, y: 0},
      {x: 0, y: -10.02},
    ], 4, 'id');
    expect(res.kind).toBe('circle');
    if (res.kind == 'circle') {
      expect(res.cx).toBeCloseTo(0, 5);
      expect(res.cy).toBeCloseTo(-0.01, 4);
      expect(res.radius).toBeCloseTo(10.005, 4);
      expect(res.featureDiameter).toBeCloseTo(24.01, 4);
      expect(res.maxError).toBeCloseTo(0.005, 4);
      expect(res.rmsError).toBeCloseTo(0.005, 4);
    }

    // 6 evenly spaced points with a clear outlier at index 3 (180°)
    const withOutlier = fitCenter([0, 60, 120, 180, 240, 300].map((deg, idx) => {
      const a = deg * Math.PI / 180;
      const r = idx == 3 ? 20.5 : 20;
      return {x: r * Math.cos(a), y: r * Math.sin(a)};
    }));
    expect(withOutlier.kind).toBe('circle');
    if (withOutlier.kind == 'circle') {
      expect(withOutlier.worstIndex).toBe(3);
      expect(withOutlier.maxError).toBeGreaterThan(0.15);
    }
  });
});

describe('[U81] [R173] CenterPanel UI', () => {
  let store: CenterStore;
  let save: jest.Mock;
  let panel: CenterPanel;

  beforeEach(() => {
    document.body.innerHTML = '';
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    currentModal.units = 'G21';
    store = {centerTipDia: 4, centerSide: 'id'};
    save = jest.fn();
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCanvasCtx() as any);
    panel = new CenterPanel(store, save);
    const holder = document.createElement('div');
    Object.defineProperty(holder, 'clientWidth', {value: 400});
    Object.defineProperty(holder, 'clientHeight', {value: 300});
    holder.appendChild(panel.canvas);
    document.body.append(holder, panel.setup);
    panel.setVisible(true);
  });

  afterEach(() => {
    while (getActiveModal() != null) closeModal();
    jest.restoreAllMocks();
    document.body.innerHTML = '';
  });

  const recordAt = (mx: number, my: number, state = 'Idle', wcoX = 0, wcoY = 0) => {
    processMachineState(`<${state}|MPos:${mx},${my},0|FS:0,0|WCO:${wcoX},${wcoY},0>`);
    panel.refreshLive();
    (document.getElementById('center-record') as HTMLButtonElement).click();
  };

  test('[E110] [R173] records 4 points, computes center & ID diameter, and Set X0 Y0 sends G10 L20 P0', () => {
    recordAt(10, 0);
    expect((document.getElementById('center-zero') as HTMLButtonElement).disabled).toBe(true);

    recordAt(0, 10);
    expect((document.getElementById('center-zero') as HTMLButtonElement).disabled).toBe(false);
    expect(document.getElementById('center-result')!.textContent).toContain('Midpoint');

    recordAt(-10, 0);
    expect(document.getElementById('center-result')!.textContent).toContain('ID Ø');

    recordAt(0, -10.02);
    const resultText = document.getElementById('center-result')!.textContent!;
    expect(resultText).toContain('24.01 mm');
    expect(resultText).toContain('Fit Error');

    (document.getElementById('center-zero') as HTMLButtonElement).click();
    expect(sent()).toEqual(['G10 L20 P0 X0 Y-10.01']);
  });

  test('[R173] rejects duplicate touch at same coordinates and allows deleting a bad point', () => {
    recordAt(10, 0);
    recordAt(10.001, 0.001);
    expect(document.getElementById('center-points')!.children.length).toBe(1);
    expect(document.getElementById('center-result')!.textContent).toContain('Same point');

    recordAt(0, 10);
    recordAt(-10, 0);
    expect(document.getElementById('center-points')!.children.length).toBe(3);

    (document.getElementById('center-del-1') as HTMLButtonElement).click();
    expect(document.getElementById('center-points')!.children.length).toBe(2);
    expect(document.getElementById('center-result')!.textContent).toContain('Midpoint');
  });

  test('[R173] Go Center asks for confirmation and sends G90 G0 XY in work coordinates', () => {
    recordAt(30, 20, 'Idle', 10, 5);
    recordAt(10, 20, 'Idle', 10, 5);
    // Midpoint in machine coords = (20, 20); in work coords (WCO 10,5) = (10, 15).
    (document.getElementById('center-go') as HTMLButtonElement).click();
    expect(sent()).toEqual([]);  // confirmation dialog open first
    expect(getActiveModal()).not.toBeNull();
    const okBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent == 'Yes') as HTMLButtonElement;
    okBtn.click();
    expect(sent()).toEqual(['G90 G0 X10 Y15']);
  });

  test('[R173] actions stay disabled when machine is not Idle', () => {
    recordAt(10, 0, 'Run');
    recordAt(-10, 0, 'Run');
    expect((document.getElementById('center-zero') as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById('center-go') as HTMLButtonElement).disabled).toBe(true);
  });
});
