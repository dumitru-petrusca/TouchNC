jest.mock('../http/http', () => ({
  sendCommand: jest.fn(() => Promise.resolve()),
}));

import '../ui/ui';
import '../ui/icons';
import {sendCommand} from '../http/http';
import {createOverridesPanel} from './override';

const sendCommandMock = sendCommand as jest.Mock;

describe('feed and spindle override panel', () => {
  beforeEach(() => {
    sendCommandMock.mockClear();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  function buttons(widgetId: string): HTMLButtonElement[] {
    return Array.from(document.getElementById(widgetId)!.querySelectorAll('button'));
  }

  test('has a feed and a spindle widget, each with decrease / value-reset / increase buttons', () => {
    const p = createOverridesPanel();
    document.body.append(p);
    expect(p.id).toBe('ovr-controls');
    expect(Array.from(p.children).map(c => c.id)).toEqual(['ovr-feed', 'ovr-spindle']);

    const feed = buttons('ovr-feed');
    expect(feed).toHaveLength(3);
    expect(feed.map(b => b.title)).toEqual([
      'Decrease feedrate by 10%',
      'Feed rate and override (tap to reset the override)',
      'Increase feedrate by 10%',
    ]);
    expect(feed[1].id).toBe('feed-ovr');
    expect(feed[1].textContent).toBe('F 0 \u00b7 100%');
    expect(feed[0].querySelector('svg')).not.toBeNull();
    expect(feed[2].querySelector('svg')).not.toBeNull();

    const spindle = buttons('ovr-spindle');
    expect(spindle).toHaveLength(3);
    expect(spindle.map(b => b.title)).toEqual([
      'Decrease spindle speed by 10%',
      'Spindle speed and override (tap to reset the override)',
      'Increase spindle speed by 10%',
    ]);
    expect(spindle[1].id).toBe('spindle-ovr');
    expect(spindle[1].textContent).toBe('S 0 \u00b7 100%');
  });

  test('an extra element is stacked underneath the overrides', () => {
    const extra = document.createElement('div');
    extra.id = 'viewer-buttons';
    const p = createOverridesPanel(extra);
    expect(Array.from(p.children).map(c => c.id)).toEqual(['ovr-feed', 'ovr-spindle', 'viewer-buttons']);
    expect(p.lastElementChild).toBe(extra);
  });

  test.each([
    ['ovr-feed', 0, '\x92'],     // feed -10%
    ['ovr-feed', 1, '\x90'],     // feed reset to 100%
    ['ovr-feed', 2, '\x91'],     // feed +10%
    ['ovr-spindle', 0, '\x9b'],  // spindle -10%
    ['ovr-spindle', 1, '\x99'],  // spindle reset to 100%
    ['ovr-spindle', 2, '\x9a'],  // spindle +10%
  ])('%s button %p sends the realtime override command', (widget, index, cmd) => {
    document.body.append(createOverridesPanel());
    buttons(widget)[index].click();
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
    expect(sendCommandMock).toHaveBeenCalledWith(cmd);
  });

  test('tapping the icon inside an override button sends the button\'s command', () => {
    document.body.append(createOverridesPanel());
    const up = buttons('ovr-spindle')[2];
    up.querySelector('svg')!.dispatchEvent(new MouseEvent('click', {bubbles: true}));
    expect(sendCommandMock).toHaveBeenCalledWith('\x9a');
  });
});
