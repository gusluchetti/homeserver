/**
 * Shared look for the digest and the homestats report: dark, monospace, blue underlined links.
 * The same file is in homestats/src/email.ts; keep the two in sync.
 */

export const C = { page: "#0d1117", card: "#161b22", ink: "#e6edf3", muted: "#8b949e", rule: "#30363d", link: "#58a6ff", good: "#3fb950", warn: "#d29922", bad: "#f85149" };
export const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";

export const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A clickable link: classic blue and underlined. `href` must already be a safe http(s) URL. */
export const link = (href: string, text: string, extra = ""): string =>
  `<a href="${esc(href)}" style="color:${C.link};text-decoration:underline;${extra}">${esc(text)}</a>`;

/** Section label. */
export const h2 = (t: string): string =>
  `<div style="font:bold 12px/1 ${MONO};color:${C.muted};text-transform:uppercase;letter-spacing:1px;margin:22px 0 4px">${esc(t)}</div>`;

/** Document start: phone viewport, dark colours, and a narrow-screen tweak; then the page and card tables. */
export function open(title: string, subtitle: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark only"><meta name="supported-color-schemes" content="dark only">
<title>${esc(title)}</title>
<style>
:root { color-scheme: dark only; }
@media (max-width: 480px) { .outer { padding: 0 !important; } .inner { padding: 16px 14px !important; } }
</style></head>
<body style="margin:0;padding:0;background:${C.page};-webkit-text-size-adjust:100%">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page}"><tr><td align="center" class="outer" style="padding:20px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:${C.card};border:1px solid ${C.rule}"><tr>
<td class="inner" style="padding:22px 24px;font:13px/1.5 ${MONO};color:${C.ink}">
<div style="border-bottom:1px solid ${C.rule};padding-bottom:10px">
<div style="font:bold 17px/1.3 ${MONO};color:${C.ink}">${esc(title)}</div>
<div style="font:12px/1.5 ${MONO};color:${C.muted}">${esc(subtitle)}</div></div>`;
}

export const close = (): string => `</td></tr></table></td></tr></table></body></html>`;
