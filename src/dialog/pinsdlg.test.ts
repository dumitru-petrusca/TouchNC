import {processMachineState} from '../machine/machine';
import {machineSettings} from '../config/machinesettings';
import {closeModal} from './modaldlg';
import {PIN_GROUPS, PinsDialog} from './pinsdlg';
import {statusReportChannel} from '../events/eventbus';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

describe('PinsDialog', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    machineSettings.settings = undefined;
    processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
  });

  afterEach(() => {
    while (document.getElementById('pins-modal')) {
      closeModal('');
    }
    machineSettings.settings = undefined;
    document.body.innerHTML = '';
  });

  test('renders all FluidNC input pins, configured GPIOs, live states, and latched history', () => {
    machineSettings.settings = machineSettings.parseSettings(`
axes:
  x:
    motor0:
      limit_neg_pin: gpio.36:low
probe:
  pin: gpio.32:pu:low
control:
  estop_pin: gpio.34:low
`);
    new PinsDialog();

    const allCodes = PIN_GROUPS.flatMap(g => g.pins.map(p => p.code));
    expect(allCodes.length).toBe(19);
    for (const code of allCodes) {
      expect(document.getElementById(`pin-card-${code}`)).not.toBeNull();
    }

    const xCard = document.getElementById('pin-card-X')!;
    const yCard = document.getElementById('pin-card-Y')!;
    const pCard = document.getElementById('pin-card-P')!;
    const clearBtn = document.getElementById('pins-clear') as HTMLButtonElement;

    expect(xCard.textContent).toContain('gpio.36:low');
    expect(xCard.classList.contains('pinCardUnconfigured')).toBe(false);
    expect(yCard.classList.contains('pinCardUnconfigured')).toBe(true);
    expect(pCard.textContent).toContain('gpio.32:pu:low');
    expect(document.getElementById('pin-card-E')!.textContent).toContain('gpio.34:low');
    expect(document.getElementById('pins-summary')!.textContent).toBe('All inactive');
    expect(clearBtn.disabled).toBe(true);

    // Trigger X limit (alert/red) and Probe (ok/green) live
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|Pn:XP>');
    expect(xCard.classList.contains('pinCardAlert')).toBe(true);
    expect(pCard.classList.contains('pinCardOk')).toBe(true);
    expect(document.getElementById('pins-summary')!.textContent).toBe('Active: X P');

    // Release pins -> both remain latched as "seen" so intermittent glitches are caught
    processMachineState('<Idle|MPos:0,0,0|FS:0,0>');
    expect(xCard.classList.contains('pinCardAlert')).toBe(false);
    expect(xCard.classList.contains('pinCardSeen')).toBe(true);
    expect(pCard.classList.contains('pinCardSeen')).toBe(true);
    expect(clearBtn.disabled).toBe(false);

    // Clear resets latched state
    clearBtn.click();
    expect(xCard.classList.contains('pinCardSeen')).toBe(false);
    expect(pCard.classList.contains('pinCardSeen')).toBe(false);
    expect(clearBtn.disabled).toBe(true);
  });

  test('displays unknown pin letters and cleans up on close', () => {
    new PinsDialog();
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|Pn:Q>');
    expect(document.getElementById('pins-extra')!.style.display).toBe('');
    expect(document.getElementById('pins-extra-grid')!.textContent).toContain('Pin Q');

    document.getElementById('pins-close')!.click();
    expect(document.getElementById('pins-modal')).toBeNull();
  });
});

describe('PinsDialog shell', () => {
  afterEach(() => {
    while (document.getElementById('pins-modal')) {
      closeModal('');
    }
    document.body.innerHTML = '';
  });

  test('Escape closes it and stops the live updates', () => {
    const unregister = jest.spyOn(statusReportChannel, 'unregister');
    new PinsDialog();
    expect(document.querySelector('#pins-dialog .titleText')!.textContent).toBe('Input Pins');
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
    expect(document.getElementById('pins-modal')).toBeNull();
    expect(unregister).toHaveBeenCalledTimes(1);
  });
});
