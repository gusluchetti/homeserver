import { describe, expect, test } from "bun:test";
import { loadConfig, parseDays, parseSections } from "../src/config.js";
import { buildDigest, firstImage, interleave, render, safeUrl } from "../src/digest.js";
import { Miniflux, type Entry } from "../src/miniflux.js";
import { lastDueSlot } from "../src/schedule.js";

const TZ = "America/Sao_Paulo"; // UTC-3, no DST
const env = {
  MINIFLUX_URL: "http://miniflux:8080/",
  MINIFLUX_API_KEY: "k",
  MINIFLUX_PUBLIC_URL: "https://rss.example.com",
  RESEND_API_KEY: "r",
  DIGEST_FROM: "a@example.com",
  DIGEST_TO: "b@example.com",
  TZ,
};

describe("config", () => {
  test("sections keep order, limits and the images flag", () => {
    expect(parseSections("CS2:6, PC gaming, xkcd:3:images")).toEqual([
      { title: "CS2", limit: 6, images: false },
      { title: "PC gaming", limit: 8, images: false },
      { title: "xkcd", limit: 3, images: true },
    ]);
    expect(parseSections("")).toEqual([]);
    expect(() => parseSections("CS2:lots")).toThrow("not a limit");
  });
  test("days default to Tuesday and Thursday", () => {
    expect(parseDays(undefined)).toEqual([2, 4]);
    expect(parseDays("4, 2,2")).toEqual([2, 4]);
    expect(() => parseDays("8")).toThrow();
  });
  test("missing variables are named, values never shown", () => {
    expect(() => loadConfig({ ...env, MINIFLUX_API_KEY: "" })).toThrow("MINIFLUX_API_KEY");
    expect(loadConfig(env).miniflux.url).toBe("http://miniflux:8080");
  });
});

describe("schedule", () => {
  const at = (iso: string) => Date.parse(iso) / 1000;
  test("Tuesday after 08:00 local -> that morning", () => {
    // 2026-12-01 is a Tuesday; 08:00 in São Paulo is 11:00 UTC
    expect(lastDueSlot(TZ, [2, 4], 8, at("2026-12-01T12:00:00Z"))).toBe(at("2026-12-01T11:00:00Z"));
  });
  test("Tuesday before 08:00 -> the previous Thursday", () => {
    expect(lastDueSlot(TZ, [2, 4], 8, at("2026-12-01T10:59:00Z"))).toBe(at("2026-11-26T11:00:00Z"));
  });
  test("Wednesday -> Tuesday", () => {
    expect(lastDueSlot(TZ, [2, 4], 8, at("2026-12-02T20:00:00Z"))).toBe(at("2026-12-01T11:00:00Z"));
  });
});

describe("feed content is untrusted", () => {
  test("xkcd image and hover text", () => {
    const html = `<img src="https://imgs.xkcd.com/comics/x.png" title="Hover &quot;text&quot; &amp; more" alt="X" />`;
    expect(firstImage(html)).toEqual({ src: "https://imgs.xkcd.com/comics/x.png", caption: 'Hover "text" & more' });
  });
  test("non-https images and javascript links are dropped", () => {
    expect(firstImage(`<img src="http://x/a.png"><img src="javascript:alert(1)">`)).toBeNull();
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(safeUrl("https://example.com/a")).toBe("https://example.com/a");
  });
  test("titles are escaped in the HTML", () => {
    const cfg = loadConfig(env);
    const mail = render(
      {
        since: 0,
        upToId: 1,
        sections: [{ title: "News", more: 0, moreUrl: "https://rss.example.com/category/1/entries", items: [{ title: `<script>x</script>"`, url: "https://e.com/?a=1&b=2", source: "Feed", commentsUrl: null, image: null }] }],
      },
      cfg,
      Date.parse("2026-12-01T12:00:00Z") / 1000,
    );
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain("&lt;script&gt;x&lt;/script&gt;&quot;");
    expect(mail.html).toContain('href="https://e.com/?a=1&amp;b=2"');
    expect(mail.subject).toBe("Digest for Tuesday 1 December");
  });
});

describe("buildDigest", () => {
  const entry = (id: number, title: string, extra: Partial<Entry> = {}): Entry => ({
    id,
    title,
    url: `https://e.com/${id}`,
    comments_url: "",
    published_at: "2026-12-01T10:00:00Z",
    content: "",
    feed: { title: "Feed" },
    ...extra,
  });

  test("sections follow DIGEST_SECTIONS, skip empty and unknown ones, and count the rest", async () => {
    const calls: URL[] = [];
    const fake = async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      calls.push(url);
      const json = (b: unknown) => new Response(JSON.stringify(b));
      if (url.pathname === "/v1/categories") return json([{ id: 1, title: "World" }, { id: 2, title: "xkcd" }, { id: 3, title: "CS2" }]);
      if (url.pathname === "/v1/entries") return json({ total: 99, entries: [{ id: 50 }] });
      if (url.pathname === "/v1/categories/1/entries") return json({ total: 5, entries: [entry(41, "A"), entry(42, "B")] });
      if (url.pathname === "/v1/categories/2/entries")
        return json({ total: 1, entries: [entry(43, "Comic", { content: `<img src="https://imgs.xkcd.com/c.png" title="hover">` })] });
      return json({ total: 0, entries: [] });
    };
    const cfg = loadConfig({ ...env, DIGEST_SECTIONS: "CS2, xkcd:1:images, Missing, World:2" });
    const d = await buildDigest(new Miniflux(cfg.miniflux.url, "k", fake), cfg, { lastEntryId: 40, lastSentAt: 1_000_000 });

    expect(d.upToId).toBe(50);
    expect(d.sections.map((s) => s.title)).toEqual(["xkcd", "World"]);
    expect(d.sections[0]!.items[0]!.image).toEqual({ src: "https://imgs.xkcd.com/c.png", caption: "hover" });
    expect(d.sections[1]!.more).toBe(3); // 5 in total, 2 shown
    expect(d.sections[1]!.items.map((i) => i.source)).toEqual(["", ""]); // one feed: no source names
    expect(d.sections[1]!.moreUrl).toBe("https://rss.example.com/category/1/entries");

    const world = calls.find((u) => u.pathname === "/v1/categories/1/entries")!;
    expect(world.searchParams.get("after_entry_id")).toBe("40");
    expect(world.searchParams.get("before_entry_id")).toBe("51");
    expect(world.searchParams.get("published_after")).toBe(String(1_000_000 - 86400));
    expect(world.searchParams.get("limit")).toBe("10"); // 5x the section limit, so quieter feeds get a turn
  });
});

test("interleave gives every feed a turn and keeps newest-first order", () => {
  const e = (id: number, feed: string) => ({ id, title: String(id), url: "", comments_url: "", published_at: "", content: "", feed: { title: feed } });
  const busy = [e(10, "g1"), e(9, "g1"), e(8, "g1"), e(7, "g1")];
  const quiet = e(3, "Agência Brasil");
  expect(interleave([...busy, quiet], 3).map((x) => x.id)).toEqual([10, 9, 3]);
  expect(interleave([...busy], 2).map((x) => x.id)).toEqual([10, 9]);
});
