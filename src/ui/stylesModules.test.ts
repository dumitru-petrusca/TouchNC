import {registerClasses} from './commonStyles';
import '../config/settingsui';
import '../messages/messagesui';
import '../fs/fsdialog';

// The CSS of the Settings screen, the Messages drawer and the Files dialog lives in style modules
// next to them (settingsStyles.ts, messagesStyles.ts, fsStyles.ts). Importing the UI module must
// register those classes, in their original order, into the one stylesheet.
describe('UI style modules', () => {
  let sheet: string;
  beforeAll(() => {
    registerClasses();
    sheet = document.getElementById('touchnc-styles')!.textContent!;
  });

  const indexOfRule = (selector: string) => sheet.indexOf(`${selector} {`);

  test.each([
    '.topPanel', '.settingsPane', '.settingsToggle.btnOn', '.defaultPane .settingsPaneTitle',
    '.messagePane', '.msgDrawer', '.msgToastBar', '@keyframes msgToastIn',
    '.fsModal', '.files::-webkit-scrollbar', '.fsStorageText',
  ])('registers %s', selector => {
    expect(indexOfRule(selector)).toBeGreaterThanOrEqual(0);
  });

  test('keeps the rule order of each module (later rules override earlier ones)', () => {
    expect(indexOfRule('.settingsToggle')).toBeLessThan(indexOfRule('.settingsToggle.btnOn'));
    expect(indexOfRule('.configuredPane')).toBeLessThan(indexOfRule('.configuredPane .settingsPaneHeader'));
    expect(indexOfRule('.msgDrawer')).toBeLessThan(indexOfRule('.msgDrawerOpen'));
    expect(indexOfRule('.msgToast')).toBeLessThan(indexOfRule('.msgToastErr'));
    expect(indexOfRule('.fsFileRow')).toBeLessThan(indexOfRule('.fsFileRow:hover'));
  });
});
