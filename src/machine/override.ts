import {Content, panel} from '../ui/ui';
import {sendCommand} from '../http/http';
import {css, cssClass} from '../ui/commonStyles';
import {btnIcon, button, getButtonValueAsString} from '../ui/button';
import {Icon} from '../ui/icons';

const override = (label: Content, value: string, help: string) => {
  return button('', label, help, btnOverride, value)
}

/** Vertical feed and spindle override controls, with optional viewer buttons stacked underneath. */
export function createOverridesPanel(extra?: HTMLElement) {
  const feed =
    panel('ovr-feed', overrideWidgetClass, [
      override(btnIcon(Icon.down), '\x92', 'Decrease feedrate by 10%'),
      button('feed-ovr', 'F 0 \u00b7 100%', 'Feed rate and override (tap to reset the override)', btnFeedOvrCancel),
      override(btnIcon(Icon.up), '\x91', 'Increase feedrate by 10%'),
    ]);
  const spindle =
    panel('ovr-spindle', overrideWidgetClass, [
      override(btnIcon(Icon.down), '\x9b', 'Decrease spindle speed by 10%'),
      button('spindle-ovr', 'S 0 \u00b7 100%', 'Spindle speed and override (tap to reset the override)', btnSpindleOvrCancel),
      override(btnIcon(Icon.up), '\x9a', 'Increase spindle speed by 10%')
    ]);
  return panel('ovr-controls', overrideColumnClass, extra ? [feed, spindle, extra] : [feed, spindle]);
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