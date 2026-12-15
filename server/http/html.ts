/** Small self-contained HTML pages for public error states and the "dashboard not built" notice. */

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** CSP for the pages rendered here: no scripts, inline styles only. */
export const PLAIN_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

export function plainPage(title: string, paragraphs: string[], opts: { link?: { href: string; label: string } } = {}): string {
  const body = paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n    ');
  const link = opts.link ? `\n    <p><a href="${escapeHtml(opts.link.href)}">${escapeHtml(opts.link.label)}</a></p>` : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>${escapeHtml(title)}</title>
  <style>
    body { font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; padding: 12vh 24px; color: #1f2933; background: #f7f7f5; }
    main { max-width: 34rem; margin: 0 auto; }
    h1 { font-size: 1.4rem; margin: 0 0 1rem; }
    code { background: #e9e9e4; padding: 0 .3em; border-radius: 4px; }
    a { color: #1d4ed8; }
    @media (prefers-color-scheme: dark) { body { background: #111417; color: #e4e7eb; } code { background: #23282e; } a { color: #8ab4ff; } }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    ${body}${link}
  </main>
</body>
</html>`;
}
