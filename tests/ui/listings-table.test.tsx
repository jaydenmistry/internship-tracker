// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseLayout } from "@/app/listings/table-layout";
import type { ListingRow } from "@/lib/listings/query";

const router = { replace: vi.fn(), refresh: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
// The actions import Prisma; nothing here calls one.
vi.mock("@/app/listings/actions", async (original) => {
  const names = Object.keys(await original<object>());
  return Object.fromEntries(names.map((name) => [name, async () => ({ ok: false, message: "not in this test" })]));
});

// jsdom has no media queries: a wide screen, no preferences.
window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;

const { default: ListingsTable } = await import("@/app/listings/ListingsTable");
const { setSwitching } = await import("@/components/track-on-screen");

const row = (id: string, over: Partial<ListingRow> = {}): ListingRow => ({
  id,
  rank: 1,
  previousRank: null,
  scoreMoved: false,
  company: `Co ${id}`,
  faangPlus: false,
  title: "Software Engineer Intern",
  location: "Atlanta, GA",
  locationCount: 1,
  allLocations: ["Atlanta, GA"],
  locationSearch: "atlanta, ga",
  remote: false,
  inUS: true,
  category: "Software",
  terms: ["Summer 2027"],
  url: `https://example.com/${id}`,
  jobrightUrl: null,
  score: 70,
  llmAdjustment: null,
  payHourly: null,
  minYears: null,
  postedAt: "2026-12-01T00:00:00.000Z",
  firstSeen: "2026-12-01T00:00:00.000Z",
  deadline: null,
  saved: false,
  queued: false,
  dismissed: false,
  disqualified: false,
  disqualifyReasons: [],
  likelyClosed: false,
  sources: ["simplify"],
  mergedCount: 0,
  status: null,
  hasPostingText: false,
  fetchStatus: null,
  ...over,
});
const open = [row("a", { faangPlus: true }), row("b")];
const closed = [row("c", { likelyClosed: true, disqualified: true, faangPlus: true })];

const table = (closedLoaded: boolean, initialQuery: string) => (
  <ListingsTable
    track="INTERNSHIP"
    rows={closedLoaded ? [...open, ...closed] : open}
    closedLoaded={closedLoaded}
    closedCount={1}
    nowIso="2026-12-27T12:00:00.000Z"
    initialQuery={initialQuery}
    views={[]}
    initialLayout={parseLayout(undefined, "INTERNSHIP")}
  />
);

const later = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
async function tick(label: string) {
  if (!screen.queryByRole("dialog", { name: "Filters" })) {
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: /Filters/ })));
  }
  const menu = within(screen.getByRole("dialog", { name: "Filters" }));
  await act(async () => void fireEvent.click(menu.getByRole("tab", { name: /Other/ })));
  await act(async () => void fireEvent.click(menu.getByLabelText(label, { exact: false })));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(window.history, "replaceState");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("the listings table's address", () => {
  it("follows the filters", async () => {
    render(table(false, ""));
    await tick("FAANG+");
    await later(400);
    expect(window.history.replaceState).toHaveBeenCalledExactlyOnceWith(null, "", expect.stringMatching(/^\?/));
  });

  // Next takes a replaceState for a navigation: one made here called off the
  // page that was bringing the closed rows, unless it came within 300 ms.
  it("is left alone while closed postings are on their way, however long they take", async () => {
    const { rerender } = render(table(false, ""));
    await tick("Show closed");
    expect(router.replace).toHaveBeenCalledExactlyOnceWith("/?closed=1", { scroll: false });
    await later(5000);
    expect(window.history.replaceState).not.toHaveBeenCalled();

    // A filter picked meanwhile survives the arrival, and then goes in the address.
    await tick("FAANG+");
    window.history.pushState(null, "", "/?closed=1");
    rerender(table(true, "closed=1"));
    await later(400);
    expect(new URLSearchParams(window.location.search).get("closed")).toBe("1");
    expect(window.location.search).not.toBe("?closed=1");
    expect(router.replace).toHaveBeenCalledOnce();
  });

  it("goes back to what the filters say when closed postings are turned off again before they arrive", async () => {
    const { rerender } = render(table(false, ""));
    await tick("Show closed");
    await tick("Show closed");
    window.history.pushState(null, "", "/?closed=1");
    rerender(table(true, "closed=1"));
    await later(400);
    expect(window.location.search).toBe("");
  });

  it("is left alone while the app is switching sides", async () => {
    setSwitching(true);
    try {
      render(table(false, ""));
      await tick("FAANG+");
      await later(400);
      expect(window.history.replaceState).not.toHaveBeenCalled();
    } finally {
      setSwitching(false);
    }
  });
});
