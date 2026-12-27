import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  extractFaangCompanies,
  simplifyAdapter,
  simplifyNewGradAdapter,
} from "@/lib/ingestion/adapters/simplify";
import {
  NormalizedListingSchema,
  type FetchContext,
} from "@/lib/ingestion/adapters/types";

const FIXTURES = path.resolve(__dirname, "../fixtures/simplify");
const listingsFixture = readFileSync(path.join(FIXTURES, "listings.sample.json"), "utf8");
const readmeFixture = readFileSync(path.join(FIXTURES, "readme.sample.md"), "utf8");
const newGradFixture = readFileSync(path.join(FIXTURES, "new-grad.sample.json"), "utf8");

/**
 * Hand-counted from listings.sample.json, visible entries only, active or not.
 * For a term we track (all of them Summer 2027): Aquatic Capital, Salesforce
 * x2, Ellipsis Labs, Fiserv, Kroll, IMC, Grant Thornton, Optiver x2, Perpay,
 * Mercor, Upstart, AMD x3, Anduril, Palantir x2 = 19. For no stated term:
 * Point72 and Shoppers Drug Mart = 2. Fiserv, Kroll, Grant Thornton, Upstart
 * and Shoppers Drug Mart are inactive.
 */
const EXPECTED_S27_COUNT = 19;
const EXPECTED_NO_TERM = ["Point72", "Shoppers Drug Mart"];
const EXPECTED_COUNT = EXPECTED_S27_COUNT + EXPECTED_NO_TERM.length;
const EXPECTED_INACTIVE_COUNT = 5;

interface FakeRoute {
  status?: number;
  body: string;
  reject?: boolean;
}

interface FetchLog {
  urls: string[];
  headers: Array<Record<string, string>>;
}

function fakeFetch(routes: { listings?: FakeRoute; readme?: FakeRoute }, log?: FetchLog) {
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    log?.urls.push(url);
    log?.headers.push({ ...((init?.headers as Record<string, string>) ?? {}) });
    const route = url.includes("listings.json") ? routes.listings : routes.readme;
    if (!route) throw new Error(`unexpected fetch in test: ${url}`);
    if (route.reject) throw new Error("network unreachable (test)");
    return new Response(route.body, { status: route.status ?? 200 });
  };
  return fetchImpl as typeof globalThis.fetch;
}

function makeCtx(
  routes: { listings?: FakeRoute; readme?: FakeRoute },
  fetchLog?: FetchLog,
): { ctx: FetchContext; logs: string[] } {
  const logs: string[] = [];
  return {
    ctx: {
      fetch: fakeFetch(routes, fetchLog),
      userAgent: "internship-tracker/1.0 (contact: test@example.com)",
      now: new Date("2026-09-18T12:00:00Z"),
      log: (message: string) => logs.push(message),
    },
    logs,
  };
}

/** A minimal valid listings.json entry for synthetic payloads. */
function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: "Simplify",
    category: "Software",
    company_name: "Acme",
    id: "00000000-0000-4000-8000-000000000001",
    title: "Software Engineer Intern",
    active: true,
    terms: ["Summer 2027"],
    date_updated: 1775086186,
    date_posted: 1775081547,
    url: "https://example.com/jobs/1",
    locations: ["Atlanta, GA"],
    company_url: "https://simplify.jobs/c/Acme",
    is_visible: true,
    sponsorship: "Other",
    degrees: ["Bachelor's"],
    ...overrides,
  };
}

