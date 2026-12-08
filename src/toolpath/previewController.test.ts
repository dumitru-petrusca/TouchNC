/**
 * Tests for the 3D preview controller shared by the Program page (display.ts) and the Manual page
 * (ui/conversational/preview3d.ts): viewer creation, toolbar buttons and simulation scheduling,
 * with a fake 3D viewer (WebGL is not available in jsdom).
 */

const mockViewers: any[] = [];
let mockViewerError: any = undefined;

jest.mock('./viewer3d', () => {
  class Viewer3D {
    visibility = {paths: true, rapids: false, stock: true};
    setView = jest.fn();
    fit = jest.fn();
    getVisibility = jest.fn(() => ({...this.visibility}));
    setVisibility = jest.fn((v: any) => Object.assign(this.visibility, v));

    constructor(public holder: HTMLElement) {
      if (mockViewerError) {
        throw mockViewerError;
      }
      mockViewers.push(this);
    }
  }

  return {Viewer3D};
});

import '../ui/ui';  // before ../ui/button (circular imports)
import {cssClass, css} from '../ui/commonStyles';
import {Icon} from '../ui/icons';
import {PreviewController, PreviewToolbarOptions} from './previewController';

const OPTIONS: PreviewToolbarOptions = {
  views: [['top', 'Top view', Icon.viewTop], ['front', 'Front view', Icon.viewFront]],
  fitTitle: 'Fit',
  layerTitles: {paths: 'Paths', rapids: 'Rapids', stock: 'Stock'},
};
const MESH: any = {millis: 1, warnings: []};

const byTitle = (buttons: HTMLButtonElement[], title: string) => buttons.find(b => b.title == title)!;
const isToggled = (b: HTMLElement) => b.classList.contains('btnOn');  // setToggled() in ui/commonStyles

beforeEach(() => {
  jest.useFakeTimers();
  mockViewers.length = 0;
  mockViewerError = undefined;
});

afterEach(() => {
  jest.useRealTimers();
});

describe('PreviewController viewer', () => {
  test('creates the viewer once, in the given holder', () => {
    const onError = jest.fn();
    const c = new PreviewController(onError);
    expect(c.viewer).toBeUndefined();
    const holder = document.createElement('div');
    const viewer = c.ensureViewer(holder);
    expect(viewer).toBe(mockViewers[0]);
    expect(mockViewers[0].holder).toBe(holder);
    expect(c.viewer).toBe(viewer);
    expect(c.ensureViewer(document.createElement('div'))).toBe(viewer);
    expect(mockViewers).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
  });

  test('reports a viewer that cannot be created, and tries again next time', () => {
    const onError = jest.fn();
    const c = new PreviewController(onError);
    mockViewerError = new Error('no WebGL');
    expect(c.ensureViewer(document.createElement('div'))).toBeUndefined();
    expect(onError).toHaveBeenCalledWith(mockViewerError);
    mockViewerError = undefined;
    expect(c.ensureViewer(document.createElement('div'))).toBe(mockViewers[0]);
  });
});

