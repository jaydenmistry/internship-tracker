// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DashboardStats, TrackerApplication } from "@/lib/applications/tracker";

// The actions module imports Prisma; the views only need callable stubs.
vi.mock("@/app/tracker/actions", () => ({
  setTrackerStatusAction: vi.fn(async () => ({ ok: true })),
  setTrackerNotesAction: vi.fn(async () => ({ ok: true })),
  moveApplicationAction: vi.fn(async () => ({ ok: true })),
}));

import { moveApplicationAction, setTrackerNotesAction, setTrackerStatusAction } from "@/app/tracker/actions";
import Dashboard from "@/app/tracker/Dashboard";
import TrackerView from "@/app/tracker/TrackerView";

afterEach(cleanup);

const NOW = "2026-09-19T12:00:00.000Z";
const NASTY = '<img src=x onerror="window.__pwned=true"><b>bold</b><script>window.__pwned=true</script>';

function app(overrides: Partial<TrackerApplication> = {}): TrackerApplication {
  return {
    id: "a1",
    track: "INTERNSHIP",
    listingId: "l1",
    company: "Acme",
    role: "Software Engineer Intern",
    location: "Atlanta, GA",
    status: "APPLIED",
    appliedAt: "2026-09-10T12:00:00.000Z",
    updatedAt: "2026-09-10T12:00:00.000Z",
    lastEventAt: "2026-09-10T12:00:00.000Z",
    notes: null,
    url: "https://example.com/job",
    requisitionId: null,
    score: 72,
    rank: 5,
    likelyClosed: false,
    contactCount: 0,
    contactCompanyKey: null,
    referredBy: null,
    hasCoverLetter: false,
    ...overrides,
  };
}

const EMPTY_STATS: DashboardStats = {
  byStage: {
    APPLIED: 0,
    OA: 0,
    PHONE_SCREEN: 0,
    INTERVIEW: 0,
    OFFER: 0,
    REJECTED: 0,
    CLOSED: 0,
    SKIPPED: 0,
  },
  total: 0,
  submitted: 0,
  responded: 0,
  responseRate: null,
  definition: "Response rate = responded / submitted.",
};

describe("empty state", () => {
  it("dashboard shows every stage at zero and words instead of a rate", () => {
    render(<Dashboard stats={EMPTY_STATS} />);
    const stages = screen.getByLabelText("Applications by stage");
    expect(within(stages).getAllByText("0")).toHaveLength(8);
    expect(screen.getByTestId("response-rate").textContent).toBe("no submitted applications yet");
    expect(document.body.textContent).not.toMatch(/NaN|0%/);
    expect(screen.getByText("Response rate = responded / submitted.")).toBeTruthy();
  });

  it("kanban renders all eight empty columns plus a hint to /import and the `a` shortcut", () => {
    render(<TrackerView apps={[]} view="kanban" nowIso={NOW} />);
    const board = screen.getByTestId("kanban");
    expect(board.querySelectorAll("section")).toHaveLength(8);
    expect(screen.queryAllByTestId("tracker-card")).toHaveLength(0);
    const hint = screen.getByTestId("empty-hint");
    expect(within(hint).getByRole("link", { name: "Import" }).getAttribute("href")).toBe("/import");
    expect(hint.querySelector("kbd")?.textContent).toBe("a");
    // CSV round-trip links are present even when empty.
    expect(screen.getByRole("link", { name: "Export CSV" }).getAttribute("href")).toBe(
      "/api/applications/export",
    );
    expect(screen.getByRole("link", { name: "Import CSV" }).getAttribute("href")).toBe("/import");
  });

  it("list view shows the hint in place of rows", () => {
    render(<TrackerView apps={[]} view="list" nowIso={NOW} />);
    expect(screen.queryAllByTestId("tracker-row")).toHaveLength(0);
    expect(screen.getByTestId("tracker-list").textContent).toContain("No applications yet");
  });
});