describe("simplifyAdapter — primary listings.json path", () => {
  it.each([
    [["Fall 2027"], true],
    [["Winter 2028", "Spring 2028", "Summer 2028"], true],
    [["Spring 2027", "Fall 2027"], true],
    [["Spring 2027"], false],
    [["Summer 2026"], false],
  ])("terms %j → kept: %s", (terms, kept) => {
    const result = simplifyAdapter.normalizeRecord!(entry({ terms }));
    expect(result.ok).toBe(kept);
    if (result.ok) expect(result.listing.terms).toEqual(terms);
  });

  it.each([
    ["Software Engineer Intern", ["N/A"], true],
    ["Software Engineer Intern", [], true],
    ["Software Engineer Intern (2027)", ["N/A"], true],
    // The posting doesn't say, but its title does.
    ["Software Engineer Intern (Summer 2026)", ["N/A"], false],
    ["2026 Software Engineer Intern", ["N/A"], false],
  ])("%s with terms %j → kept: %s, as a posting with no term", (title, terms, kept) => {
    const result = simplifyAdapter.normalizeRecord!(entry({ title, terms }));
    expect(result.ok).toBe(kept);
    if (result.ok) expect(result.listing).toMatchObject({ terms: [], track: "INTERNSHIP" });
  });

  it("files a new-grad role that turns up in the internship list as full-time", () => {
    const result = simplifyAdapter.normalizeRecord!(entry({ title: "Software Engineer, New Grad" }));
    expect(result.ok && result.listing.track).toBe("FULL_TIME");
  });

  it("keeps the visible entries for our terms or for none, including inactive ones", async () => {
    const { ctx } = makeCtx({
      listings: { body: listingsFixture },
      readme: { body: readmeFixture },
    });
    const result = await simplifyAdapter.fetch(ctx);

    expect(result.listings).toHaveLength(EXPECTED_COUNT);
    const noTerm = result.listings.filter((l) => l.terms.length === 0);
    expect(noTerm.map((l) => l.company).sort()).toEqual(EXPECTED_NO_TERM);
    for (const listing of result.listings) {
      expect(listing.source).toBe("simplify");
      expect(listing.track).toBe("INTERNSHIP");
      if (!noTerm.includes(listing)) expect(listing.terms).toContain("Summer 2027");
    }
    const inactive = result.listings.filter((l) => !l.active);
    expect(inactive).toHaveLength(EXPECTED_INACTIVE_COUNT);
    expect(inactive.map((l) => l.company).sort()).toEqual([
      "Fiserv",
      "Grant Thornton",
      "Kroll",
      "Shoppers Drug Mart",
      "Upstart",
    ]);
  });

  it("returns the raw listings.json text verbatim as rawPayload", async () => {
    const { ctx } = makeCtx({
      listings: { body: listingsFixture },
      readme: { body: readmeFixture },
    });
    const result = await simplifyAdapter.fetch(ctx);
    expect(result.rawPayload).toBe(listingsFixture);
  });

  it("sends the ctx userAgent as the User-Agent header on both requests", async () => {
    const fetchLog: FetchLog = { urls: [], headers: [] };
    const { ctx } = makeCtx(
      { listings: { body: "[]" }, readme: { body: readmeFixture } },
      fetchLog,
    );
    await simplifyAdapter.fetch(ctx);
    expect(fetchLog.urls).toHaveLength(2);
    for (const headers of fetchLog.headers) {
      expect(headers["User-Agent"]).toBe(ctx.userAgent);
    }
  });

  it("maps fields correctly (unix seconds → Date, verbatim url, raw passthrough)", async () => {
    const { ctx } = makeCtx({
      listings: { body: listingsFixture },
      readme: { body: readmeFixture },
    });
    const result = await simplifyAdapter.fetch(ctx);
    const aquatic = result.listings.find(
      (l) => l.sourceUid === "15636fe2-413f-4e5d-b6c9-0d42dc5edc5f",
    );
    expect(aquatic).toBeDefined();
    expect(aquatic).toMatchObject({
      source: "simplify",
      company: "Aquatic Capital Management",
      title: "Software Engineer Intern",
      url: "https://job-boards.greenhouse.io/aquaticcapitalmanagement/jobs/8489233002",
      locations: ["London, UK", "Chicago, IL"],
      category: "Software",
      terms: ["Summer 2027"],
      degrees: ["Bachelor's", "Master's", "PhD"],
      active: true,
      companyFaangPlus: false,
    });
    expect(aquatic?.postedAt).toEqual(new Date(1775081547 * 1000));
    expect(aquatic?.updatedAt).toEqual(new Date(1775086186 * 1000));
    expect(aquatic?.raw).toMatchObject({
      id: "15636fe2-413f-4e5d-b6c9-0d42dc5edc5f",
      company_url: "https://simplify.jobs/c/Aquatic-Capital-Management",
    });
  });

  it.each([
    ["Other", undefined],
    ["Does Not Offer Sponsorship", "Does Not Offer Sponsorship"],
    ["Offers Sponsorship", "Offers Sponsorship"],
    ["U.S. Citizenship is Required", "U.S. Citizenship is Required"],
  ])("maps sponsorship %j → %j", async (raw, expected) => {
    const payload = JSON.stringify([entry({ sponsorship: raw })]);
    const { ctx } = makeCtx({
      listings: { body: payload },
      readme: { body: readmeFixture },
    });
    const result = await simplifyAdapter.fetch(ctx);
    expect(result.listings).toHaveLength(1);
    expect(result.listings[0].sponsorship).toBe(expected);
  });

  it("flags companyFaangPlus via the README 🔥 set, case/whitespace-insensitively", async () => {
    const payload = JSON.stringify([
      entry({ company_name: "  tesla ", id: "00000000-0000-4000-8000-00000000000a" }),
      entry({ company_name: "Waymo", id: "00000000-0000-4000-8000-00000000000b" }),
      entry({ company_name: "TRC Companies", id: "00000000-0000-4000-8000-00000000000c" }),
    ]);
    const { ctx } = makeCtx({
      listings: { body: payload },
      readme: { body: readmeFixture },
    });
    const result = await simplifyAdapter.fetch(ctx);
    const byUid = new Map(result.listings.map((l) => [l.sourceUid, l]));
    expect(byUid.get("00000000-0000-4000-8000-00000000000a")?.companyFaangPlus).toBe(true);
    expect(byUid.get("00000000-0000-4000-8000-00000000000b")?.companyFaangPlus).toBe(true);
    expect(byUid.get("00000000-0000-4000-8000-00000000000c")?.companyFaangPlus).toBe(false);
  });

  it("skips a corrupted entry (missing title) but keeps the rest, and logs it", async () => {
    const corrupt = entry({ id: "00000000-0000-4000-8000-0000000000bad" });
    delete corrupt.title;
    const payload = JSON.stringify([
      entry({ id: "00000000-0000-4000-8000-000000000011" }),
      corrupt,
      entry({ id: "00000000-0000-4000-8000-000000000012" }),
    ]);
    const { ctx, logs } = makeCtx({
      listings: { body: payload },
      readme: { body: readmeFixture },
    });
    const result = await simplifyAdapter.fetch(ctx);
    expect(result.listings.map((l) => l.sourceUid)).toEqual([
      "00000000-0000-4000-8000-000000000011",
      "00000000-0000-4000-8000-000000000012",
    ]);
    expect(logs.some((m) => m.includes("skipped 1"))).toBe(true);
  });

  it("doesn't take an empty list to mean every listing has closed", async () => {
    const { ctx, logs } = makeCtx({
      listings: { body: "[]" },
      readme: { body: readmeFixture },
    });
    const result = await simplifyAdapter.fetch(ctx);
    expect(result.unverified).toEqual([""]);
    expect(logs.some((m) => m.includes("holds no entries"))).toBe(true);
  });

  it("does not fail when the README fetch fails — FAANG flags just stay false", async () => {
    for (const readme of [
      { body: "not found", status: 404 } satisfies FakeRoute,
      { body: "", reject: true } satisfies FakeRoute,
    ]) {
      const { ctx, logs } = makeCtx({ listings: { body: listingsFixture }, readme });
      const result = await simplifyAdapter.fetch(ctx);
      expect(result.listings).toHaveLength(EXPECTED_COUNT);
      expect(result.listings.every((l) => l.companyFaangPlus === false)).toBe(true);
      expect(logs.some((m) => m.includes("README"))).toBe(true);
    }
  });
});

