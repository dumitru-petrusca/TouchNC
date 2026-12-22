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
    expect(text).toContain('--radius-sm: 6px;');
    expect(text).toContain('--radius-md: 10px;');
    expect(text).toContain('--radius-lg: 14px;');
    expect(text).toContain('--radius-pill: 999px;');
    expect(text).toContain('--ctrl-sm: 36px;');
    expect(text).toContain('--ctrl-md: 44px;');
    expect(text).toContain('--ctrl-lg: 50px;');
    expect(text).toContain('--text-xs: 1.35rem;');
    expect(text).toContain('--text-sm: 1.65rem;');
    expect(text).toContain('--text-md: 2.0rem;');
    expect(text).toContain('--text-lg: 2.4rem;');
    expect(text).toContain('--text-xl: 2.72rem;');
    expect(text).toContain('--text-normal: 2.72rem;');
    expect(text).toContain('--text-small: 2.08rem;');
    expect(text).toContain('--accent: #2f74d0;');
    expect(text).toContain('--accent-soft: rgba(47, 116, 208, 0.14);');
    expect(text).toContain('--accent-soft: rgba(47, 116, 208, 0.22);');
    expect(text).toContain('--accent-text: #1d5cb8;');
    expect(text).toContain('--accent-text: #6db3ff;');
    expect(text).toContain('--danger: #c93737;');
    expect(text).toContain('--danger-soft: rgba(201, 55, 55, 0.14);');
    expect(text).toContain('--danger-soft: rgba(201, 55, 55, 0.22);');
    expect(text).toContain('--warning: #d97706;');
    expect(text).toContain('--warning: #f59e0b;');
    expect(text).toContain('--success: #2c6e49;');
    expect(text).toContain('--success: #22c55e;');
    expect(text).toContain('.btn {');
    expect(text).toMatch(/\.textInput \{[^}]*border-radius:\s*var\(--radius-sm\);/);
    expect(text).toMatch(/\.btn \{[^}]*border-radius:\s*var\(--radius-sm\);/);
    expect(text).toMatch(/\.btn \{[^}]*height:\s*var\(--ctrl-lg\);/);
    expect(text).toMatch(/\.btnPrimary \{[^}]*background-color:\s*var\(--accent\);/);
    expect(text).toMatch(/\.btnPrimary:disabled \{[^}]*var\(--btn-disabled-bg\)/);
    expect(text).toMatch(/\.btnDanger \{[^}]*background-color:\s*var\(--danger\);/);
    expect(text).toMatch(/\.btnDanger:disabled \{[^}]*var\(--btn-disabled-bg\)/);
    expect(text).toMatch(/\.btnGhost \{[^}]*background-color:\s*transparent;/);
    expect(text).toMatch(/\.btnSm \{[^}]*height:\s*var\(--ctrl-sm\);/);
    expect(text).toMatch(/\.btnMd \{[^}]*height:\s*var\(--ctrl-md\);/);
    expect(text).toMatch(/\.fullscreenBtn \{[^}]*width:\s*var\(--ctrl-lg\);[^}]*height:\s*var\(--ctrl-lg\);/);
    expect(text).toMatch(/\.navRow \{[^}]*var\(--ctrl-lg\);/);
    expect(text).toMatch(/\.manualNavRow \{[^}]*var\(--ctrl-lg\);/);
    expect(text).toMatch(/\.programNavRow \{[^}]*var\(--ctrl-lg\);/);
    expect(text).toMatch(/\.toolsNavRow \{[^}]*var\(--ctrl-lg\);/);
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