describe('PreviewController toolbar', () => {
  test('builds the view, fit and layer buttons in order, with the given titles and class', () => {
    const extra = cssClass('previewControllerTestBtn', css`width: 1px;`);
    const buttons = new PreviewController(jest.fn()).toolbarButtons({...OPTIONS, buttonClass: extra});
    expect(buttons.map(b => b.title)).toEqual(['Top view', 'Front view', 'Fit', 'Paths', 'Rapids', 'Stock']);
    expect(buttons.every(b => b.classList.contains('previewControllerTestBtn'))).toBe(true);
  });

  test('buttons do nothing before there is a viewer', () => {
    const buttons = new PreviewController(jest.fn()).toolbarButtons(OPTIONS);
    expect(() => buttons.forEach(b => b.click())).not.toThrow();
    expect(buttons.some(isToggled)).toBe(false);
  });

  test('buttons drive the viewer, and the toggles of every toolbar show the layer state', () => {
    const c = new PreviewController(jest.fn());
    const first = c.toolbarButtons(OPTIONS);
    c.ensureViewer(document.createElement('div'));  // syncs the toolbar made before the viewer
    const second = c.toolbarButtons(OPTIONS);  // synced when made
    const viewer = mockViewers[0];
    for (const bar of [first, second]) {
      expect(['Paths', 'Rapids', 'Stock'].map(t => isToggled(byTitle(bar, t)))).toEqual([true, false, true]);
    }

    byTitle(first, 'Front view').click();
    expect(viewer.setView).toHaveBeenLastCalledWith('front');
    byTitle(second, 'Fit').click();
    expect(viewer.fit).toHaveBeenCalledTimes(1);

    byTitle(first, 'Rapids').click();
    expect(viewer.setVisibility).toHaveBeenLastCalledWith({rapids: true});
    expect(isToggled(byTitle(first, 'Rapids'))).toBe(true);
    expect(isToggled(byTitle(second, 'Rapids'))).toBe(true);

    // a visibility changed by the owner shows after syncToggles()
    viewer.visibility.paths = false;
    c.syncToggles();
    expect(isToggled(byTitle(second, 'Paths'))).toBe(false);
  });
});

describe('PreviewController simulation scheduling', () => {
  function withViewer() {
    const c = new PreviewController(jest.fn());
    c.ensureViewer(document.createElement('div'));
    return c;
  }

  test('runs after the delay and gives the mesh to the viewer', async () => {
    const c = withViewer();
    const simulate = jest.fn(() => Promise.resolve(MESH));
    const done = jest.fn(), failed = jest.fn();
    c.simulateLater(50, simulate, done, failed);
    await jest.advanceTimersByTimeAsync(49);
    expect(simulate).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(mockViewers[0], MESH);
    expect(failed).not.toHaveBeenCalled();
  });

  test('a newer simulation replaces a pending one', async () => {
    const c = withViewer();
    const first = jest.fn(() => Promise.resolve(MESH)), second = jest.fn(() => Promise.resolve(MESH));
    c.simulateLater(50, first, jest.fn(), jest.fn());
    await jest.advanceTimersByTimeAsync(30);
    c.simulateLater(50, second, jest.fn(), jest.fn());
    await jest.advanceTimersByTimeAsync(100);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  test('the result of a replaced or cancelled simulation is dropped', async () => {
    const c = withViewer();
    let resolve!: (m: any) => void;
    const done = jest.fn();
    c.simulateLater(10, () => new Promise(r => resolve = r), done, jest.fn());
    await jest.advanceTimersByTimeAsync(10);
    c.cancelSimulation();
    resolve(MESH);
    await jest.advanceTimersByTimeAsync(1);
    expect(done).not.toHaveBeenCalled();
  });

  test('cancelSimulation before the delay: nothing runs', async () => {
    const c = withViewer();
    const simulate = jest.fn(() => Promise.resolve(MESH));
    c.simulateLater(10, simulate, jest.fn(), jest.fn());
    c.cancelSimulation();
    await jest.advanceTimersByTimeAsync(20);
    expect(simulate).not.toHaveBeenCalled();
  });

  test('failures are reported, saying whether the simulation is still the latest', async () => {
    const c = withViewer();
    const failed = jest.fn();
    c.simulateLater(10, () => Promise.reject(new Error('now')), jest.fn(), failed);
    await jest.advanceTimersByTimeAsync(10);
    expect(failed).toHaveBeenLastCalledWith(new Error('now'), true);

    let reject!: (e: any) => void;
    c.simulateLater(10, () => new Promise((_, r) => reject = r), jest.fn(), failed);
    await jest.advanceTimersByTimeAsync(10);
    c.cancelSimulation();
    reject(new Error('late'));
    await jest.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenLastCalledWith(new Error('late'), false);
  });

  test('without a viewer the mesh is not used', async () => {
    const c = new PreviewController(jest.fn());
    const done = jest.fn();
    c.simulateLater(10, () => Promise.resolve(MESH), done, jest.fn());
    await jest.advanceTimersByTimeAsync(20);
    expect(done).not.toHaveBeenCalled();
  });
});
