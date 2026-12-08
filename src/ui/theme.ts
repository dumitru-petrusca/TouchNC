/**
 * Light and dark themes. The colours are CSS variables (defined in commonStyles.ts); the theme is
 * chosen in Preferences and also kept in localStorage, so it applies before the controller connects.
 */
import {themeChannel} from '../events/eventbus';

const STORAGE_KEY = 'touchnc.theme';

export const THEMES = ['Light', 'Dark'];

export function applyTheme(theme: string) {
  const dark = theme == 'Dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  localStorage.setItem(STORAGE_KEY, dark ? 'Dark' : 'Light');
  themeChannel.sendEvent(dark ? 'Dark' : 'Light');
}

/** The theme used last time (or Light). */
export function savedTheme(): string {
  return (typeof localStorage != 'undefined' && localStorage.getItem(STORAGE_KEY)) || 'Light';
}

/** The value of a theme CSS variable, e.g. cssVar('--viewer-bg'). */
export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
