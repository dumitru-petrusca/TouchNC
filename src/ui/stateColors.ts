/**
 * Colours of the machine states, shared by the state button and the run button, so the state can
 * be read from across the shop: Idle green, moving blue, held amber, alarm red, check purple.
 */
/** The look of the state button while the controller is not connected ([R220], [P3]). */
export const CONNECTING_STATE = 'Connecting';

export interface StateColors {
  background: string
  color: string
}

export function stateColors(state: string): StateColors {
  switch (state) {
    case 'Idle':
      return {background: '#c4ebc4', color: 'black'};
    case 'Run':
    case 'Jog':
    case 'Home':
      return {background: '#2f74d0', color: 'white'};
    case 'Hold':
    case 'Door0':
    case 'Door1':
      return {background: '#ffc433', color: 'black'};
    case 'Alarm':
      return {background: '#d93636', color: 'white'};
    case 'Check':
      return {background: '#b99cf0', color: 'black'};
    case 'Sleep':
      return {background: '#c8c8c8', color: 'black'};
    case CONNECTING_STATE:
      return {background: '#6c757d', color: 'white'};
  }
  return {background: '', color: ''};
}

/** Paints an element with the colours of a state ('' restores the default look). */
export function paintState(e: HTMLElement, state: string) {
  const c = stateColors(state);
  e.style.backgroundColor = c.background;
  e.style.color = c.color;
}
