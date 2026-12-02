/** Builds the digest from Miniflux and renders it as an email. Feed text is untrusted: everything is escaped. */
import { DEFAULT_LIMIT, type Config, type Section } from "./config.js";
import type { Entry, Miniflux } from "./miniflux.js";
import { fmtDay } from "./schedule.js";

export interface State {
  /** Highest Miniflux entry id already covered by a digest. */
  lastEntryId: number;
  /** When the last digest went out (or the service first started), epoch seconds. */
  lastSentAt: number;
}

export interface Item {
  title: string;
  url: string | null;
  source: string;
  commentsUrl: string | null;
  image: { src: string; caption: string } | null;
}

export interface DigestSection {
  title: string;
  items: Item[];
  /** Entries in this window that did not fit under the limit. */
  more: number;
  moreUrl: string;
}

export interface Digest {
  sections: DigestSection[];
  upToId: number;
  since: number;
}

/** Old posts that a newly added feed brings in are skipped: only what was published up to a day before the last digest. */
const OVERLAP_SEC = 24 * 3600;

const CONTROL = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+", "g");

export function oneLine(s: unknown, max = 200): string {
  const t = String(s ?? "").replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function safeUrl(u: unknown): string | null {
  try {
    const url = new URL(String(u ?? ""));
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

const decode = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** First https image in an entry's HTML, with its hover text (title) or alt text as the caption. */
export function firstImage(html: string): Item["image"] {
  for (const tag of html.match(/<img\b[^>]*>/gi) ?? []) {
    const attr = (name: string) => {
      const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"));
      return m ? decode(m[2] ?? m[3] ?? "") : "";
    };
    const src = safeUrl(attr("src"));
    if (src?.startsWith("https:")) return { src, caption: oneLine(attr("title") || attr("alt"), 400) };
  }
  return null;
}

function toItem(e: Entry, images: boolean): Item {
  const url = safeUrl(e.url);
  const comments = safeUrl(e.comments_url);
  return {
    title: oneLine(e.title, 140) || "(untitled)",
    url,
    source: oneLine(e.feed?.title ?? "", 60),
    commentsUrl: comments && comments !== url ? comments : null,
    image: images ? firstImage(e.content ?? "") : null,
  };
}

/**
 * Takes turns between feeds (newest first within each), so one busy feed can't fill a section.
 * Entries arrive newest first; the result keeps that order among the picked ones.
 */
export function interleave(entries: Entry[], limit: number): Entry[] {
  const byFeed = new Map<string, Entry[]>();
  for (const e of entries) {
    const key = e.feed?.title ?? "";
    byFeed.set(key, [...(byFeed.get(key) ?? []), e]);
  }
  const queues = [...byFeed.values()];
  const picked = new Set<Entry>();
  while (picked.size < limit && queues.some((q) => q.length)) {
    for (const q of queues) {
      const e = q.shift();
      if (e && picked.size < limit) picked.add(e);
    }
  }
  return entries.filter((e) => picked.has(e));
}

export async function buildDigest(mf: Miniflux, cfg: Config, state: State): Promise<Digest> {
  const categories = await mf.categories();
  const wanted: (Section & { id: number })[] = cfg.sections.length
    ? cfg.sections.flatMap((s) => {
        const c = categories.find((x) => x.title.toLowerCase() === s.title.toLowerCase());
        if (!c) console.warn(`digest: no Miniflux category named "${s.title}", skipped`);
        return c ? [{ ...s, id: c.id, title: c.title }] : [];
      })
    : [...categories].sort((a, b) => a.title.localeCompare(b.title)).map((c) => ({ id: c.id, title: c.title, limit: DEFAULT_LIMIT, images: false }));

  const upToId = await mf.latestEntryId();
  const sections: DigestSection[] = [];
  for (const s of wanted) {
    const page = await mf.categoryEntries(s.id, {
      afterId: state.lastEntryId,
      upToId,
      publishedAfter: state.lastSentAt - OVERLAP_SEC,
      limit: Math.min(100, s.limit * 5),
    });
    if (!page.entries.length) continue;
    const items = interleave(page.entries, s.limit).map((e) => toItem(e, s.images));
    // A source name only helps when a section mixes feeds.
    if (new Set(items.map((i) => i.source)).size <= 1) for (const i of items) i.source = "";
    sections.push({
      title: oneLine(s.title, 60),
      items,
      more: Math.max(0, page.total - items.length),
      moreUrl: `${cfg.miniflux.publicUrl}/category/${s.id}/entries`,
    });
  }
  return { sections, upToId, since: state.lastSentAt };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const C = { ink: "#1a1a1a", muted: "#6b6b6b", rule: "#e4e0d8", accent: "#b4441c", paper: "#fffdf8", page: "#f1ede4" };
const SERIF = "Georgia,'Times New Roman',serif";
const SANS = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/** "Wed 2 Dec" */
const shortDay = (tz: string, ts: number) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(new Date(ts * 1000));

function renderItem(it: Item, html: string[], text: string[]): void {
  text.push(`- ${it.title}${it.source ? ` (${it.source})` : ""}`);
  if (it.url) text.push(`  ${it.url}`);
  if (it.commentsUrl) text.push(`  comments: ${it.commentsUrl}`);
  const title = it.url ? `<a href="${esc(it.url)}" style="color:${C.ink};text-decoration:none">${esc(it.title)}</a>` : esc(it.title);
  const meta = [it.source ? esc(it.source) : "", it.commentsUrl ? `<a href="${esc(it.commentsUrl)}" style="color:${C.muted}">comments</a>` : ""]
    .filter(Boolean)
    .join(" · ");
  html.push(
    `<tr><td class="row" style="padding:8px 0;border-bottom:1px solid ${C.rule};font:15px/1.4 ${SANS};color:${C.ink}">${title}` +
      (meta ? `<div style="font:12px/1.4 ${SANS};color:${C.muted};margin-top:2px">${meta}</div>` : "") +
      `</td></tr>`,
  );
}

function renderComic(it: Item, html: string[], text: string[]): void {
  text.push(`- ${it.title}${it.url ? `  ${it.url}` : ""}`);
  if (it.image) text.push(`  ${it.image.src}${it.image.caption ? `\n  ${it.image.caption}` : ""}`);
  const title = it.url ? `<a href="${esc(it.url)}" style="color:${C.ink};text-decoration:none">${esc(it.title)}</a>` : esc(it.title);
  html.push(`<tr><td align="center" style="padding:14px 0 18px;border-bottom:1px solid ${C.rule}">`);
  html.push(`<div style="font:bold 16px/1.3 ${SERIF};color:${C.ink};margin-bottom:10px">${title}</div>`);
  if (it.image) {
    const img = `<img src="${esc(it.image.src)}" alt="${esc(it.image.caption || it.title)}" style="max-width:100%;height:auto;border:0">`;
    html.push(it.url ? `<a href="${esc(it.url)}">${img}</a>` : img);
    if (it.image.caption) html.push(`<div style="font:italic 13px/1.45 ${SERIF};color:${C.muted};margin:10px 24px 0">${esc(it.image.caption)}</div>`);
  }
  html.push(`</td></tr>`);
}

/**
 * Document head for phone mail apps: the viewport makes phones lay the email out at screen width,
 * and the media query (Apple Mail, Gmail and most apps support it) trims padding on small screens.
 */
function emailHead(title: string, bg: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only">
<title>${esc(title)}</title>
<style>
:root { color-scheme: light only; }
@media (max-width: 480px) {
  .outer { padding: 0 !important; }
  .inner { padding: 18px 16px 8px !important; }
  .masthead { font-size: 27px !important; }
  .row { padding: 10px 0 !important; font-size: 16px !important; }
}
</style></head><body style="margin:0;padding:0;background:${bg};-webkit-text-size-adjust:100%">`;
}

export function render(d: Digest, cfg: Config, nowSec: number): { subject: string; text: string; html: string } {
  const tz = cfg.timezone;
  const count = d.sections.reduce((n, s) => n + s.items.length, 0);
  const subject = `Digest for ${fmtDay(tz, nowSec)}`;
  const intro = `${count} ${count === 1 ? "story" : "stories"} since ${shortDay(tz, d.since)}`;

  const text: string[] = [subject, intro, ""];
  const html: string[] = [
    emailHead(subject, C.page),
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page}"><tr><td align="center" class="outer" style="padding:20px 10px">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:${C.paper};border:1px solid ${C.rule}"><tr><td class="inner" style="padding:24px 26px 10px">`,
    // masthead
    `<div style="text-align:center;border-bottom:3px double ${C.ink};padding-bottom:12px">`,
    `<div class="masthead" style="font:bold 32px/1.1 ${SERIF};color:${C.ink};letter-spacing:0.5px">The Digest</div>`,
    `<div style="font:12px/1.6 ${SANS};color:${C.muted};text-transform:uppercase;letter-spacing:1.5px;margin-top:6px">${esc(fmtDay(tz, nowSec))} · ${esc(intro)}</div>`,
    `</div>`,
  ];

  for (const s of d.sections) {
    text.push(s.title.toUpperCase());
    html.push(
      `<div style="font:bold 12px/1 ${SANS};color:${C.accent};text-transform:uppercase;letter-spacing:1.5px;margin:22px 0 2px">${esc(s.title)}</div>`,
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">`,
    );
    for (const it of s.items) (it.image ? renderComic : renderItem)(it, html, text);
    html.push(`</table>`);
    if (s.more) {
      text.push(`  and ${s.more} more: ${s.moreUrl}`);
      html.push(`<div style="font:12px/1.4 ${SANS};margin-top:6px;text-align:right"><a href="${esc(s.moreUrl)}" style="color:${C.muted}">${s.more} more in Miniflux &rarr;</a></div>`);
    }
    text.push("");
  }

  html.push(
    `<div style="font:12px/1.5 ${SANS};color:${C.muted};text-align:center;border-top:1px solid ${C.rule};margin-top:26px;padding:12px 0 6px">` +
      `<a href="${esc(cfg.miniflux.publicUrl)}" style="color:${C.muted}">Open Miniflux</a></div>`,
    `</td></tr></table></td></tr></table></body></html>`,
  );
  return { subject, text: text.join("\n"), html: html.join("\n") };
}
