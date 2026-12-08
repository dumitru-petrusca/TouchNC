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
});
