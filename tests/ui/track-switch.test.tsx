// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const router = { replace: vi.fn(), refresh: vi.fn() };
const pathname = vi.fn(() => "/");
const setTrackAction = vi.fn<(payload: unknown) => Promise<{ ok: true } | { ok: false; message: string }>>();
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => pathname() }));
vi.mock("@/app/actions", () => ({ setTrackAction: (payload: unknown) => setTrackAction(payload) }));

const { default: TrackSwitch } = await import("@/components/TrackSwitch");
const { default: TrackOnScreen } = await import("@/components/TrackOnScreen");
const { isSwitching } = await import("@/components/track-on-screen");

beforeEach(() => {
  setTrackAction.mockResolvedValue({ ok: true });
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  pathname.mockReturnValue("/");
  window.history.replaceState(null, "", "/");
});

const press = (key: string, target: Element | Window = window) =>
  act(async () => void fireEvent.keyDown(target, { key, bubbles: true, cancelable: true }));

describe("TrackSwitch", () => {
  it("marks the side that's showing and saves the other when clicked", async () => {
    render(<TrackSwitch track="INTERNSHIP" variant="segmented" />);
    expect(screen.getByRole("button", { name: "Internships" }).getAttribute("aria-pressed")).toBe("true");
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Full-time" })));
    expect(setTrackAction).toHaveBeenCalledExactlyOnceWith({ track: "FULL_TIME" });
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("does nothing when the side already showing is clicked", async () => {
    render(<TrackSwitch track="FULL_TIME" variant="segmented" />);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Full-time" })));
    expect(setTrackAction).not.toHaveBeenCalled();
  });

  it("leaves the old side's filters behind on the listings page, and brings them back", async () => {
    window.history.replaceState(null, "", "/?term=Summer+2027");
    const { unmount } = render(<TrackSwitch track="INTERNSHIP" variant="segmented" />);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Full-time" })));
    expect(router.replace).toHaveBeenLastCalledWith("/", { scroll: false });
    unmount();

    window.history.replaceState(null, "", "/?min=70");
    render(<TrackSwitch track="FULL_TIME" variant="segmented" />);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Internships" })));
    expect(router.replace).toHaveBeenLastCalledWith("/?term=Summer+2027", { scroll: false });
  });

  it("loads the page once: a new address by going there, the same one by refreshing", async () => {
    window.history.replaceState(null, "", "/?min=70");
    render(<TrackSwitch track="INTERNSHIP" variant="segmented" />);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Full-time" })));
    expect(router.replace).toHaveBeenCalledOnce();
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("goes by the page on screen when the layout around it is out of date", async () => {
    // The side was changed on another device: the next page here is on it, the layout isn't.
    render(
      <>
        <TrackSwitch track="INTERNSHIP" variant="segmented" />
        <TrackOnScreen track="FULL_TIME" />
      </>,
    );
    expect(screen.getByRole("button", { name: "Full-time" }).getAttribute("aria-pressed")).toBe("true");
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Internships" })));
    expect(setTrackAction).toHaveBeenCalledExactlyOnceWith({ track: "INTERNSHIP" });
  });

  it("works where the browser blocks storage, remembering nothing", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });
    render(<TrackSwitch track="INTERNSHIP" variant="segmented" />);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Full-time" })));
    expect(setTrackAction).toHaveBeenCalledOnce();
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("says when it's under way, so the table leaves the address alone", async () => {
    let finish: (answer: { ok: true }) => void = () => {};
    setTrackAction.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    render(<TrackSwitch track="INTERNSHIP" variant="segmented" />);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Full-time" })));
    expect(isSwitching()).toBe(true);
    expect(screen.getByRole("group").getAttribute("aria-busy")).toBe("true");
    await act(async () => finish({ ok: true }));
    expect(isSwitching()).toBe(false);
  });

  it("stays on the page you're on anywhere else", async () => {
    pathname.mockReturnValue("/tracker");
    render(<TrackSwitch track="INTERNSHIP" variant="pill" />);
    await act(async () => void fireEvent.click(screen.getByRole("button")));
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("says so when switching fails, and changes nothing", async () => {
    setTrackAction.mockResolvedValue({ ok: false, message: "Switching failed: no database" });
    render(<TrackSwitch track="INTERNSHIP" variant="segmented" />);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Full-time" })));
    expect(screen.getByRole("alert").textContent).toContain("no database");
    expect(router.refresh).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Internships" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the error for the phone's pill too, which has no room for it", async () => {
    setTrackAction.mockResolvedValue({ ok: false, message: "Switching failed: no database" });
    render(<TrackSwitch track="INTERNSHIP" variant="pill" />);
    await act(async () => void fireEvent.click(screen.getByRole("button")));
    expect(screen.getByRole("alert").textContent).toContain("no database");
  });

  it("leaves M alone under a dialog, and on the import page, which has its own", async () => {
    const { rerender } = render(
      <>
        <TrackSwitch track="INTERNSHIP" variant="segmented" shortcut />
        <div role="dialog" aria-modal="true" />
      </>,
    );
    await press("m");
    rerender(<TrackSwitch track="INTERNSHIP" variant="segmented" shortcut />);
    window.history.replaceState(null, "", "/import");
    await press("m");
    expect(setTrackAction).not.toHaveBeenCalled();
    window.history.replaceState(null, "", "/tracker");
    await press("m");
    expect(setTrackAction).toHaveBeenCalledOnce();
  });

  it("switches on M, but never while typing, with a modifier, or when something else took the key", async () => {
    render(
      <>
        <TrackSwitch track="INTERNSHIP" variant="segmented" shortcut />
        {/* The other copy (phone bar) must not answer too, or M would switch twice. */}
        <TrackSwitch track="INTERNSHIP" variant="pill" />
        <input aria-label="search" />
        <div data-testid="taken" onKeyDown={(e) => e.preventDefault()} />
      </>,
    );
    await press("m", screen.getByLabelText("search"));
    await press("m", screen.getByTestId("taken"));
    await act(async () => void fireEvent.keyDown(window, { key: "m", ctrlKey: true }));
    expect(setTrackAction).not.toHaveBeenCalled();
    await press("m");
    expect(setTrackAction).toHaveBeenCalledExactlyOnceWith({ track: "FULL_TIME" });
  });
});
