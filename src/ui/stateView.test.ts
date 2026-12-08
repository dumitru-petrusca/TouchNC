import {modalChannel, statusReportChannel} from '../events/eventbus';
import {followMachine, LastShown, setControlsEnabled, setText} from './stateView';
import {ModalType} from '../machine/modal';
import {ModalEvent, State, StatusReportEvent} from '../events/eventbus';

describe('followMachine', () => {
  test('renders at once, then after every status report and every $G report', () => {
    const render = jest.fn();
    followMachine(render, 'test');
    expect(render).toHaveBeenCalledTimes(1);
    statusReportChannel.sendEvent(new StatusReportEvent(new State(), new State()));
    expect(render).toHaveBeenCalledTimes(2);
    modalChannel.sendEvent(new ModalEvent(new ModalType(), new ModalType()));
    expect(render).toHaveBeenCalledTimes(3);
    expect(render.mock.calls.every(c => c.length == 0)).toBe(true);  // it reads the state itself
  });
});

describe('setText', () => {
  test('sets the text as plain text, and leaves the element alone when it is already shown', () => {
    const e = document.createElement('div');
    e.append(document.createElement('b'));
    setText(e, '<i>x</i>');
    expect(e.textContent).toBe('<i>x</i>');
    expect(e.children).toHaveLength(0);
    const text = e.firstChild;
    setText(e, '<i>x</i>');
    expect(e.firstChild).toBe(text);  // not replaced
    setText(e, 'y');
    expect(e.textContent).toBe('y');
  });
});

describe('setControlsEnabled', () => {
  test('enables or disables the buttons, inputs, selects and text areas inside', () => {
    const root = document.createElement('div');
    root.innerHTML = '<button></button><span><input></span><select></select><textarea></textarea><a href="#">a</a>';
    const controls = Array.from(root.querySelectorAll('button, input, select, textarea')) as HTMLButtonElement[];
    setControlsEnabled(root, false);
    expect(controls.every(c => c.disabled)).toBe(true);
    setControlsEnabled(root, true);
    expect(controls.every(c => !c.disabled)).toBe(true);
  });
});

describe('LastShown', () => {
  test('changed() is true the first time, then only for a different value, and again after reset()', () => {
    const last = new LastShown<string>();
    expect(last.changed('a')).toBe(true);
    expect(last.changed('a')).toBe(false);
    expect(last.changed('b')).toBe(true);
    last.reset();
    expect(last.changed('b')).toBe(true);
    const undef = new LastShown<string | undefined>();
    expect(undef.changed(undefined)).toBe(true);  // even undefined counts as shown
    expect(undef.changed(undefined)).toBe(false);
  });
});