describe("moving a hand-typed application to the other side", () => {
  const manual = app({ id: "m", listingId: null, company: "BAE Systems", role: "Entry Level Software Engineer" });

  it.each(["kanban", "list"] as const)("is offered in the %s view for those only", async (view) => {
    render(<TrackerView apps={[manual, app({ id: "linked" })]} view={view} nowIso={NOW} />);
    const buttons = screen.getAllByRole("button", { name: "move to full-time" });
    expect(buttons).toHaveLength(1);
    await act(async () => void fireEvent.click(buttons[0]));
    expect(moveApplicationAction).toHaveBeenLastCalledWith({ applicationId: "m", track: "FULL_TIME" });
    expect(screen.getByRole("status").textContent).toContain("BAE Systems — Entry Level Software Engineer is under full-time now");
  });

  it("says why when it couldn't", async () => {
    vi.mocked(moveApplicationAction).mockResolvedValueOnce({ ok: false, message: "no database" });
    render(<TrackerView apps={[{ ...manual, track: "FULL_TIME" }]} view="kanban" nowIso={NOW} />);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "move to internships" })));
    expect(screen.getByRole("alert").textContent).toContain("Could not move BAE Systems — Entry Level Software Engineer: no database");
  });
});

describe("manual applications", () => {
  it("renders a manual card with a manual marker, no score, and a working status select", () => {
    render(
      <TrackerView
        apps={[app({ id: "m1", listingId: null, score: null, rank: null, company: "Side Co", status: "OA" })]}
        view="kanban"
        nowIso={NOW}
      />,
    );
    const card = screen.getByTestId("tracker-card");
    expect(within(card).getByText("manual")).toBeTruthy();
    expect(within(card).getByText("Side Co")).toBeTruthy();
    expect(within(card).queryByText("72")).toBeNull();
    const select = within(card).getByRole("combobox") as HTMLSelectElement;
    expect(select.value).toBe("OA");
    // It sits in the OA column.
    const oa = screen.getByRole("region", { name: "OA: 1" });
    expect(within(oa).getByTestId("tracker-card")).toBe(card);
  });

  it("marks likely-closed listings", () => {
    render(<TrackerView apps={[app({ likelyClosed: true })]} view="list" nowIso={NOW} />);
    expect(within(screen.getByTestId("tracker-row")).getByText("closed?")).toBeTruthy();
  });
});

describe("untrusted text", () => {
  const hostile = app({
    company: NASTY,
    role: NASTY,
    notes: NASTY,
    location: NASTY,
    url: "javascript:window.__pwned=true",
  });

  for (const view of ["kanban", "list"] as const) {
    it(`${view}: renders markup in company/role/notes as literal text and drops a non-http href`, () => {
      render(<TrackerView apps={[hostile]} view={view} nowIso={NOW} />);
      const root = screen.getByTestId(view === "kanban" ? "tracker-card" : "tracker-row");
      expect(root.textContent).toContain("<b>bold</b>");
      expect(root.textContent).toContain("<script>");
      expect(root.querySelector("img, b, script")).toBeNull();
      for (const a of Array.from(document.querySelectorAll("a"))) {
        expect(a.getAttribute("href") ?? "").not.toMatch(/^javascript:/i);
      }
      expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
    });
  }

  it("opens a safe apply URL in a new tab without an opener", () => {
    render(<TrackerView apps={[app()]} view="list" nowIso={NOW} />);
    const link = screen.getByRole("link", { name: "open ↗" });
    expect(link.getAttribute("href")).toBe("https://example.com/job");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });
});

describe("failure handling", () => {
  it("keeps typed notes when the save fails, and shows why", async () => {
    vi.mocked(setTrackerNotesAction).mockResolvedValueOnce({ ok: false, message: "saving notes failed: db down" });
    render(<TrackerView apps={[app({ notes: "old" })]} view="kanban" nowIso={NOW} />);
    fireEvent.click(screen.getByRole("button", { name: /Notes for Acme/ }));
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "recruiter: Dana, follow up Fri" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "save" }));
    });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("db down"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("recruiter: Dana, follow up Fri");
    expect(setTrackerNotesAction).toHaveBeenCalledWith({ applicationId: "a1", notes: "recruiter: Dana, follow up Fri" });
  });

  it("reverts an optimistic status change the server rejected", async () => {
    let resolve!: (v: { ok: false; message: string }) => void;
    vi.mocked(setTrackerStatusAction).mockImplementationOnce(
      () => new Promise((r) => (resolve = r)),
    );
    render(<TrackerView apps={[app()]} view="kanban" nowIso={NOW} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "OA" } });
    // Optimistic: already in the OA column while the action is pending.
    await waitFor(() => expect(within(screen.getByRole("region", { name: "OA: 1" })).getByTestId("tracker-card")).toBeTruthy());
    await act(async () => resolve({ ok: false, message: "status change failed: nope" }));
    await waitFor(() => expect(screen.getByRole("region", { name: "applied: 1" })).toBeTruthy());
    expect(screen.getByRole("region", { name: "OA: 0" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Reverted");
  });
});

