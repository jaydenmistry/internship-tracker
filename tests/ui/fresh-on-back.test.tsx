// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const router = { refresh: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const { default: FreshOnBack } = await import("@/components/FreshOnBack");

afterEach(cleanup);

it("loads the page again when it was reached with Back, and only then", () => {
  render(<FreshOnBack />);
  expect(router.refresh).not.toHaveBeenCalled();

  cleanup();
  window.dispatchEvent(new PopStateEvent("popstate"));
  render(<FreshOnBack />);
  expect(router.refresh).toHaveBeenCalledTimes(1);

  // The next page opened with a link is already fresh.
  cleanup();
  render(<FreshOnBack />);
  expect(router.refresh).toHaveBeenCalledTimes(1);
});
