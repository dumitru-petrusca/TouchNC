import * as feedback from './feedback';
import {beep} from './feedback';
import {FeedbackMode, preferences} from '../config/preferences';

afterEach(() => {
  jest.restoreAllMocks();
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
      const fresh = require('./feedback') as typeof feedback;
      const prefs = require('../config/preferences');
      jest.spyOn(prefs.preferences, 'feedbackMode').mockReturnValue(prefs.FeedbackMode.Audio);
      const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
      const AudioCtor = jest.spyOn(window, 'Audio');
      fresh.beep();
      fresh.beep();
      expect(play).toHaveBeenCalledTimes(2);
      expect(AudioCtor).toHaveBeenCalledTimes(1);
      expect(AudioCtor.mock.calls[0][0]).toMatch(/^data:audio\/wav;base64,/);
    });
  });

  test('audio mode stays silent (and stops trying) when audio cannot be created', () => {
    jest.isolateModules(() => {
      const fresh = require('./feedback') as typeof feedback;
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
    });
  });

  test('[P6] showTapRipple spawns an expanding ring at the tap point and removes it after cleanup', () => {
    jest.useFakeTimers();
    try {
      feedback.showTapRipple(120, 240);
      const ring = document.body.querySelector('.tapRipple') as HTMLElement | null;
      expect(ring).not.toBeNull();
      expect(ring!.style.left).toBe('120px');
      expect(ring!.style.top).toBe('240px');
      jest.advanceTimersByTime(500);
      expect(document.body.querySelector('.tapRipple')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test('[P6] flashTapTarget briefly flashes enabled buttons and ignores disabled ones', () => {
    jest.useFakeTimers();
    try {
      const enabledBtn = document.createElement('button');
      const inner = document.createElement('span');
      enabledBtn.appendChild(inner);
      const disabledBtn = document.createElement('button');
      disabledBtn.disabled = true;
      document.body.append(enabledBtn, disabledBtn);

      feedback.flashTapTarget(inner);
      expect(enabledBtn.classList.contains('tapFlash')).toBe(true);
      feedback.flashTapTarget(disabledBtn);
      expect(disabledBtn.classList.contains('tapFlash')).toBe(false);

      jest.advanceTimersByTime(250);
      expect(enabledBtn.classList.contains('tapFlash')).toBe(false);
      enabledBtn.remove();
      disabledBtn.remove();
    } finally {
      jest.useRealTimers();
    }
  });

  test('[P6] visual mode: beep produces neither sound nor vibration', () => {
    jest.spyOn(preferences, 'feedbackMode').mockReturnValue(FeedbackMode.Visual);
    nav.vibrate = jest.fn();
    const play = jest.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    beep();
    expect(nav.vibrate).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });

  test('[P6] initTouchFeedback shows ripple and flashes button on primary press when Feedback is Visual (idempotent)', () => {
    jest.useFakeTimers();
    try {
      jest.spyOn(preferences, 'feedbackMode').mockReturnValue(FeedbackMode.Visual);
      feedback.initTouchFeedback();
      feedback.initTouchFeedback();
      const btn = document.createElement('button');
      document.body.appendChild(btn);

      const evName = typeof PointerEvent != 'undefined' ? 'pointerdown' : 'mousedown';
      btn.dispatchEvent(new MouseEvent(evName, {bubbles: true, button: 0, clientX: 80, clientY: 90}));
      expect(document.body.querySelectorAll('.tapRipple')).toHaveLength(1);
      expect(btn.classList.contains('tapFlash')).toBe(true);

      // Right-click does not trigger tap feedback
      btn.dispatchEvent(new MouseEvent(evName, {bubbles: true, button: 2, clientX: 10, clientY: 10}));
      expect(document.body.querySelectorAll('.tapRipple')).toHaveLength(1);

      jest.advanceTimersByTime(500);
      expect(document.body.querySelectorAll('.tapRipple')).toHaveLength(0);
      expect(btn.classList.contains('tapFlash')).toBe(false);
      btn.remove();

      // [R23] a control marked data-no-tap-feedback (the MPG lock icon) gets neither ripple nor flash
      const quiet = document.createElement('button');
      quiet.dataset.noTapFeedback = '';
      const icon = document.createElement('span');
      quiet.appendChild(icon);
      document.body.appendChild(quiet);
      icon.dispatchEvent(new MouseEvent(evName, {bubbles: true, button: 0, clientX: 5, clientY: 5}));
      expect(document.body.querySelectorAll('.tapRipple')).toHaveLength(0);
      expect(quiet.classList.contains('tapFlash')).toBe(false);
      quiet.remove();
    } finally {
      jest.useRealTimers();
    }
  });

  test.each([
    ['None', FeedbackMode.None],
    ['Audio', FeedbackMode.Audio],
    ['Tactile', FeedbackMode.Tactile],
  ])('[P6] initTouchFeedback does not show ripple or flash button when Feedback is %s', (_label, mode) => {
    jest.useFakeTimers();
    try {
      jest.spyOn(preferences, 'feedbackMode').mockReturnValue(mode);
      feedback.initTouchFeedback();
      const btn = document.createElement('button');
      document.body.appendChild(btn);

      const evName = typeof PointerEvent != 'undefined' ? 'pointerdown' : 'mousedown';
      btn.dispatchEvent(new MouseEvent(evName, {bubbles: true, button: 0, clientX: 80, clientY: 90}));
      expect(document.body.querySelectorAll('.tapRipple')).toHaveLength(0);
      expect(btn.classList.contains('tapFlash')).toBe(false);
      btn.remove();
    } finally {
      jest.useRealTimers();
    }
  });
});
