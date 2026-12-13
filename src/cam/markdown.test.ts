import {escapeHtml, renderMarkdown} from './markdown';

describe('CAM safe Markdown renderer (markdown.ts)', () => {
  test('[E38] [R100] escapes raw HTML and scripts while rendering formatted Markdown', () => {
    const html = renderMarkdown([
      '## Summary',
      'Use **Face #3** (`R = 5.00 mm`) and <script>alert(1)</script>.',
      '',
      '- Item *one*',
      '- Safe [docs](https://example.com/cam) and unsafe [xss](javascript:alert(1))',
      '',
      '| Face | Area |',
      '| --- | --- |',
      '| #1 | 100.00 mm² |',
    ].join('\n'));

    expect(html).toContain('<h2>Summary</h2>');
    expect(html).toContain('<strong>Face #3</strong>');
    expect(html).toContain('<code>R = 5.00 mm</code>');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('href="https://example.com/cam"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('<table>');
    expect(escapeHtml('a & "b" <c>')).toBe('a &amp; &quot;b&quot; &lt;c&gt;');
  });
});
