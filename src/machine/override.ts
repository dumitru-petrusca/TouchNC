import {Content, panel} from '../ui/ui';
import {sendCommand} from '../http/http';
import {css, cssClass} from '../ui/commonStyles';
import {btnIcon, button, getButtonValueAsString} from '../ui/button';
import {Icon} from '../ui/icons';
import {currentState, runningOrHeld} from './machine';
import {isMmMode} from './modal';
import {followMachine, LastShown, setControlsEnabled, setText} from '../ui/stateView';

const override = (label: Content, value: string, help: string) => {
  return button('', label, help, btnOverride, value)
}

/**
 * Vertical feed and spindle override controls, with optional viewer buttons stacked underneath.
 * The middle buttons show the actual feed and spindle speed with their override ("F 300 · 100%");
 * the override buttons only work while a program runs.
 */
export function createOverridesPanel(extra?: HTMLElement, header?: HTMLElement) {
  const feedLabel = button('feed-ovr', 'F 0 \u00b7 100%', 'Feed rate and override (tap to reset the override)', btnFeedOvrCancel);
  const spindleLabel = button('spindle-ovr', 'S 0 \u00b7 100%', 'Spindle speed and override (tap to reset the override)', btnSpindleOvrCancel);
  const feed =
    panel('ovr-feed', overrideWidgetClass, [
      override(btnIcon(Icon.down), '\x92', 'Decrease feedrate by 10%'),
      feedLabel,
      override(btnIcon(Icon.up), '\x91', 'Increase feedrate by 10%'),
    ]);
  const spindle =
    panel('ovr-spindle', overrideWidgetClass, [
      override(btnIcon(Icon.down), '\x9b', 'Decrease spindle speed by 10%'),
      spindleLabel,
      override(btnIcon(Icon.up), '\x9a', 'Increase spindle speed by 10%')
    ]);
  const running = new LastShown<boolean>();
  followMachine(() => {
    const state = currentState;
    setText(feedLabel, `F ${feedText(state.feedRate, isMmMode())} \u00b7 ${state.ovr.feed}%`);
    setText(spindleLabel, `S ${state.spindleSpeed || 0} \u00b7 ${state.ovr.spindle}%`);
    if (running.changed(runningOrHeld(state))) {
      setControlsEnabled(feed, runningOrHeld(state));
      setControlsEnabled(spindle, runningOrHeld(state));
    }
  }, 'overrides');
  const items: HTMLElement[] = [];
  if (header) items.push(header);
  items.push(feed, spindle);
  if (extra) items.push(extra);
  return panel('ovr-controls', overrideColumnClass, items);
}

/** A feed rate (mm/min) in the current units: whole mm/min, or in/min to one decimal. */
function feedText(feedRate: number, mm: boolean): string {
  return mm ? Number(feedRate || 0).toFixed(0) : (Number(feedRate || 0) / 25.4).toFixed(1);
}

const btnOverride = (event: Event) => sendCommand(getButtonValueAsString(event));
const btnFeedOvrCancel = (event: Event) => sendCommand('\x90');
const btnSpindleOvrCancel = (event: Event) => sendCommand('\x99');

const overrideColumnClass = cssClass("overrideColumn", css`
  display: grid;
  grid-auto-rows: max-content;
  gap: 10px;
  align-content: start;
  overflow-y: auto;
  min-height: 0;
  width: 100%;
`)

const overrideWidgetClass = cssClass("overrideWidget", css`
  display: grid;
  grid-template-columns: 38px minmax(0, 1fr) 38px;
  width: 100%;
  max-width: 100%;
`)

cssClass("overrideWidget .btn", css`
  font-size: var(--text-small);
  white-space: nowrap;
`)