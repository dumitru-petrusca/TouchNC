import '../ui/ui';
import '../ui/icons';
import '../ui/button';

jest.mock('../ui/numpad', () => ({
  NumpadType: {INTEGER: 0, FLOAT: 1, IP: 2},
  Numpad: jest.fn(),
}));

import {Numpad} from '../ui/numpad';
import {closeModal, getActiveModal} from '../dialog/modaldlg';
import {bandsButton, displayBands, formatBands, parseBands} from './bandsdialog';
import {bandsText, sparse, string_} from './settings';

const byId = (id: string) => document.getElementById(id) as HTMLElement;
const btn = (id: string) => byId(id) as HTMLButtonElement;
const text = (id: string) => byId(id)?.textContent ?? '';

/** Enters a value through the field's numpad (the Numpad mock hands over its `set` callback). */
function enter(id: string, value: string) {
  btn(id).click();
  const calls = (Numpad as unknown as jest.Mock).mock.calls;
  calls[calls.length - 1][2](value);
}

const rows = () => byId('bands-rows').querySelectorAll('[id^=band-mean-]').length;

describe('resonance bands value ([C2], [R400])', () => {
  test('[E423] [R400] reads <mean>+-<range> and <lo>-<hi> bands; keeps what it does not understand', () => {
    expect(parseBands('16.85+-1, 180-200  .5+-0.25 foo 5+-5 20-10')).toEqual({
      bands: [{mean: 16.85, range: 1}, {mean: 190, range: 10}, {mean: 0.5, range: 0.25}],
      unknown: ['foo', '5+-5', '20-10'],
    });
    expect(parseBands('')).toEqual({bands: [], unknown: []});
  });

  test('[E423] [R400] writes <mean>+-<range> bands, lowest first, to 0.01 mm/min', () => {
    expect(formatBands([{mean: 190, range: 10}, {mean: 16.854, range: 1}], ['foo'])).toBe('16.85+-1 190+-10 foo');
    expect(formatBands([])).toBe('');
  });

  test('[R400] shows ± for +- and reads ± as mean and range', () => {
    expect(displayBands('16.85+-1 190+-10')).toBe('16.85±1 190±10');
    expect(parseBands('16.85±1').bands).toEqual([{mean: 16.85, range: 1}]);
  });
});

describe('BandsDialog ([U116], [R400])', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    while (getActiveModal()) closeModal();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    while (getActiveModal()) closeModal();
  });

  const open = (value: string) => {
    const setting = sparse(bandsText(string_('/axes/x/resonance_bands_mm_per_min', '', 0, 256)));
    setting.setValue(value);
    const set = jest.fn();
    const row = bandsButton('Resonance Bands (mm/min)', setting, set);
    document.body.appendChild(row);
    row.click();
    return {row, set, setting};
  };

  test('[E423] [R400] lists the bands; mean and range are edited with the numpad; Ok writes the canonical value', () => {
    const {row, set} = open('180-200 16.85+-1');
    expect(byId('bands-dialog').textContent).toContain('X Resonance Bands (mm/min)');
    expect(rows()).toBe(2);
    expect(byId('band-mean-1').textContent).not.toContain('Mean');
    expect(text('band-mean-1')).toContain('190 mm/min');
    expect(text('band-range-1')).toContain('10 mm/min');
    enter('band-mean-2', '16.5');
    enter('band-range-2', '0.754');
    expect(text('band-mean-2')).toContain('16.5 mm/min');
    expect(text('band-range-2')).toContain('0.75 mm/min');
    btn('bands-ok').click();
    expect(set).toHaveBeenCalledWith('16.5+-0.75 190+-10');
    expect(row.textContent).toContain('16.5±0.75 190±10');  // shown with ±
    expect(getActiveModal()).toBeFalsy();
  });

  test('[R400] values that would put a band at or below 0 mm/min are refused', () => {
    open('16.85+-1');
    enter('band-range-1', '16.85');  // mean - range = 0
    enter('band-range-1', '-1');
    enter('band-range-1', 'x');
    expect(text('band-range-1')).toContain('1 mm/min');
    enter('band-mean-1', '1');  // 1 - 1 = 0
    expect(text('band-mean-1')).toContain('16.85 mm/min');
  });

  test('[R400] Add band adds one above the highest (or at 100 mm/min); remove deletes one; an empty list writes nothing', () => {
    const {set} = open('');
    expect(text('bands-empty')).toContain('No bands');
    btn('band-add').click();
    expect(btn('band-add').parentElement).toBe(btn('bands-cancel').parentElement);  // footer, before Cancel
    expect(btn('band-add').nextElementSibling).toBe(btn('bands-cancel'));
    expect(text('band-mean-1')).toContain('100 mm/min');
    expect(text('band-range-1')).toContain('5 mm/min');
    btn('band-add').click();
    expect(text('band-mean-2')).toContain('200 mm/min');
    btn('band-remove-1').click();
    expect(rows()).toBe(1);
    expect(text('band-mean-1')).toContain('200 mm/min');
    btn('band-remove-1').click();
    btn('bands-ok').click();
    expect(set).toHaveBeenCalledWith('');
  });

  test('[R400] Cancel changes nothing; text it does not understand is shown and kept', () => {
    const {set} = open('16.85+-1 fast');
    expect(text('bands-kept')).toBe('Kept as written: fast');
    btn('band-remove-1').click();
    btn('bands-cancel').click();
    expect(set).not.toHaveBeenCalled();
    btn('/axes/x/resonance_bands_mm_per_min').click();
    expect(rows()).toBe(1);
    btn('bands-ok').click();
    expect(set).toHaveBeenCalledWith('16.85+-1 fast');
  });

  test('[R400] a value longer than FluidNC takes cannot be written', () => {
    open(Array.from({length: 17}, (_, i) => `${10000 + i * 100}.55+-12.25`).join(' '));
    expect(text('bands-too-long')).toContain('at most 256 characters');
    expect(btn('bands-ok').disabled).toBe(true);
    btn('band-remove-1').click();
    expect(btn('bands-ok').disabled).toBe(false);
  });
});
