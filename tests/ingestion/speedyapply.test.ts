import { describe, expect, it } from "vitest";
import { speedyapplyAdapter } from "@/lib/ingestion/adapters/speedyapply";
import type { FetchContext } from "@/lib/ingestion/adapters/types";

// Rows in the list's own format, with made-up companies: the list has no
// license, so none of it is copied here.
const link = (url: string) =>
  `<a href="${url}"><img src="https://i.imgur.com/JpkfjIq.png" alt="Apply" width="70"/></a>`;
const company = (name: string) => `<a href="https://www.example.com"><strong>${name}</strong></a>`;

const PAGE = `## 2027 USA SWE New Graduate Positions :mortar_board::eagle:

### FAANG+

<!-- TABLE_FAANG_START -->
| Company | Position | Location | Salary | Posting | Age |
|---|---|---|---|---|---|
| ${company("Acme &amp; Sons")} | Software Engineer - New Grad - R&amp;D | San Diego, CA +1 | $186k/yr | ${link("https://jobs.lever.co/acme/aaaaaaaa-1111-2222-3333-444444444444?utm_source=speedyapply")} | 4d |
| ${company("Acme &amp; Sons")} | Junior 3D Production Artist | Sunnyvale, CA | $153k/yr | ${link("https://example.com/artist")} | 2d |
<!-- TABLE_FAANG_END -->

### Other

<!-- TABLE_START -->
| Company | Position | Location | Posting | Age |
|---|---|---|---|---|
| ${company("Globex")} | Software Engineer I | Remote - USA | ${link("https://globex.example.com/careers/12")} | 11d |
| ${company("Globex")} | Software Engineer I | Remote - USA | ${link("https://globex.example.com/careers/12")} | 11d |
| ${company("Initech")} | Backend Engineer Intern | Austin, TX | ${link("https://initech.example.com/9")} | 3d |
| ${company("Evil")} | Software Engineer | Austin, TX | ${link("javascript:alert(1)")} | 3d |
<!-- TABLE_END -->
`;

function ctxFor(body: string, status = 200): FetchContext {
  return {
    fetch: (async () => new Response(body, { status })) as typeof fetch,
    userAgent: "test",
    now: new Date("2026-12-27T12:00:00Z"),
    log: () => {},
  };
}

describe("speedyapplyAdapter", () => {
  it("reads both table shapes, once per posting, software only", async () => {
    const { listings } = await speedyapplyAdapter.fetch(ctxFor(PAGE));
    expect(listings.map((l) => [l.company, l.title, l.track])).toEqual([
      ["Acme & Sons", "Software Engineer - New Grad - R&D", "FULL_TIME"],
      ["Globex", "Software Engineer I", "FULL_TIME"],
      ["Initech", "Backend Engineer Intern", "INTERNSHIP"],
    ]);
    expect(listings[0]).toMatchObject({ locations: ["San Diego, CA"], remote: false, active: true });
    expect(listings[0].postedAt).toEqual(new Date("2026-12-23T12:00:00Z"));
    expect(listings[1]).toMatchObject({ locations: ["Remote - USA"], remote: true });
  });

  it("leaves out the salary column, which is a company-wide figure", async () => {
    const { listings } = await speedyapplyAdapter.fetch(ctxFor(PAGE));
    expect(listings.every((l) => l.salary === undefined)).toBe(true);
  });

  it("keeps a posting's id when only the tracking on its link changes", async () => {
    const [before] = (await speedyapplyAdapter.fetch(ctxFor(PAGE))).listings;
    const [after] = (await speedyapplyAdapter.fetch(ctxFor(PAGE.replace("?utm_source=speedyapply", "")))).listings;
    expect(after.sourceUid).toBe(before.sourceUid);
  });

  it("rebuilds a listing from its stored row", async () => {
    const [listing] = (await speedyapplyAdapter.fetch(ctxFor(PAGE))).listings;
    const again = speedyapplyAdapter.normalizeRecord!(JSON.parse(JSON.stringify(listing.raw)));
    expect(again).toEqual({ ok: true, listing: { ...listing, raw: expect.anything() } });
    expect(speedyapplyAdapter.normalizeRecord!({ title: "x" }).ok).toBe(false);
  });

  it("gives a role every office it is listed for under one link", async () => {
    const office = (place: string) =>
      `| ${company("Globex")} | Software Engineer I | ${place} | ${link("https://globex.example.com/careers/12")} | 11d |`;
    const page = PAGE.replace(office("Remote - USA"), office("Boise, ID")).replace(office("Remote - USA"), office("Atlanta, GA"));
    const { listings } = await speedyapplyAdapter.fetch(ctxFor(page));
    expect(listings.find((l) => l.company === "Globex")?.locations).toEqual(["Boise, ID", "Atlanta, GA"]);
  });

  it("reads a row by its headings, whatever is in the cells", async () => {
    const page = [
      "| Company | Position | Location | Posting | Age |",
      "|---|---|---|---|---|",
      `| <img src="logo.png"/> ${company("Logo")} | Software Engineer I | Austin, TX | ${link("https://a.example.com/1")} | 1d |`,
      `| ${company("Text")} | Software Engineer I | Austin, TX | <a href="https://b.example.com/2">Apply</a> | 1d |`,
      `| ${company("Nowhere")} | Software Engineer I |  | ${link("https://c.example.com/3")} | 1d |`,
    ].join("\n");
    const { listings, unverified } = await speedyapplyAdapter.fetch(ctxFor(page));
    expect(listings.map((l) => [l.company, l.locations])).toEqual([
      ["Logo", ["Austin, TX"]],
      ["Text", ["Austin, TX"]],
      ["Nowhere", []],
    ]);
    expect(unverified).toBeUndefined();
  });

  it("closes nothing while there are rows it can't read, and says so", async () => {
    const logs: string[] = [];
    const page = `${PAGE}| ${company("Broken")} | Software Engineer | with a | bar | Austin, TX | no link | 3d |\n`;
    const result = await speedyapplyAdapter.fetch({ ...ctxFor(page), log: (m) => logs.push(m) });
    expect(result.listings).toHaveLength(3);
    expect(result.unverified).toEqual([""]);
    expect(logs.join()).toMatch(/1 row\(s\) couldn't be read/);
  });

  it("leaves out an internship for a term nobody follows", async () => {
    const { listings } = await speedyapplyAdapter.fetch(
      ctxFor(PAGE.replace("Backend Engineer Intern", "Backend Engineer Intern - Summer 2026")),
    );
    expect(listings.some((l) => l.company === "Initech")).toBe(false);
  });

  it("fails rather than reporting an empty list, so nothing is marked closed", async () => {
    await expect(speedyapplyAdapter.fetch(ctxFor("# Moved"))).rejects.toThrow(/no job rows/);
    await expect(speedyapplyAdapter.fetch(ctxFor("", 404))).rejects.toThrow(/HTTP 404/);
  });
});
