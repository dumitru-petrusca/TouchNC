import {css, cssClass, globalCss, registerClasses} from './commonStyles';

describe('registerClasses', () => {
  afterEach(() => {
    document.head.innerHTML = '';
  });

  test('writes the global rules and every class into one stylesheet, in definition order', () => {
    const late = cssClass('lateTestClass', css`color: red;`);
    globalCss('.lateGlobalTest', css`color: blue;`);
    registerClasses();

    const styles = document.head.querySelectorAll('style');
    expect(styles).toHaveLength(1);
    const text = styles[0].textContent!;
    // theme variables (both themes) and the classes are all there
    expect(text).toContain(':root {');
    expect(text).toContain(':root[data-theme="dark"] {');
    expect(text).toContain('--accent: #2f74d0;');
    expect(text).toContain('--accent-text: #1d5cb8;');
    expect(text).toContain('--accent-text: #6db3ff;');
    expect(text).toContain('.btn {');
    expect(text).toContain(`.${late.name} {`);
    // global rules first, then classes in the order they were defined
    expect(text.indexOf('.lateGlobalTest')).toBeLessThan(text.indexOf('.textInput {'));
    expect(text.indexOf('.textInput {')).toBeLessThan(text.indexOf('.btn {'));
    expect(text.indexOf('.btn {')).toBeLessThan(text.indexOf(`.${late.name} {`));
    // every rule parses on its own (no stray braces swallow the rules after it)
    const rules = Array.from(styles[0].sheet!.cssRules).map(r => (r as CSSStyleRule).selectorText);
    expect(rules).toContain('.btn');
    expect(rules).toContain(`.${late.name}`);
  });

  test('calling it again rewrites the same stylesheet instead of adding another', () => {
    registerClasses();
    cssClass('addedLaterTestClass', css`color: green;`);
    registerClasses();
    const styles = document.head.querySelectorAll('style');
    expect(styles).toHaveLength(1);
    expect(styles[0].textContent).toContain('.addedLaterTestClass {');
  });
});
