import './ui';
import {Icon} from './icons';
import {
  btnIcon, button, getButton, getButtonValueAsString, getButtonValuesAsNumber, getParentButton, iconText,
  labelledButton, setButton, setButtonIcon, setButtonText
} from './button';
import {setProgramRunning} from './ui';
import {cssClass, css} from './commonStyles';
import {FeedbackMode, preferences} from '../config/preferences';

const clickOn = (target: Element) => {
  const e = new MouseEvent('click', {bubbles: true});
  target.dispatchEvent(e);
  return e;
};

/** Captures the event of a click on `target`, as seen by a handler on the document. */
function eventFrom(target: Element): Event {
  let captured: Event | undefined;
  const h = (e: Event) => captured = e;
  document.addEventListener('click', h);
  clickOn(target);
  document.removeEventListener('click', h);
  return captured!;
}

beforeEach(() => {
  jest.spyOn(preferences, 'feedbackMode').mockReturnValue(FeedbackMode.None);
});

afterEach(() => {
  setProgramRunning(false);
  document.body.innerHTML = '';
  jest.restoreAllMocks();
});

describe('buttons', () => {
  test('button: id, classes, title, value; a click beeps and calls the handler', () => {
    const vibrate = jest.fn();
    (navigator as any).vibrate = vibrate;
    jest.spyOn(preferences, 'feedbackMode').mockReturnValue(FeedbackMode.Tactile);
    const click = jest.fn();
    const extra = cssClass('extraBtn', css``);
    const b = button('b1', 'Go', 'Start', click, '42', extra);
    expect(b.tagName).toBe('BUTTON');
    expect(b.id).toBe('b1');
    expect(b.className).toBe('btn extraBtn');
    expect(b.title).toBe('Start');
    expect(b.value).toBe('42');
    expect(b.innerHTML).toBe('Go');
    b.click();
    expect(click).toHaveBeenCalledTimes(1);
    expect(vibrate).toHaveBeenCalledWith(200);
    delete (navigator as any).vibrate;
  });

  test('button without a handler still beeps on click, and has an empty value', () => {
    const b = button('b2', 'X', 'title');
    expect(b.value).toBe('');
    expect(b.className).toBe('btn');
    expect(() => b.click()).not.toThrow();
  });

  test('getButton', () => {
    const b = button('b3', 'X', 't');
    document.body.append(b);
    expect(getButton('b3')).toBe(b);
    expect(() => getButton('missing')).toThrow('Cannot find element');
  });

  test('setButtonText replaces the content', () => {
    const b = button('b4', btnIcon(Icon.logo), 't');
    document.body.append(b);
    setButtonText('b4', 'Hello');
    expect(b.textContent).toBe('Hello');
    expect(b.querySelector('svg')).toBeNull();
    expect(() => setButtonText('missing', 'x')).not.toThrow();
  });

  test('setButton sets enabled state and icon, and replaces the handler only when given', () => {
    const original = jest.fn();
    const b = button('b5', 'text', 't', original);
    document.body.append(b);
    setButton('b5', false, Icon.logo);
    expect(b.disabled).toBe(true);
    expect(b.textContent).toBe('');
    const svg = b.querySelector('svg')!;
    expect(svg).not.toBeNull();
    expect(svg.getAttribute('class')).toContain('btnIcon');
    b.disabled = false;
    b.click();
    expect(original).toHaveBeenCalledTimes(1);

    const replacement = jest.fn();
    setButton('b5', true, Icon.logo, replacement);
    expect(b.disabled).toBe(false);
    b.click();
    expect(replacement).toHaveBeenCalledTimes(1);
    expect(original).toHaveBeenCalledTimes(1);
    expect(() => setButton('missing', true, Icon.logo)).not.toThrow();
  });

  test('labelled buttons keep their label when the icon changes; plain buttons get just the icon', () => {
    const lb = labelledButton('lb', Icon.logo, 'Home', 'Go home', undefined, 'v');
    const pb = button('pb', 'plain', 't');
    document.body.append(lb, pb);
    expect(lb.dataset.label).toBe('Home');
    expect(lb.value).toBe('v');
    expect(lb.textContent).toBe('Home');
    expect(lb.querySelectorAll('svg')).toHaveLength(1);
    const svgBefore = lb.querySelector('svg')!.outerHTML;

    setButtonIcon('lb', Icon.spindleCw);
    expect(lb.textContent).toBe('Home');
    expect(lb.querySelectorAll('svg')).toHaveLength(1);
    expect(lb.querySelector('svg')!.getAttribute('class')).toContain('btnIconText');
    expect(lb.querySelector('svg')!.outerHTML).not.toBe(svgBefore);

    setButtonIcon('pb', Icon.spindleCw);
    expect(pb.textContent).toBe('');
    expect(pb.querySelector('svg')!.getAttribute('class')).toContain('btnIcon');
    expect(() => setButtonIcon('missing', Icon.logo)).not.toThrow();
  });

  test('a labelled button calls its handler and has an empty default value', () => {
    const click = jest.fn();
    const lb = labelledButton('lb2', Icon.logo, 'Run', 'Run it', click);
    expect(lb.value).toBe('');
    expect(lb.title).toBe('Run it');
    lb.click();
    expect(click).toHaveBeenCalledTimes(1);
  });

  test('iconText: one nowrap span with the icon followed by the text', () => {
    const [wrapper] = iconText(Icon.logo, 'Label') as HTMLElement[];
    expect(wrapper.tagName).toBe('SPAN');
    expect(wrapper.style.whiteSpace).toBe('nowrap');
    expect(wrapper.firstChild!.nodeName.toLowerCase()).toBe('svg');
    expect(wrapper.lastChild!.textContent).toBe('Label');
  });

  test('btnIcon uses currentColor unless a colour is given', () => {
    expect(btnIcon(Icon.logo).outerHTML).toContain('currentColor');
    expect(btnIcon(Icon.logo, '#ff0000').outerHTML).toContain('#ff0000');
  });
});

describe('button values from events', () => {
  test('the value of the clicked button, also when the click lands on its icon', () => {
    const b = button('vb', btnIcon(Icon.logo), 't', undefined, '12.5');
    document.body.append(b);
    const icon = b.querySelector('svg')!;
    const fromIcon = eventFrom(icon);
    expect(getParentButton(fromIcon)).toBe(b);
    expect(getButtonValueAsString(fromIcon)).toBe('12.5');
    expect(getButtonValuesAsNumber(fromIcon)).toBe(12.5);
    expect(getButtonValuesAsNumber(eventFrom(b))).toBe(12.5);
  });

  test('a non-numeric value gives NaN', () => {
    const b = button('nb', 'x', 't', undefined, 'abc');
    document.body.append(b);
    expect(getButtonValuesAsNumber(eventFrom(b))).toBeNaN();
  });

  test('no parent button: null, or an error naming the target', () => {
    const div = document.createElement('div');
    div.id = 'lonely';
    document.body.append(div);
    const e = eventFrom(div);
    expect(getParentButton(e)).toBeNull();
    expect(() => getButtonValueAsString(e)).toThrow('Cannot find parent button of lonely');
    expect(() => getButtonValuesAsNumber(e)).toThrow('Cannot find parent button of lonely');
  });
});
