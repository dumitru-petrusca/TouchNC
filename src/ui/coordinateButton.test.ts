import {coordButton} from './coordinateButton';
import {FloatSetting} from '../config/settings';
import {ModalEvent, modalChannel} from '../events/eventbus';
import * as modal from '../machine/modal';

test('set get value', () => {
  let b = coordButton(new FloatSetting("pitch", 0, 0, 1e6));
  b.setValue(12.23)
  expect(b.getValue()).toBe(12.23)
});

test('a built button redraws its value when the units change, and only then', () => {
  const b = coordButton(new FloatSetting("depth", 25.4, 0, 1e6));
  const e = b.build();
  expect(e.textContent).toContain('25.40');
  const update = jest.spyOn(b, 'update');
  const previous = modal.currentModal;
  const inch = Object.assign(new modal.ModalType(), previous, {units: 'G20'});
  jest.replaceProperty(modal, 'currentModal', inch);  // mmToDisplay reads the current units
  modalChannel.sendEvent(new ModalEvent(inch, inch));  // e.g. only the feed rate changed
  expect(update).not.toHaveBeenCalled();
  modalChannel.sendEvent(new ModalEvent(inch, previous));
  expect(update).toHaveBeenCalledTimes(1);
  expect(e.textContent).toContain('1.000');
});
