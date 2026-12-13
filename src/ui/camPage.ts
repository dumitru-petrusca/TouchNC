import {panel, toggleFullscreen, unsafeWhileRunning} from './ui';
import {btnIcon, button} from './button';
import {Icon} from './icons';
import {css, cssClass, tabletTabClass} from './commonStyles';
import {modalChannel} from '../events/eventbus';
import {StepPanel} from './conversational/stepPanel';
import type {TabPage} from './tabs';

/**
 * The CAM tab ([U61], [R96]): no nav bar, DRO or jog panel, so the model gets the space. A top
 * bar with Open Local / Open SD / Clear, Generate G-code and Fullscreen, then the STEP viewport beside the Assistant / Inspect
 * column. Locked while a program runs ([I1]).
 */
export function camPage(): TabPage {
  const step = new StepPanel();
  step.setVisible(true);

  const viewport = panel('cam-viewport', viewportClass, [step.previewElement]);
  const body = panel('cam-body', bodyClass, [viewport, step.setup]);
  // Fullscreen stays usable while a program runs ([R16]), so it sits outside the locked file bar
  const fullscreen = button('cam-fullscreen', btnIcon(Icon.fullscreen), 'Toggle Fullscreen', toggleFullscreen,
      '', fullscreenBtnClass);
  const topBar = panel('cam-top-bar', topBarClass, [unsafeWhileRunning(step.fileBar), fullscreen]);
  const tab = panel('tablettab', tabletTabClass, [
    topBar,
    unsafeWhileRunning(body),
  ]);
  tab.style.gridTemplateRows = 'auto minmax(0, 1fr)';

  // dimensions are shown in the controller's units (G20/G21)
  modalChannel.register(e => {
    if (e.unitsChanged()) {
      step.refresh();
    }
  }, 'cam-page');

  return {content: tab, onSelect: () => step.activate()};
}

const bodyClass = cssClass("camBody", css`
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(380px, 0.42fr);
  gap: 10px;
  min-height: 0;
`)

const viewportClass = cssClass("camViewport", css`
  position: relative;
  min-height: 0;
  overflow: hidden;
  border: 0.05rem solid var(--border);
`)

const topBarClass = cssClass("camTopBar", css`
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 10px;
  align-items: stretch;
`)

const fullscreenBtnClass = cssClass("camFullscreenBtn", css`
  width: 60px;
  height: 48px;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
`)
