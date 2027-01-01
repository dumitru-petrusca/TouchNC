import { element, panel } from '../ui/ui';
import { css, cssClass } from '../ui/commonStyles';
import { numFieldButton, numFieldInlineClass, numFieldInlineLabelClass, numFieldInlineLabelledClass, numFieldInlineValueClass } from '../ui/controls';
import { NumpadType } from '../ui/numpad';
import { btnIcon, button } from '../ui/button';
import { Icon } from '../ui/icons';
import { beep } from '../ui/feedback';
import { DialogShell, dialogButton } from '../dialog/dialogShell';
import { Consumer } from '../common/common';
import { StringSetting } from './settings';

/**
 * The feed bands of an axis's `resonance_bands_mm_per_min` ([R400], [C2]): each band is a mean feed
 * and a range (half its width), in mm/min.
 */
export interface FeedBand {
  mean: number
  range: number
}

/** The highest feed a band may reach (FluidNC's max_rate_mm_per_min limit). */
const MAX_FEED = 250000;

/** A feed to 0.01 mm/min, trailing zeros trimmed: `16.85`, `1`, `1057.5`. */
const fmt = (f: number) => String(Math.round(f * 100) / 100);
const round = (f: number) => Math.round(f * 100) / 100;

/**
 * Reads a `resonance_bands_mm_per_min` value: bands separated by spaces or commas, each
 * `<mean>+-<range>` or `<lo>-<hi>` (`hi > lo`) ([C2]). What is not a band is returned as written.
 */
export function parseBands(value: string): { bands: FeedBand[], unknown: string[] } {
  const bands: FeedBand[] = [];
  const unknown: string[] = [];
  const num = '(\\d+(?:\\.\\d*)?|\\.\\d+)';
  const meanRange = new RegExp(`^${num}(?:\\+-|\u00b1)${num}$`);
  const loHi = new RegExp(`^${num}-${num}$`);
  for (const token of value.split(/[\s,]+/).filter(t => t != '')) {
    let m = token.match(meanRange);
    if (m && parseFloat(m[2]) > 0 && parseFloat(m[1]) - parseFloat(m[2]) > 0) {
      bands.push({ mean: parseFloat(m[1]), range: parseFloat(m[2]) });
      continue;
    }
    m = token.match(loHi);
    if (m && parseFloat(m[2]) > parseFloat(m[1]) && parseFloat(m[1]) > 0) {
      const lo = parseFloat(m[1]), hi = parseFloat(m[2]);
      bands.push({ mean: round((lo + hi) / 2), range: round((hi - lo) / 2) });
      continue;
    }
    unknown.push(token);
  }
  return { bands, unknown };
}

/** The canonical value: `<mean>+-<range>` bands, lowest mean first, then anything kept as written ([R400]). */
export function formatBands(bands: FeedBand[], unknown: string[] = []): string {
  return [...[...bands].sort((a, b) => a.mean - b.mean).map(b => `${fmt(b.mean)}+-${fmt(b.range)}`), ...unknown].join(' ');
}

/**
 * The bands dialog ([U116], [R400]): one row per band with its mean and range (numpad fields) and a
 * remove button; `Add band`, `Cancel` and `Ok` in the footer. `Ok` writes the value, `Cancel`
 * changes nothing.
 */
export class BandsDialog {
  private readonly bands: FeedBand[]
  private readonly unknown: string[]
  private readonly body: HTMLElement
  private readonly ok: HTMLButtonElement
  private readonly shell: DialogShell

  constructor(title: string, private readonly setting: StringSetting, set: Consumer<string>) {
    const parsed = parseBands(setting.getValue() ?? '');
    this.bands = parsed.bands;
    this.unknown = parsed.unknown;
    this.body = panel('bands-body', bodyClass);
    this.ok = dialogButton('bands-ok', 'Ok', () => {
      set(this.value());
      this.shell.close();
    }, 'primary');
    // Cancel, Escape and a tap outside close it without a change
    this.shell = new DialogShell({
      title,
      body: this.body,
      id: 'bands-modal',
      contentId: 'bands-dialog',
      size: 'large',
      contentCss: dialogClass,
      actions: [
        dialogButton('band-add', 'Add band', () => this.add()),
        dialogButton('bands-cancel', 'Cancel', () => this.shell.close()),
        this.ok,
      ],
    });
    this.render();
  }

  value(): string {
    return formatBands(this.bands, this.unknown);
  }

