/**
 * Shared look for the digest and the homestats report: light, monospace, bold blue links with no underline.
 * No color-scheme hints: mail apps in dark mode (Gmail) darken it themselves.
 * The same file is in homestats/src/email.ts; keep the two in sync.
 */

export const C = { page: "#f6f8fa", card: "#ffffff", ink: "#1f2328", muted: "#59636e", rule: "#d1d9e0", link: "#0044ff", good: "#1a7f37", warn: "#9a6700", bad: "#cf222e" };
export const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);

/** A clickable link: blue and semibold, no underline. `href` must already be a safe http(s) URL. */
export const link = (href: string, text: string, extra = ""): string =>
  `<a href="${esc(href)}" style="color:${C.link};text-decoration:none;font-weight:600;${extra}">${esc(text)}</a>`;

/** Section label. */
export const h2 = (t: string): string =>
  `<div class="h2" style="font:bold 11px/1 ${MONO};color:${C.muted};text-transform:uppercase;letter-spacing:1px;margin:18px 0 2px">${esc(t)}</div>`;

/** Document start: phone viewport and a narrow-screen tweak (edge to edge, less padding); then the page and card tables. */
export function open(title: string, subtitle: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
@media (max-width: 480px) {
  .outer { padding: 0 !important; }
  .card { border: 0 !important; }
  .inner { padding: 12px 12px !important; }
  .h2 { margin-top: 14px !important; }
}
</style></head>
<body style="margin:0;padding:0;background:${C.page};-webkit-text-size-adjust:100%">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page}"><tr><td align="center" class="outer" style="padding:20px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="card" style="max-width:600px;background:${C.card};border:1px solid ${C.rule}"><tr>
<td class="inner" style="padding:18px 20px;font:13px/1.6 ${MONO};color:${C.ink}">
<div style="border-bottom:1px solid ${C.rule};padding-bottom:8px">
<div style="font:bold 15px/1.3 ${MONO};color:${C.ink}">${esc(title)}</div>
<div style="font:12px/1.5 ${MONO};color:${C.muted}">${esc(subtitle)}</div></div>`;
}

export const close = (): string => `</td></tr></table></td></tr></table></body></html>`;
