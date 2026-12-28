"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

let wentBack = false;
if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    wentBack = true;
  });
}

/**
 * Goes on the pages that show what you've applied to. Next opens a page reached
 * with Back or Forward as it was last loaded, so a role you applied to since
 * would look untouched. This loads it again, as following a link does.
 */
export default function FreshOnBack() {
  const router = useRouter();
  useEffect(() => {
    if (wentBack) router.refresh();
    wentBack = false;
  }, [router]);
  return null;
}
