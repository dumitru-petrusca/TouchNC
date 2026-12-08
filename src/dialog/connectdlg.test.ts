import {ConnectDialog, enableUI, parseFirmwareData} from './connectdlg';
import {MILL} from '../machine/machine';
import {closeModal, getActiveModal} from './modaldlg';

test('parseFirmwareData', () => {
  let fw = parseFirmwareData("FW version: FluidNC v3.9.6 (my-changes-2-a524054c-dirty) # FW target:grbl-embedded  # FW HW:Direct SD  # primary sd:none # secondary sd:none  # authentication:no # webcommunication: Sync: 81 # hostname:demo # meta:machine=MILL # axis:3")
  expect(fw.machine).toEqual(MILL)
});

describe('ConnectDialog', () => {
  afterEach(() => {
    while (getActiveModal()) {
      closeModal('');
    }
    document.body.innerHTML = '';
  });

  test('shows a bare "Connecting" card that a tap or Escape does not close; enableUI() does', () => {
    new ConnectDialog();
    const modal = getActiveModal()!.element;
    expect(document.body.contains(modal)).toBe(true);
    expect(modal.textContent).toBe('Connecting to FluidNC\u2026');
    expect(modal.querySelector('.connectingCard')).not.toBeNull();
    expect(modal.querySelector('.title, .dialogFooter')).toBeNull();

    modal.click();
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
    expect(getActiveModal()?.element).toBe(modal);

    enableUI();
    expect(getActiveModal()).toBeNull();
    expect(document.body.contains(modal)).toBe(false);
  });
});
