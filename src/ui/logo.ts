// The TouchNC logo ("Tap Mill": an end mill touching down, with touch ripples), black on the UI's light blue.
// Source: images/logo.svg

export const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><defs><clipPath id="tnc-logo-flutes"><rect x="104" y="108" width="48" height="74" rx="4"/></clipPath></defs><rect x="8" y="8" width="240" height="240" rx="56" fill="#add8e6"/><g fill="none" stroke="#000" stroke-linecap="round"><path d="M70 200 A58 16 0 0 0 186 200" stroke-width="7" opacity=".3"/><path d="M92 196 A36 10 0 0 0 164 196" stroke-width="7" opacity=".65"/></g><rect x="108" y="36" width="40" height="80" rx="10" fill="#000"/><rect x="104" y="108" width="48" height="74" rx="4" fill="#000"/><g clip-path="url(#tnc-logo-flutes)" stroke="#add8e6" stroke-width="9" stroke-linecap="round"><path d="M92 132 L164 104"/><path d="M92 156 L164 128"/><path d="M92 180 L164 152"/><path d="M92 204 L164 176"/></g><rect x="104" y="180" width="48" height="10" rx="5" fill="#000"/></svg>';

/**
 * The logo as an inline SVG element of the given size. With `tight`, only the end mill and ripples,
 * cropped close (for places that already have the light-blue background, like the sidebar).
 */
export function logoSvg(size: string, tight = false): SVGSVGElement {
  const holder = document.createElement('div');
  holder.innerHTML = LOGO_SVG;
  const svg = holder.firstElementChild as SVGSVGElement;
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  if (tight) {
    svg.setAttribute('viewBox', '34 22 188 204');
    // the rounded background tile: the first top-level rect (not the flutes' clip rect inside <defs>)
    svg.querySelector(':scope > rect')?.remove();
  }
  return svg;
}