  private render() {
    const rows = this.bands.length
      ? this.bands.map((b, i) => this.row(b, i))
      : [element('div', 'bands-empty', emptyClass, 'No bands: the planner uses every feed')];
    const notes: HTMLElement[] = [];
    if (this.unknown.length) {
      notes.push(element('div', 'bands-kept', noteClass, `Kept as written: ${this.unknown.join(' ')}`));
    }
    const tooLong = this.value().length > this.setting.max;
    if (tooLong) {
      notes.push(element('div', 'bands-too-long', noteClass, `Too long for FluidNC (at most ${this.setting.max} characters)`));
    }
    this.ok.disabled = tooLong;
    this.body.replaceChildren(panel('bands-rows', rowsClass, rows), ...notes);
  }

  private row(b: FeedBand, i: number): HTMLElement {
    const n = i + 1;
    const mean = numFieldButton({
      id: `band-mean-${n}`, title: `Band ${n} mean feed (mm/min)`, type: NumpadType.FLOAT,
      valueText: `${fmt(b.mean)} mm/min`,
      getNumpadValue: () => fmt(b.mean),
      // refused (the field keeps its value) unless the band stays above 0 mm/min
      onCommit: raw => {
        const v = round(parseFloat(raw));
        if (isFinite(v) && v - b.range > 0 && v + b.range <= MAX_FEED) b.mean = v;
        this.render();
      },
      css: fieldClass,
    });
    const range = numFieldButton({
      id: `band-range-${n}`, label: '\u00b1', title: `Band ${n} range (mm/min either side of the mean)`, type: NumpadType.FLOAT,
      valueText: `${fmt(b.range)} mm/min`,
      getNumpadValue: () => fmt(b.range),
      onCommit: raw => {
        const v = round(parseFloat(raw));
        if (isFinite(v) && v > 0 && b.mean - v > 0 && b.mean + v <= MAX_FEED) b.range = v;
        this.render();
      },
      css: fieldClass,
    });
    const remove = button(`band-remove-${n}`, btnIcon(Icon.trash), `Remove band ${n}`, () => {
      this.bands.splice(i, 1);
      this.render();
    }, '', removeClass);
    return panel(`band-${n}`, rowClass, [
      element('span', '', bandLabelClass, `Band ${n}`),
      mean,
      range,
      remove,
    ]);
  }

  /** A new band above the highest one (twice its mean), or at 100 mm/min; ± 5 % of its mean. */
  private add() {
    const top = this.bands.reduce((m, b) => Math.max(m, b.mean), 0);
    const mean = top > 0 ? round(Math.min(top * 2, MAX_FEED / 1.1)) : 100;
    this.bands.push({ mean, range: Math.max(0.01, round(mean * 0.05)) });
    this.render();
  }
}

/** The Settings row for a bands setting: its value, opening the bands dialog ([R400]). */
/** The value as shown: `16.85±1` (the config itself keeps the ASCII `16.85+-1`). */
export const displayBands = (value: string) => value.replace(/\+-/g, '\u00b1');

export function bandsButton(title: string, setting: StringSetting, set: Consumer<string>): HTMLButtonElement {
  const id = setting.path;
  const lbl = element('span', `${id}_label`, numFieldInlineLabelClass, title);
  const val = element('span', '', numFieldInlineValueClass, displayBands(setting.stringValue()));
  const btn = element('button', id, numFieldInlineClass.plus(numFieldInlineLabelledClass), [lbl, val]) as HTMLButtonElement;
  btn.type = 'button';
  btn.title = title;
  btn.onclick = () => {
    beep();
    const axis = id.match(/^\/axes\/([a-z])\//i)?.[1]?.toUpperCase();
    new BandsDialog(axis ? `${axis} ${title}` : title, setting, value => {
      val.textContent = displayBands(value);
      set(value);
    });
  };
  return btn;
}

const dialogClass = cssClass("bandsDialog", css`
  width: min(760px, 96vw);
`);

const bodyClass = cssClass("bandsBody", css`
  display: flex;
  flex-direction: column;
  gap: 12px;
`);

const rowsClass = cssClass("bandsRows", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 50vh;
  overflow-y: auto;
`);

const rowClass = cssClass("bandsRow", css`
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
`);

const bandLabelClass = cssClass("bandsRowLabel", css`
  font-size: var(--text-sm);
  opacity: 0.8;
  white-space: nowrap;
`);

const fieldClass = cssClass("bandsField", css`
  min-height: var(--ctrl-md);
`);

const removeClass = cssClass("bandsRemove", css`
  min-width: var(--ctrl-md);
  min-height: var(--ctrl-md);
`);

const emptyClass = cssClass("bandsEmpty", css`
  font-size: var(--text-sm);
  opacity: 0.7;
`);

const noteClass = cssClass("bandsNote", css`
  font-size: var(--text-sm);
  color: var(--warning);
`);
