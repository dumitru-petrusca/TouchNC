import type {TabPage} from './tabs';

/** The tabs a machine type (mill, lathe) has: null for a tab it does not have. */
export interface MachineUI {
  manualTab(): TabPage | null;
  programTab(): TabPage | null;
  camTab(): TabPage | null;
  toolsTab(): TabPage | null;
  feedsTab(): TabPage | null;
}
