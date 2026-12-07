jest.mock('three/examples/jsm/controls/OrbitControls.js', () => ({OrbitControls: class {}}));

import {BoxBounds, visibleSceneBounds} from './viewer3d';

const paths: BoxBounds = {min: [10, 10, -5], max: [30, 20, 0]};
const rapids: BoxBounds = {min: [0, 0, 0], max: [40, 25, 30]};
const stock: BoxBounds = {min: [-50, -40, -20], max: [50, 40, 0]};

describe('visibleSceneBounds', () => {
  test('fits only paths when stock and rapids are hidden', () => {
    const box = visibleSceneBounds({paths: true, rapids: false, stock: false}, {paths, rapids, stock});
    expect(box.min.toArray()).toEqual([10, 10, -5]);
    expect(box.max.toArray()).toEqual([30, 20, 0]);
  });

  test('fits only stock when paths and rapids are hidden', () => {
    const box = visibleSceneBounds({paths: false, rapids: false, stock: true}, {paths, rapids, stock});
    expect(box.min.toArray()).toEqual([-50, -40, -20]);
    expect(box.max.toArray()).toEqual([50, 40, 0]);
  });

  test('fits only rapids when paths and stock are hidden', () => {
    const box = visibleSceneBounds({paths: false, rapids: true, stock: false}, {paths, rapids, stock});
    expect(box.min.toArray()).toEqual([0, 0, 0]);
    expect(box.max.toArray()).toEqual([40, 25, 30]);
  });

  test('combines all currently visible layers', () => {
    const pathsAndRapids = visibleSceneBounds({paths: true, rapids: true, stock: false}, {paths, rapids, stock});
    expect(pathsAndRapids.min.toArray()).toEqual([0, 0, -5]);
    expect(pathsAndRapids.max.toArray()).toEqual([40, 25, 30]);

    const pathsAndStock = visibleSceneBounds({paths: true, rapids: false, stock: true}, {paths, rapids, stock});
    expect(pathsAndStock.min.toArray()).toEqual([-50, -40, -20]);
    expect(pathsAndStock.max.toArray()).toEqual([50, 40, 0]);
  });

  test('falls back cleanly when all layers are hidden or empty', () => {
    const allHidden = visibleSceneBounds({paths: false, rapids: false, stock: false}, {paths, rapids, stock});
    expect(allHidden.min.toArray()).toEqual([-50, -40, -20]);
    expect(allHidden.max.toArray()).toEqual([50, 40, 0]);

    const empty = visibleSceneBounds({paths: true, rapids: true, stock: true}, {});
    expect(empty.min.toArray()).toEqual([-50, -50, -10]);
    expect(empty.max.toArray()).toEqual([50, 50, 10]);
  });
});
