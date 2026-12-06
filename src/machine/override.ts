import {Content, panel, spacer} from '../ui/ui';
import {sendCommand} from '../http/http';
import {css, cssClass} from '../ui/commonStyles';
import {btnIcon, button, getButtonValueAsString} from '../ui/button';
import {Icon} from '../ui/icons';

const override = (label: Content, value: string, help: string) => {
  return button('', label, help, btnOverride, value)
}

/** The feed and spindle override buttons; `extra` (e.g. the G-code viewer's buttons) goes at the end of the row. */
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
  // With the viewer buttons the row is packed edge to edge; without them the two widgets are kept apart.
  return extra
    ? panel('ovr-controls', overrideRowWithExtraClass, [feed, spindle, extra])
    : panel('ovr-controls', overrideRowClass, [feed, spacer(5), spindle]);
}

const btnOverride = (event: Event) => sendCommand(getButtonValueAsString(event));
const btnFeedOvrCancel = (event: Event) => sendCommand('\x90');
const btnSpindleOvrCancel = (event: Event) => sendCommand('\x99');

const overrideRowClass = cssClass("overrideRow", css`
  display: grid;
  grid-template-columns: 6fr 1fr 6fr;
  gap: 10px;
  width: 100%;
  max-width: 100%;
`)

const overrideRowWithExtraClass = cssClass("overrideRowWithExtra", css`
  display: grid;
  grid-template-columns: 5fr 5fr 12fr;
  gap: 6px;
  width: 100%;
  max-width: 100%;
`)

const overrideWidgetClass = cssClass("overrideWidget", css`
  display: grid;
  grid-template-columns: 1fr 10fr 1fr;
  width: 100%;
  max-width: 100%;
`)