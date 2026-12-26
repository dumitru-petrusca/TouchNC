/**
 * FluidNC's reset/startup banner, e.g. `Grbl 3.9 [FluidNC v3.9.6 (simulator) '$' for help]`. TouchNC
 * detects resets by its `Grbl ` prefix (socket.ts) but never shows that word: these helpers turn the
 * banner into the text the operator sees ([R7], [M93]).
 */

/** The firmware part of the banner (`FluidNC v3.9.6 (simulator)`), or undefined when it has none. */
export function bannerFirmware(banner: string): string | undefined {
  const m = banner.match(/\[\s*(FluidNC\b[^\]]*)\]/i);
  if (!m) return undefined;
  const text = m[1].replace(/'\$'\s*for help/i, '').replace(/\s+/g, ' ').trim();
  return text || undefined;
}

/** [M93] The messages-log line for a controller reset: `FluidNC v3.9.6 (simulator) reset`, else `Controller reset`. */
export function resetLogMessage(banner: string): string {
  const firmware = bannerFirmware(banner);
  return firmware ? `${firmware} reset` : 'Controller reset';
}

/**
 * [M93] The Flight Recorder's reset event and trigger label: `Controller reset (FluidNC v3.9.6)`
 * (name and version only), else `Controller reset`.
 */
export function resetEventLabel(banner: string): string {
  const firmware = bannerFirmware(banner);
  const short = firmware?.match(/^\S+(?:\s+v?\d[^\s(]*)?/)?.[0];
  return short ? `Controller reset (${short})` : 'Controller reset';
}

/** Whether `text` is a raw controller banner (as stored by older Flight Recorder logs). */
export function isRawBanner(text: string): boolean {
  return text.startsWith('Grbl ');
}
