/** Builds the digest from Miniflux and renders it as an email. Feed text is untrusted: everything is escaped. */
import { DEFAULT_LIMIT, type Config, type Section } from "./config.js";
import type { Entry, Miniflux } from "./miniflux.js";
import { close, C, esc, h2, link, open } from "./email.js";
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

/** "Wed 2 Dec" */
const shortDay = (tz: string, ts: number) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(new Date(ts * 1000));

function renderItem(it: Item, html: string[], text: string[]): void {
  text.push(`- ${it.title}${it.source ? ` (${it.source})` : ""}`);
  if (it.url) text.push(`  ${it.url}`);
  if (it.commentsUrl) text.push(`  comments: ${it.commentsUrl}`);
  const meta = [it.source ? esc(it.source) : "", it.commentsUrl ? link(it.commentsUrl, "comments") : ""].filter(Boolean).join(" · ");
  html.push(
    `<div style="padding:7px 0;border-bottom:1px solid ${C.rule}">${it.url ? link(it.url, it.title) : esc(it.title)}` +
      (meta ? `<div style="font-size:11px;color:${C.muted};margin-top:2px">${meta}</div>` : "") +
      `</div>`,
  );
}

function renderComic(it: Item, html: string[], text: string[]): void {
  text.push(`- ${it.title}${it.url ? `  ${it.url}` : ""}`);
  if (it.image) text.push(`  ${it.image.src}${it.image.caption ? `\n  ${it.image.caption}` : ""}`);
  html.push(`<div style="padding:10px 0 14px;text-align:center;border-bottom:1px solid ${C.rule}">`);
  html.push(`<div style="margin-bottom:8px">${it.url ? link(it.url, it.title) : esc(it.title)}</div>`);
  if (it.image) {
    // xkcd is black on white: a white backing keeps it readable on the dark card.
    html.push(`<img src="${esc(it.image.src)}" alt="${esc(it.image.caption || it.title)}" style="max-width:100%;height:auto;border:0;background:#fff;padding:6px">`);
    if (it.image.caption) html.push(`<div style="font-size:12px;font-style:italic;color:${C.muted};margin:8px 12px 0">${esc(it.image.caption)}</div>`);
  }
  html.push(`</div>`);
}

export function render(d: Digest, cfg: Config, nowSec: number): { subject: string; text: string; html: string } {
  const tz = cfg.timezone;
  const count = d.sections.reduce((n, s) => n + s.items.length, 0);
  const subject = `Digest for ${fmtDay(tz, nowSec)}`;
  const sub = `${shortDay(tz, nowSec)} · ${count} stories since ${shortDay(tz, d.since)}`;

  const text: string[] = [subject, sub, ""];
  const html: string[] = [open("digest", sub)];
  for (const s of d.sections) {
    text.push(s.title.toUpperCase());
    html.push(h2(s.title));
    for (const it of s.items) (it.image ? renderComic : renderItem)(it, html, text);
    if (s.more) {
      text.push(`  +${s.more} more: ${s.moreUrl}`);
      html.push(`<div style="font-size:11px;margin-top:4px;text-align:right">${link(s.moreUrl, `+${s.more} more`)}</div>`);
    }
    text.push("");
  }
  html.push(`<div style="font-size:11px;text-align:center;margin-top:22px">${link(cfg.miniflux.publicUrl, "miniflux")}</div>`, close());
  return { subject, text: text.join("\n"), html: html.join("\n") };
}
