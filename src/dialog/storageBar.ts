import {panel} from '../ui/ui';
import {storageDangerClass, storageFillClass, storageTrackClass, storageWarnClass} from './dialogStyles';

export interface StorageUsage {
  used: number
  total: number
  free: number
  /** Whole percent used, 0 when the total is unknown. */
  percent: number
}

/** Used, free and percent used, with the numbers clamped to 0..total. */
export function storageUsage(used: number, total: number): StorageUsage {
  total = Math.max(0, total);
  used = Math.max(0, Math.min(total, used));
  return {used, total, free: total - used, percent: total > 0 ? Math.round((used / total) * 100) : 0};
}

/** A storage usage bar: blue, amber from 75 % used, red from 90 %. Update it with setStorageBar(). */
export function storageBar(used: number = 0, total: number = 0): HTMLElement {
  const bar = panel('', storageTrackClass, panel('', storageFillClass));
  setStorageBar(bar, used, total);
  return bar;
}

/** Shows new numbers in a bar made by storageBar(); returns the clamped usage for the caller's text. */
export function setStorageBar(bar: HTMLElement, used: number, total: number): StorageUsage {
  const usage = storageUsage(used, total);
  const fill = bar.firstElementChild as HTMLElement;
  fill.style.width = `${usage.percent}%`;
  fill.classList.toggle(storageWarnClass.name, usage.percent >= 75 && usage.percent < 90);
  fill.classList.toggle(storageDangerClass.name, usage.percent >= 90);
  return usage;
}
