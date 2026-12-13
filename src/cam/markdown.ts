/**
 * Zero-dependency, XSS-safe Markdown renderer for CAM AI assistant replies ([R100], [D10]).
 * All raw HTML is escaped before formatting; links are restricted to http(s) URLs.
 */

export function escapeHtml(str: string): string {
  return str
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
}

function sanitizeHttpUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl.trim());
    return u.protocol == 'http:' || u.protocol == 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function renderInline(raw: string): string {
  const codeTokens: string[] = [];
  const withCode = raw.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  let text = escapeHtml(withCode);

  // Links: [label](url) — http(s) only
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const safe = sanitizeHttpUrl(url.replaceAll('&amp;', '&'));
    if (!safe) return label;
    return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  text = text.replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  text = text.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');
  text = text.replace(/(?<![A-Za-z0-9])_([^_\n]+)_(?![A-Za-z0-9])/g, '<em>$1</em>');
  text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

  return text.replace(/\u0000CODE(\d+)\u0000/g, (_m, idxStr: string) => codeTokens[Number(idxStr)] ?? '');
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  return cells.length >= 2 && cells.every(c => /^:?-{3,}:?$/.test(c));
}

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
}

export function renderMarkdown(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    const fence = /^```([\w-]*)\s*$/.exec(trimmed);
    if (fence) {
      const lang = fence[1] ?? '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : '';
      out.push(`<pre><code${cls}>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      out.push('<hr>');
      i++;
      continue;
    }

    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (heading) {
      const lvl = heading[1]!.length;
      out.push(`<h${lvl}>${renderInline(heading[2]!)}</h${lvl}>`);
      i++;
      continue;
    }

    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().includes('|') && lines[i]!.trim() != '') {
        bodyRows.push(splitTableRow(lines[i]!));
        i++;
      }
      const thead = `<thead><tr>${headers.map(h => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = bodyRows.length > 0
          ? `<tbody>${bodyRows.map(r => `<tr>${headers.map((_, ci) => `<td>${renderInline(r[ci] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody>`
          : '';
      out.push(`<div class="camMdTableWrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const qLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!.trim())) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i++;
      }
      out.push(`<blockquote>${renderMarkdown(qLines.join('\n'))}</blockquote>`);
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInline(lines[i]!.replace(/^\s*[-*+]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInline(lines[i]!.replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i]!.trim();
      if (
          !cur ||
          /^```/.test(cur) ||
          /^#{1,6}\s+/.test(cur) ||
          /^>\s?/.test(cur) ||
          /^[-*+]\s+/.test(cur) ||
          /^\d+\.\s+/.test(cur) ||
          /^(?:[-*_]\s*){3,}$/.test(cur) ||
          (cur.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!))
      ) {
        break;
      }
      paraLines.push(cur);
      i++;
    }
    out.push(`<p>${paraLines.map(l => renderInline(l)).join('<br>')}</p>`);
  }

  return out.join('\n');
}
