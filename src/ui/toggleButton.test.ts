import './ui';
import './icons';
import './button';

import {SettingButtonGroup} from './toggleButton';
import {SelectOption, SelectSetting} from '../config/settings';
import {btnOnClass} from './commonStyles';
import {TabSelectEvent, tabSelectChannel} from '../events/eventbus';
import {Icon} from './icons';

const isOn = (b: HTMLElement) => b.classList.contains(btnOnClass.name);

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  // no localStorage.clear(): groups from earlier tests stay registered on tabSelectChannel and
  // re-read their (unique) keys on every tab event
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('SettingButtonGroup', () => {
  const makeSetting = (path: string, value = 'med') => new SelectSetting(path, value, [
    new SelectOption(2, 'fast', 'Fast'),
    new SelectOption(0, 'slow', 'Slow'),
    new SelectOption(1, 'med', ''),
  ]);

  test('seeds localStorage with the current value only if absent', () => {
    new SettingButtonGroup(makeSetting('feed1', 'med')).build();
    expect(localStorage.getItem('feed1')).toBe('med');

    localStorage.setItem('feed2', 'fast');
    new SettingButtonGroup(makeSetting('feed2', 'med')).build();
    expect(localStorage.getItem('feed2')).toBe('fast');
  });

  test('build creates one button per option (sorted by id) and toggles the stored one', () => {
    const setting = makeSetting('feed3', 'med');
    const g = new SettingButtonGroup(setting);
    const btns = g.build();
    expect(btns.map(b => b.id)).toEqual(['slow', 'med', 'fast']);
    expect(btns.map(b => b.title)).toEqual(['Feed Slow', 'Feed ', 'Feed Fast']);
    expect(btns.map(isOn)).toEqual([false, true, false]);
  });

  test('stored value wins over the setting value on build', () => {
    localStorage.setItem('feed4', 'slow');
    const setting = makeSetting('feed4', 'fast');
    const btns = new SettingButtonGroup(setting).build();
    expect(btns.map(isOn)).toEqual([true, false, false]);
    expect(setting.getValue()).toBe('slow');
  });

  test('clicking a button stores, toggles exclusively and notifies', () => {
    const setting = makeSetting('feed5', 'slow');
    const consumer = jest.fn();
    const btns = new SettingButtonGroup(setting, consumer).build();
    btns[2].click();
    expect(localStorage.getItem('feed5')).toBe('fast');
    expect(setting.getValue()).toBe('fast');
    expect(btns.map(isOn)).toEqual([false, false, true]);
    expect(consumer).toHaveBeenCalledWith('fast');

    btns[1].click();
    expect(btns.map(isOn)).toEqual([false, true, false]);
    expect(consumer).toHaveBeenLastCalledWith('med');
  });

  test('clicking without a consumer still works', () => {
    const setting = makeSetting('feed6', 'slow');
    const btns = new SettingButtonGroup(setting).build();
    expect(() => btns[0].click()).not.toThrow();
    expect(btns.map(isOn)).toEqual([true, false, false]);
  });

  test('a tab select event re-syncs from localStorage', () => {
    const setting = makeSetting('feed7', 'slow');
    const btns = new SettingButtonGroup(setting).build();
    localStorage.setItem('feed7', 'fast');
    tabSelectChannel.sendEvent(new TabSelectEvent('jog', document.createElement('div')));
    expect(setting.getValue()).toBe('fast');
    expect(btns.map(isOn)).toEqual([false, false, true]);
  });

  test('option content: icon only, icon + text, text only', () => {
    const setting = new SelectSetting('feed8', 'a', [
      new SelectOption(0, 'a', '', Icon.spindleCw),
      new SelectOption(1, 'b', 'Bee', Icon.spindleCw),
      new SelectOption(2, 'c', 'See'),
    ]);
    const btns = new SettingButtonGroup(setting).build();
    expect(btns[0].querySelector('svg')).not.toBeNull();
    expect(btns[0].textContent).toBe('');
    expect(btns[1].querySelector('svg')).not.toBeNull();
    expect(btns[1].textContent).toBe('Bee');
    expect(btns[2].querySelector('svg')).toBeNull();
    expect(btns[2].textContent).toBe('See');
  });
});

// These are last: an unbuilt group stays registered on the global tabSelectChannel.
describe('SettingButtonGroup robustness', () => {
  // A stored value that is no longer one of the options (e.g. stale localStorage after an upgrade)
  // falls back to the setting's value instead of crashing build().
  test('build tolerates a stale stored value', () => {
    localStorage.setItem('feedStale', 'ludicrous');
    const setting = new SelectSetting('feedStale', 'slow', [new SelectOption(0, 'slow', 'Slow'), new SelectOption(1, 'fast', 'Fast')]);
    const g = new SettingButtonGroup(setting);
    let btns: HTMLButtonElement[] = [];
    expect(() => btns = g.build()).not.toThrow();
    expect(btns[0].classList.contains('btnOn')).toBe(true);
    expect(localStorage.getItem('feedStale')).toBe('slow');
  });

  // The tabSelectChannel listener is registered in the constructor: a tab switch before build()
  // (JogPanel creates the group as a field initializer) must not throw.
  test('tab select before build does not throw', () => {
    new SettingButtonGroup(new SelectSetting('feedUnbuilt', 'slow', [new SelectOption(0, 'slow', 'Slow')]));
    expect(() => tabSelectChannel.sendEvent(new TabSelectEvent('jog', document.createElement('div')))).not.toThrow();
  });
});
