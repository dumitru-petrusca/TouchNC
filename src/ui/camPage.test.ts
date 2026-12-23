let mockStep: {
  previewElement: HTMLElement
  setup: HTMLElement
  fileBar: HTMLElement
  setVisible: jest.Mock
  activate: jest.Mock
  refresh: jest.Mock
};

jest.mock('./conversational/stepPanel', () => ({
  StepPanel: jest.fn().mockImplementation(() => {
    const previewElement = document.createElement('div');
    previewElement.id = 'step-preview-3d';
    const setup = document.createElement('div');
    setup.id = 'step-setup';
    const fileBar = document.createElement('div');
    fileBar.id = 'cam-file-bar';
    mockStep = {
      previewElement,
      setup,
      fileBar,
      setVisible: jest.fn(),
      activate: jest.fn(),
      refresh: jest.fn(),
    };
    return mockStep;
  }),
}));

import './ui';
import './button';
import {processModal} from '../machine/modal';
import {camPage} from './camPage';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

describe('[U61] [R96] [R16] [I1] camPage', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  test('[U61] [R16] [I1] builds CAM layout with file bar and body locked while running and fullscreen outside lock', () => {
    const page = camPage();
    document.body.appendChild(page.content);

    expect(mockStep.setVisible).toHaveBeenCalledWith(true);
    expect(page.content.id).toBe('tablettab');
    expect(page.content.style.gridTemplateRows).toBe('auto minmax(0, 1fr)');

    const topBar = document.getElementById('cam-top-bar')!;
    const body = document.getElementById('cam-body')!;
    const viewport = document.getElementById('cam-viewport')!;
    const fullscreen = document.getElementById('cam-fullscreen')!;

    expect(topBar).not.toBeNull();
    expect(body).not.toBeNull();
    expect(viewport.contains(mockStep.previewElement)).toBe(true);
    expect(body.contains(viewport)).toBe(true);
    expect(body.contains(mockStep.setup)).toBe(true);

    // File bar and body are locked while a program runs ([I1]); fullscreen stays usable ([R16])
    expect(mockStep.fileBar.hasAttribute('data-unsafe-while-running')).toBe(true);
    expect(body.hasAttribute('data-unsafe-while-running')).toBe(true);
    expect(fullscreen.hasAttribute('data-unsafe-while-running')).toBe(false);
    expect(fullscreen.closest('[data-unsafe-while-running]')).toBeNull();
  });

  test('[R96] onSelect activates StepPanel', () => {
    const page = camPage();
    expect(mockStep.activate).not.toHaveBeenCalled();
    page.onSelect?.();
    expect(mockStep.activate).toHaveBeenCalledTimes(1);
  });

  test('[R96] refreshes StepPanel when controller units change (G20/G21) and ignores non-unit modal updates', () => {
    camPage();
    mockStep.refresh.mockClear();

    // Same units (G21), different tool -> no refresh
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
    expect(mockStep.refresh).not.toHaveBeenCalled();

    // Switch to inches (G20) -> refresh
    processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T2 F0 S0]');
    expect(mockStep.refresh).toHaveBeenCalledTimes(1);

    // Switch back to mm (G21) -> refresh
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T2 F0 S0]');
    expect(mockStep.refresh).toHaveBeenCalledTimes(2);
  });
});
