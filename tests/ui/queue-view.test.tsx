// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueItem } from "@/lib/apply/queue";

const setStatus = vi.fn();
const setQueued = vi.fn();
vi.mock("@/app/listings/actions", () => ({
  setStatusAction: setStatus,
  setQueuedAction: setQueued,
  setSavedAction: vi.fn(),
  setDismissedAction: vi.fn(),
  setNotesAction: vi.fn(),
  splitMergeAction: vi.fn(),
}));
window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never;

const { default: QueueView } = await import("@/app/queue/QueueView");

const item = (id: string, over: Partial<QueueItem> = {}): QueueItem => ({
  id,
  company: `Co ${id}`,
  faangPlus: false,
  title: `Engineer ${id}`,
  location: "Atlanta, GA",
  url: `https://example.com/${id}`,
  onJobright: false,
  deadline: null,
  score: 70,
  payHourly: 60,
  rationale: null,
  postingText: "Build <b>things</b>.",
  hasCoverLetter: false,
  saved: false,
  dismissed: false,
  warnings: [],
  ...over,
});
const all = (...ids: string[]) => ids.map((id) => item(id));
const kit = [{ id: "gpa", group: "school" as const, label: "GPA", value: "3.9", track: null }];
const view = (items: QueueItem[]) => (
  <QueueView track="INTERNSHIP" items={items} kit={kit} resume={{ id: "r1", filename: "cv.pdf", hasFile: true }} nowIso="2026-12-28T12:00:00.000Z" />
);
const show = (items: QueueItem[]) => render(view(items));
/** Long enough that the next press isn't the tail of a double one. */
const wait = () => vi.setSystemTime(Date.now() + 1000);
const press = (key: string, init: KeyboardEventInit = {}) => act(async () => void fireEvent.keyDown(document.body, { key, ...init }));
const current = () => within(screen.getByRole("region", { name: "Current role" })).getByRole("heading").textContent;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setStatus.mockReset().mockImplementation(async ({ status }: { status: string }) => ({ ok: true, status: status === "NOT_APPLIED" ? null : status }));
  setQueued.mockReset().mockResolvedValue({ ok: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("apply queue", () => {
  it("marks a role applied and moves to the next one waiting", async () => {
    show(all("a", "b", "c"));
    expect(current()).toBe("Engineer a");
    await press("a");
    expect(setStatus).toHaveBeenCalledWith({ listingId: "a", status: "APPLIED" });
    expect(current()).toBe("Engineer b");
    expect(screen.getByText("2 to go.")).toBeTruthy();

    // Skipping keeps it in the queue, and comes back round to it.
    await press("n");
    expect(current()).toBe("Engineer c");
    await press("n");
    expect(current()).toBe("Engineer b");
    expect(setStatus).toHaveBeenCalledTimes(1);
  });

  it("ignores a held key, so one press can't apply to the whole queue", async () => {
    show(all("a", "b", "c"));
    await press("a");
    for (let i = 0; i < 3; i++) {
      wait();
      await press("a", { repeat: true });
    }
    expect(setStatus).toHaveBeenCalledTimes(1);
  });

  it("counts a double press or double click once", async () => {
    show(all("a", "b", "c"));
    await press("a");
    await press("a");
    expect(setStatus).toHaveBeenCalledTimes(1);
    expect(current()).toBe("Engineer b");

    wait();
    const applied = () => screen.getByRole("button", { name: /^I applied/ });
    await act(async () => void fireEvent.click(applied()));
    await act(async () => void fireEvent.click(applied()));
    expect(setStatus.mock.calls.map(([call]) => call.listingId)).toEqual(["a", "b"]);

    // On the last role there's nowhere to move on to, and it isn't undone either.
    wait();
    await press("a");
    await press("a");
    expect(setStatus).toHaveBeenCalledTimes(3);
    expect(screen.getByText(/All done/)).toBeTruthy();
  });

  it("stays on the same role when the list is loaded again without the finished ones", async () => {
    const { rerender } = show(all("a", "b", "c", "d", "e"));
    await press("a");
    wait();
    await press("a");
    expect(current()).toBe("Engineer c");
    rerender(view(all("c", "d", "e")));
    expect(current()).toBe("Engineer c");
    wait();
    await press("a");
    expect(setStatus).toHaveBeenLastCalledWith({ listingId: "c", status: "APPLIED" });

    // If the role on screen is one of those gone, the first one waiting is next.
    await press("k");
    expect(current()).toBe("Engineer c");
    rerender(view(all("d", "e")));
    expect(current()).toBe("Engineer d");
  });

  it("leaves you where you are when an earlier role fails to save", async () => {
    let fail: (result: unknown) => void = () => {};
    setStatus.mockReturnValueOnce(new Promise((resolve) => (fail = resolve)));
    show(all("a", "b", "c"));
    await press("a");
    await press("j");
    expect(current()).toBe("Engineer c");
    await act(async () => fail({ ok: false, message: "db down" }));
    expect(current()).toBe("Engineer c");
    expect(screen.getByRole("alert").textContent).toContain("Co a — Engineer a: db down");
    expect(screen.getByText("3 to go.")).toBeTruthy();
  });

  it("goes back to the role when saving fails, still waiting", async () => {
    setStatus.mockResolvedValue({ ok: false, message: "Status change failed: db down" });
    show(all("a", "b"));
    await press("a");
    expect(current()).toBe("Engineer a");
    expect(screen.getByRole("alert").textContent).toContain("db down");
    expect(screen.getByText("2 to go.")).toBeTruthy();
  });

  it("undoes an application or a take-out by going back to it", async () => {
    show(all("a", "b"));
    await press("a");
    await press("k");
    expect(current()).toBe("Engineer a");
    await press("a");
    expect(setStatus).toHaveBeenLastCalledWith({ listingId: "a", status: "NOT_APPLIED" });
    expect(current()).toBe("Engineer a");

    await press("q");
    expect(setQueued).toHaveBeenLastCalledWith({ listingId: "a", value: false });
    expect(current()).toBe("Engineer b");
    await press("k");
    await press("q");
    expect(setQueued).toHaveBeenLastCalledWith({ listingId: "a", value: true });
  });

  it("says when it's all done, and what to do when nothing is queued", async () => {
    show(all("a"));
    await press("a");
    expect(screen.getByText(/All done/)).toBeTruthy();
    cleanup();
    show([]);
    expect(screen.getByText(/Nothing queued/)).toBeTruthy();
  });

  it("copies a kit field, links the resume, and shows warnings and the posting as text", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    show([item("a", { warnings: ["You applied to 3 roles here in the last 30 days."] })]);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: /GPA/ })));
    expect(writeText).toHaveBeenCalledWith("3.9");
    expect(screen.getByText("Copied")).toBeTruthy();
    expect(screen.getByRole("link", { name: /cv\.pdf/ }).getAttribute("href")).toBe("/api/resume/r1");
    expect(screen.getByText(/applied to 3 roles here/)).toBeTruthy();
    expect(screen.getByText("Build <b>things</b>.")).toBeTruthy();
  });

  it("opens only http(s) links, without handing over this page", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    show([item("a", { url: "javascript:alert(1)" }), item("b")]);
    await press("o");
    expect(open).not.toHaveBeenCalled();
    await press("n");
    await press("o");
    expect(open).toHaveBeenCalledWith("https://example.com/b", "_blank", "noopener,noreferrer");
    open.mockRestore();
  });
});