describe("extractFaangCompanies", () => {
  it("extracts exactly the 🔥 companies from table cells, not the legend line", () => {
    const companies = extractFaangCompanies(readmeFixture);
    expect(companies).toEqual(new Set(["Tesla", "Amazon", "Waymo", "Visa"]));
    // The legend line "- 🔥 FAANG+ company" must not leak in as a company.
    for (const name of companies) {
      expect(name).not.toMatch(/FAANG/i);
    }
  });
});

describe("simplifyAdapter — README table fallback", () => {
  it.each([
    ["non-200 listings.json", { body: "Internal Server Error", status: 500 }],
    ["unparseable listings.json", { body: "{{{ not json" }],
    ["non-array listings.json", { body: '{"oops": true}' }],
  ] as Array<[string, FakeRoute]>)(
    "parses README tables when the JSON is unusable (%s)",
    async (_label, listings) => {
      const { ctx, logs } = makeCtx({ listings, readme: { body: readmeFixture } });
      const result = await simplifyAdapter.fetch(ctx);

      expect(logs.some((m) => m.includes("fallback"))).toBe(true);
      expect(result.rawPayload).toBe(readmeFixture);
      // The README lists one term under other ids: nothing missing from it is gone.
      expect(result.unverified).toEqual([""]);
      expect(result.listings.length).toBeGreaterThanOrEqual(10);
      for (const listing of result.listings) {
        // Every fallback row must round-trip through the frozen contract.
        expect(NormalizedListingSchema.safeParse(listing).success).toBe(true);
        expect(listing.source).toBe("simplify");
        expect(listing.terms).toEqual(["Summer 2027"]);
      }

      const teslaUrl =
        "https://www.tesla.com/careers/search/job/284004?utm_source=Simplify&ref=Simplify";
      const tesla = result.listings.find((l) => l.company === "Tesla");
      expect(tesla).toMatchObject({
        title: "Internship - Software Engineering - People Products - Summer 2027",
        url: teslaUrl,
        sourceUid: createHash("sha256").update(teslaUrl).digest("hex"),
        locations: ["Palo Alto, CA"],
        active: true,
        companyFaangPlus: true,
      });

      // Non-🔥 company stays unflagged.
      const trc = result.listings.find((l) => l.company === "TRC Companies");
      expect(trc?.companyFaangPlus).toBe(false);

      // <br>-separated locations split into an array.
      const amazon = result.listings.find((l) => l.company === "Amazon");
      expect(amazon?.locations).toEqual([
        "Seattle, WA",
        "Arlington County, Arlington, VA",
      ]);

      // 🎓 marker → conservative advanced-degree stand-in, stripped from title.
      const lennox = result.listings.find((l) => l.company === "Lennox International");
      expect(lennox).toMatchObject({
        title: "IoT Intern",
        degrees: ["Master's"],
        companyFaangPlus: false,
      });

      // ↳ continuation row inherits the previous company (and its 🔥 flag).
      const visaRows = result.listings.filter((l) => l.company === "Visa");
      expect(visaRows).toHaveLength(2);
      const bellevue = visaRows.find((l) => l.locations.includes("Bellevue, WA"));
      expect(bellevue).toBeDefined();
      expect(bellevue?.companyFaangPlus).toBe(true);
      expect(bellevue?.url).toContain("visa.wd5.myworkdayjobs.com");

      // sourceUids are distinct sha256 hashes.
      const uids = result.listings.map((l) => l.sourceUid);
      expect(new Set(uids).size).toBe(uids.length);
      for (const uid of uids) {
        expect(uid).toMatch(/^[0-9a-f]{64}$/);
      }
    },
  );

  it("throws when both listings.json and the README are unavailable", async () => {
    const { ctx } = makeCtx({
      listings: { body: "oops", status: 500 },
      readme: { body: "gone", status: 404 },
    });
    await expect(simplifyAdapter.fetch(ctx)).rejects.toThrow(/README unavailable/);
  });
});

