import * as ui from './ui';
import {
  appendContent, beep, checkbox, element, getElement, getTextInput, ifPresent, isProgramRunning, label, panel,
  setEnabled, setLabel, setProgramRunning, setTextInput, spacer, textInput, toggleFullscreen, unsafeWhileRunning
} from './ui';
import {cssClass, css} from './commonStyles';
import {FeedbackMode, preferences} from '../config/preferences';

const extra = cssClass('extraTestClass', css`color: red;`);

afterEach(() => {
  setProgramRunning(false);
  document.body.innerHTML = '';
  jest.restoreAllMocks();
});

describe('elements', () => {
  test('element sets id, class, change handler and content', () => {
    const onChange = jest.fn();
    const e = element('select', 'sel', extra, '<option>a</option>', onChange);
    expect(e.tagName).toBe('SELECT');
    expect(e.id).toBe('sel');
    expect(e.className).toBe('extraTestClass');
    expect(e.innerHTML).toBe('<option>a</option>');
    e.dispatchEvent(new Event('change'));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  test('element without id, class or content', () => {
    const e = element('div', '');
    expect(e.hasAttribute('id')).toBe(false);
    expect(e.className).toBe('');
    expect(e.childNodes).toHaveLength(0);
    expect(e.onchange).toBeNull();
  });

  test('text inputs track focus; other elements do not', () => {
    const input = textInput('t', 'type here');
    const button = element('button', 'b');
    const box = checkbox('c', false);
    document.body.append(input, button, box);
    expect(ui.isInputFocused).toBe(false);
    input.focus();
    expect(ui.isInputFocused).toBe(true);
    input.blur();
    expect(ui.isInputFocused).toBe(false);
    button.focus();
    expect(ui.isInputFocused).toBe(false);
    input.focus();
    button.focus();  // blurs the input
    expect(ui.isInputFocused).toBe(false);
    input.focus();
    box.focus();  // a non-text input: blurring the text input clears the flag, focusing the box does not set it
    expect(ui.isInputFocused).toBe(false);
    box.blur();
    expect(ui.isInputFocused).toBe(false);
  });

  test('appendContent: strings, elements, nested arrays, nothing; other types are rejected', () => {
    const e = document.createElement('div');
    appendContent(e, null);
    appendContent(e, undefined);
    expect(e.innerHTML).toBe('');
    appendContent(e, '<b>x</b>');
    expect(e.innerHTML).toBe('<b>x</b>');
    const span = document.createElement('span');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    appendContent(e, [span, [svg] as any]);
    expect(Array.from(e.children)).toEqual([e.firstElementChild, span, svg]);
    expect(() => appendContent(e, 42 as any)).toThrow('Unsupported child');
  });

  test('getElement finds by id or throws; ifPresent only acts on existing elements', () => {
    const p = panel('p1');
    document.body.append(p);
    expect(getElement('p1')).toBe(p);
    expect(() => getElement('nope')).toThrow('Cannot find element with id: nope');
    const action = jest.fn();
    ifPresent('nope', action);
    expect(action).not.toHaveBeenCalled();
    ifPresent('p1', action);
    expect(action).toHaveBeenCalledWith(p);
  });

  test('setEnabled toggles disabled, ignoring missing ids', () => {
    const b = element('button', 'btn1') as HTMLButtonElement;
    document.body.append(b);
    setEnabled('btn1', false);
    expect(b.disabled).toBe(true);
    setEnabled('btn1', true);
    expect(b.disabled).toBe(false);
    expect(() => setEnabled('missing', false)).not.toThrow();
  });

  test('label: a flex row; setLabel replaces its content', () => {
    const l = label('l1', 'Hello');
    document.body.append(l);
    expect(l.tagName).toBe('DIV');
    expect(l.className).toBe('label');
    expect(l.innerHTML).toBe('Hello');
    setLabel('l1', 'Bye');
    expect(l.innerHTML).toBe('Bye');
    expect(() => setLabel('missing', 'x')).not.toThrow();
  });

  test('label with an extra class gets that class and the content', () => {
    const l = label('l3', 'Hi', extra);
    expect(l.id).toBe('l3');
    expect(l.innerHTML).toBe('Hi');
    expect(l.classList.contains('extraTestClass')).toBe(true);
  });

  // A class given to label() replaces the base label style (flex row, 40 px high): callers such as
  // dialog titles, the file name overlay and the DRO machine position rely on not getting that height.
  test('label with an extra class uses that class instead of the base label class', () => {
    const l = label('l2', 'Hi', extra);
    expect(l.className).toBe('extraTestClass');
    expect(label('l4', 'Hi').className).toBe('label');
  });

  test('textInput: a text input with value and placeholder; set/get by id', () => {
    const onChange = jest.fn();
    const t = textInput('ti', 'Name', 'abc', onChange, extra);
    document.body.append(t);
    expect(t.type).toBe('text');
    expect(t.value).toBe('abc');
    expect(t.placeholder).toBe('Name');
    expect(t.className).toBe('textInput extraTestClass');
    expect(getTextInput('ti')).toBe('abc');
    setTextInput('ti', 'xyz');
    expect(getTextInput('ti')).toBe('xyz');
    expect(() => setTextInput('missing', 'x')).not.toThrow();
    expect(() => getTextInput('missing')).toThrow('Cannot find element');
    t.dispatchEvent(new Event('change'));
    expect(onChange).toHaveBeenCalled();
    expect(textInput('ti2', 'p').value).toBe('');
  });

  test('checkbox', () => {
    const onChange = jest.fn();
    const c = checkbox('cb', true, extra, onChange);
    expect(c.type).toBe('checkbox');
    expect(c.checked).toBe(true);
    expect(c.className).toBe('extraTestClass');
    c.dispatchEvent(new Event('change'));
    expect(onChange).toHaveBeenCalled();
    expect(checkbox('cb2', false).checked).toBe(false);
  });

  test('panel and spacer', () => {
    const child = document.createElement('i');
    const p = panel('pp', extra, child);
    expect(p.tagName).toBe('DIV');
    expect(p.className).toBe('extraTestClass');
    expect(p.firstChild).toBe(child);
    expect(panel('pq').className).toBe('');
    const s = spacer(10);
    expect(s.tagName).toBe('DIV');
    expect(s.className).toBe('spacer');
    expect(s.id).toBe('');
    expect(s.innerHTML).toBe('');
  });
});

describe('feedback', () => {
  const nav = window.navigator as any;
  const hadVibrate = 'vibrate' in nav;
  const savedVibrate = nav.vibrate;

  afterEach(() => {
    if (hadVibrate) {
      nav.vibrate = savedVibrate;
    } else {
      delete nav.vibrate;
    }
  });

  test('tactile mode vibrates', () => {
    jest.spyOn(preferences, 'feedbackMode').mockReturnValue(FeedbackMode.Tactile);
    nav.vibrate = jest.fn();
    const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    beep();
    expect(nav.vibrate).toHaveBeenCalledWith(200);
    expect(play).not.toHaveBeenCalled();
  });

  test('tactile mode without vibration support does nothing', () => {
    jest.spyOn(preferences, 'feedbackMode').mockReturnValue(FeedbackMode.Tactile);
    delete nav.vibrate;
    const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    expect(() => beep()).not.toThrow();
    expect(play).not.toHaveBeenCalled();
  });

  test('no feedback: neither sound nor vibration', () => {
    jest.spyOn(preferences, 'feedbackMode').mockReturnValue(FeedbackMode.None);
    nav.vibrate = jest.fn();
    const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    beep();
    expect(nav.vibrate).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });

  test('audio mode plays a sound, creating the audio element once', () => {
    jest.isolateModules(() => {
      const fresh = require('./ui') as typeof ui;
      const prefs = require('../config/preferences');
      jest.spyOn(prefs.preferences, 'feedbackMode').mockReturnValue(prefs.FeedbackMode.Audio);
      const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
      const AudioCtor = jest.spyOn(window, 'Audio');
      fresh.beep();
      fresh.beep();
      expect(play).toHaveBeenCalledTimes(2);
      expect(AudioCtor).toHaveBeenCalledTimes(1);
      expect(AudioCtor.mock.calls[0][0]).toMatch(/^data:audio\/wav;base64,/);
      fresh.setProgramRunning(false);
    });
  });

  test('audio mode stays silent (and stops trying) when audio cannot be created', () => {
    jest.isolateModules(() => {
      const fresh = require('./ui') as typeof ui;
      const prefs = require('../config/preferences');
      jest.spyOn(prefs.preferences, 'feedbackMode').mockReturnValue(prefs.FeedbackMode.Audio);
      const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
      const AudioCtor = jest.spyOn(window, 'Audio').mockImplementation(() => {
        throw new Error('no audio');
      });
      expect(() => fresh.beep()).not.toThrow();
      expect(() => fresh.beep()).not.toThrow();
      expect(AudioCtor).toHaveBeenCalledTimes(1);
      expect(play).not.toHaveBeenCalled();
      fresh.setProgramRunning(false);
    });
  });
});

describe('fullscreen', () => {
  const doc = document as any;
  const root = document.documentElement as any;
  let saved: { exit: any, request: any };

  beforeEach(() => {
    saved = {exit: doc.exitFullscreen, request: root.requestFullscreen};
    doc.exitFullscreen = jest.fn();
    root.requestFullscreen = jest.fn();
  });

  afterEach(() => {
    doc.exitFullscreen = saved.exit;
    root.requestFullscreen = saved.request;
    delete doc.fullscreenElement;
  });

  test('enters fullscreen when not in fullscreen', () => {
    Object.defineProperty(document, 'fullscreenElement', {value: null, configurable: true});
    toggleFullscreen();
    expect(root.requestFullscreen).toHaveBeenCalledTimes(1);
    expect(doc.exitFullscreen).not.toHaveBeenCalled();
  });

  test('leaves fullscreen when in fullscreen', () => {
    Object.defineProperty(document, 'fullscreenElement', {value: document.body, configurable: true});
    toggleFullscreen();
    expect(doc.exitFullscreen).toHaveBeenCalledTimes(1);
    expect(root.requestFullscreen).not.toHaveBeenCalled();
  });
});

describe('program lock extras', () => {
  test('isProgramRunning follows setProgramRunning', () => {
    expect(isProgramRunning()).toBe(false);
    setProgramRunning(true);
    expect(isProgramRunning()).toBe(true);
    setProgramRunning(false);
    expect(isProgramRunning()).toBe(false);
  });

  test('focusing an unsafe control while running is undone', () => {
    const container = unsafeWhileRunning(document.createElement('div'));
    const input = document.createElement('input');
    const safe = document.createElement('input');
    container.append(input);
    document.body.append(container, safe);
    setProgramRunning(true);
    input.focus();
    expect(document.activeElement).not.toBe(input);
    safe.focus();
    expect(document.activeElement).toBe(safe);
    setProgramRunning(false);
    input.focus();
    expect(document.activeElement).toBe(input);
  });

  test('starting a program blurs a focused unsafe control', () => {
    const container = unsafeWhileRunning(document.createElement('div'));
    const input = document.createElement('input');
    container.append(input);
    document.body.append(container);
    input.focus();
    expect(document.activeElement).toBe(input);
    setProgramRunning(true);
    expect(document.activeElement).not.toBe(input);
    expect(document.body.classList.contains('programRunning')).toBe(true);
  });
});
