/**
 * Jogging configuration shared by the preferences (which jog-rate settings exist) and the jog panel
 * (which speed buttons it shows). Kept in its own module, with no imports, so preferences.ts does
 * not have to import the jog panel UI.
 */

/** When true, jogging is keyboard-only: five speed buttons, no on-screen jog arrows. */
export const KEYBOARD_JOGGING_ONLY = true