// Real entries from SimplifyJobs/New-Grad-Positions, captured 2026-12-27.
describe("simplifyNewGradAdapter", () => {
  const readme = `<table><tr>
    <td><strong><a href="https://simplify.jobs/c/NVIDIA?utm_source=GHList">🔥 NVIDIA</a></strong></td>
    <td>Software Engineer New Grad 🎓</td><td>Santa Clara, CA</td>
    <td><a href="https://nvidia.example.com/job/1">Apply</a><a href="https://simplify.jobs/p/1">Simplify</a></td><td>1d</td>
  </tr></table>`;

  it("keeps the software roles, on the full-time side, with no term", async () => {
    const { ctx } = makeCtx({ listings: { body: newGradFixture }, readme: { body: readme } });
    const { listings } = await simplifyNewGradAdapter.fetch(ctx);
    expect(listings.map((l) => [l.company, l.track, l.active])).toEqual([
      ["Julius AI", "FULL_TIME", true],
      ["Synergy ECP", "FULL_TIME", true],
      ["Snowflake", "FULL_TIME", true],
      // Filed under hardware, but the title says software.
      ["NVIDIA", "FULL_TIME", true],
      // An internship on the wrong list.
      ["Viavi Solutions", "INTERNSHIP", true],
      // Closed: kept for the pipeline, which drops the ones it never saw open.
      ["Pennsylvania State University", "FULL_TIME", false],
      ["NVIDIA", "FULL_TIME", true],
    ]);
    // A technician, a product manager and a hidden entry are left out.
    expect(listings.every((l) => l.source === "simplify-new-grad" && l.terms.length === 0)).toBe(true);
  });

  it("reads the FAANG+ marker from inside the company link", async () => {
    const { ctx } = makeCtx({ listings: { body: newGradFixture }, readme: { body: readme } });
    const { listings } = await simplifyNewGradAdapter.fetch(ctx);
    expect([...new Set(listings.filter((l) => l.companyFaangPlus).map((l) => l.company))]).toEqual(["NVIDIA"]);
  });

  it("falls back to its own README, without the marker in the name", async () => {
    const { ctx } = makeCtx({ listings: { body: "", status: 500 }, readme: { body: readme } });
    const { listings, unverified } = await simplifyNewGradAdapter.fetch(ctx);
    expect(listings).toHaveLength(1);
    expect(listings[0]).toMatchObject({
      source: "simplify-new-grad",
      track: "FULL_TIME",
      company: "NVIDIA",
      title: "Software Engineer New Grad",
      terms: [],
      companyFaangPlus: true,
    });
    expect(unverified).toEqual([""]);
  });

  it("keeps the fallback to software too: a README row has no category", async () => {
    const row = (title: string, n: number) =>
      `<tr><td>Acme ${n}</td><td>${title}</td><td>Austin, TX</td><td><a href="https://acme.example.com/${n}">Apply</a></td><td>1d</td></tr>`;
    const body = `<table>${["Mechanical Engineer New Grad", "Associate Product Manager", "Data Engineer New Grad", "Software Engineer Intern - Summer 2026"].map(row).join("")}</table>`;
    const { ctx } = makeCtx({ listings: { body: "", status: 500 }, readme: { body } });
    const { listings } = await simplifyNewGradAdapter.fetch(ctx);
    expect(listings.map((l) => l.title)).toEqual(["Data Engineer New Grad"]);
  });

  it("leaves out an internship for a term nobody follows", async () => {
    const entry = (JSON.parse(newGradFixture) as Record<string, unknown>[])[0];
    const body = JSON.stringify([
      { ...entry, id: "a", title: "Software Engineer Intern - Summer 2026" },
      { ...entry, id: "b", title: "Software Engineer Intern - Summer 2027" },
    ]);
    const { ctx } = makeCtx({ listings: { body }, readme: { body: readme } });
    const { listings } = await simplifyNewGradAdapter.fetch(ctx);
    expect(listings.map((l) => [l.title, l.track])).toEqual([["Software Engineer Intern - Summer 2027", "INTERNSHIP"]]);
  });
});
