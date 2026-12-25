import {connectionChannel} from '../events/eventbus';
import {isOffline} from '../http/connection';
import { axesDROPanel, compactAxesDRO, toolsDROStrip } from './dro';
import { createOverridesPanel } from '../machine/override';
import { panel, unsafeWhileRunning } from './ui';
import { tabletTabClass } from './commonStyles';
import { toolPathPanel } from './program';
import { display } from '../toolpath/display';
import { toolHoldersButton, toolsPanel } from './toolsPage';
import { toolsExportButton, toolsImportButton } from './toolsExport';
import { row } from './panel';
import { MachineUI } from "./machine";
import { TabPage } from './tabs';
import { navBar } from './navBar';

import {manualPage} from './conversational';
import {camPage} from './camPage';
import {feedsPanel} from './conversational/feedsPage';

/** The mill Manual tab's nav bar: tapping the machine state unlocks an alarm; no Run button ([P1]). */
const millNavBar = () => navBar({stateUnlocksAlarm: true, hideRun: true});

export class MillUI implements MachineUI {

  manualTab(): TabPage | null {
    // MDI and manual operations fill the page; messages live in the global sidebar drawer.
    // The page's milling ops offer the run button's action (run the generated program).
    const page = manualPage();
    const dro = axesDROPanel();
    const tab = panel('tablettab', tabletTabClass, [
      millNavBar(),
      dro.element,
      unsafeWhileRunning(page.content),
    ])
    tab.style.gridTemplateRows = 'auto auto minmax(0, 1fr)'
    return {content: tab, primaryAction: page.primaryAction, anchor: dro.positions}
  }

  programTab(): TabPage | null {
    // Simplified Program nav bar (no manual DRO/jog rows above): 3D viewer gets the full height on
    // the left; compact read-only DRO + feed/spindle overrides + viewer controls sit on the right.
    const nav = navBar({stateUnlocksAlarm: true, program: true});
    const body = row('program-body')
      .overflow("hidden").maxWidth("100%").maxHeight("100%")
      .add("minmax(0, 1fr)", toolPathPanel())
      .add("242px", createOverridesPanel(display.toolbar(), compactAxesDRO()))
      .build();
    body.style.minHeight = '0';
    const tab = panel('tablettab', tabletTabClass, [
      nav,
      body,
    ])
    tab.style.gridTemplateRows = 'auto minmax(0, 1fr)'
    return {content: tab, anchor: nav}
  }

  camTab(): TabPage | null {
    // No nav bar, DRO or jog panel: the whole page is for the model, the viewer and the assistant.
    return camPage();
  }

  toolsTab(): TabPage | null {
    // Single combined Tools top bar (tool, units, XYZ + inline jog, fullscreen)
    // directly above the full-height tool table body.
    const nav = navBar({
      stateUnlocksAlarm: true, tools: true, toolsContent: toolsDROStrip(), toolsActions: [toolsImportButton(), toolsExportButton(), toolHoldersButton()],
    });
    // A stale Run/Hold must not lock the local draft. Reapply the normal lock on reconnect.
    const body = unsafeWhileRunning(toolsPanel(), !isOffline());
    connectionChannel.register(connected => unsafeWhileRunning(body, connected), 'tools-lock');
    const tab = panel('tablettab', tabletTabClass, [nav, body])
    tab.style.gridTemplateRows = 'auto minmax(0, 1fr)'
    return {content: tab, anchor: nav}
  }

  feedsTab(): TabPage | null {
    // Full-height Feeds & Speeds table; usable offline, locked while running when connected.
    const body = unsafeWhileRunning(feedsPanel(), !isOffline());
    connectionChannel.register(connected => unsafeWhileRunning(body, connected), 'feeds-lock');
    const tab = panel('tablettab', tabletTabClass, [body]);
    tab.style.gridTemplateRows = 'minmax(0, 1fr)';
    return {content: tab};
  }
}