describe("contacts badge", () => {
  it("links a card to the people at that company, and is absent with nobody known", () => {
    render(
      <TrackerView
        apps={[app({ id: "a1", company: "AT&T, Inc.", contactCount: 2, contactCompanyKey: "at t" }), app({ id: "a2", company: "Ramp", contactCount: 0 })]}
        view="kanban"
        nowIso={NOW}
      />,
    );
    const [first, second] = screen.getAllByTestId("tracker-card");
    const link = within(first).getByRole("link", { name: "2 contacts" });
    expect(link.getAttribute("href")).toBe("/network?companyKey=at%20t");
    expect(within(second).queryByText(/contact/)).toBeNull();
  });
});

describe("referral badge", () => {
  it("names who referred you and links to them", () => {
    render(
      <TrackerView apps={[app({ id: "a1", referredBy: { id: "c 1", name: "Sam Lee" } })]} view="list" nowIso={NOW} />,
    );
    const link = screen.getByRole("link", { name: "referred by Sam Lee" });
    expect(link.getAttribute("href")).toBe("/network/c%201");
  });
});

describe("tracker search", () => {
  const apps = [
    app({ id: "a1", company: "IBM", role: "Backend Developer Intern" }),
    app({ id: "a2", company: "Stripe", role: "Software Engineer Intern", status: "OA" }),
  ];

  it("narrows both views as you type, and says how many match", () => {
    for (const view of ["kanban", "list"] as const) {
      render(<TrackerView apps={apps} view={view} nowIso={NOW} />);
      fireEvent.change(screen.getByRole("searchbox", { name: "Search applications" }), {
        target: { value: "stripe" },
      });
      expect(screen.queryByText("IBM")).toBeNull();
      expect(screen.getByText("Stripe")).toBeTruthy();
      expect(screen.getByText(/1 of 2 applications/)).toBeTruthy();
      cleanup();
    }
  });

  it("says when nothing matches and clears from there", () => {
    render(<TrackerView apps={apps} view="kanban" nowIso={NOW} />);
    const box = screen.getByRole<HTMLInputElement>("searchbox", { name: "Search applications" });
    fireEvent.change(box, { target: { value: "zzz" } });
    expect(screen.getByTestId("no-matches").textContent).toContain("zzz");
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(box.value).toBe("");
    expect(screen.getByText("IBM")).toBeTruthy();
  });

  it("focuses on / and clears on Escape", () => {
    render(<TrackerView apps={apps} view="list" nowIso={NOW} />);
    const box = screen.getByRole<HTMLInputElement>("searchbox", { name: "Search applications" });
    fireEvent.keyDown(document.body, { key: "/" });
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value: "ibm" } });
    fireEvent.keyDown(box, { key: "Escape" });
    expect(box.value).toBe("");
  });
});

describe("celebrating a move", () => {
  it("shows a celebration with Undo, and Undo moves the card back quietly", async () => {
    vi.mocked(setTrackerStatusAction).mockClear();
    render(<TrackerView apps={[app({ company: "Ramp", status: "APPLIED" })]} view="list" nowIso={NOW} />);
    await act(async () => {
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "INTERVIEW" } });
    });
    const toast = await screen.findByRole("status");
    expect(toast.textContent).toContain("Ramp");
    expect(setTrackerStatusAction).toHaveBeenLastCalledWith({ applicationId: "a1", status: "INTERVIEW" });

    await act(async () => {
      fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    });
    expect(setTrackerStatusAction).toHaveBeenLastCalledWith({ applicationId: "a1", status: "APPLIED" });
    // An undo is not news: no second celebration.
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("doesn't celebrate a step backwards", async () => {
    render(<TrackerView apps={[app({ company: "Ramp", status: "INTERVIEW" })]} view="list" nowIso={NOW} />);
    await act(async () => {
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "APPLIED" } });
    });
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });
});
