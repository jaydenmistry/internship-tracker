"use client";

import { useState, useTransition } from "react";
import { stopUsingResumeAction } from "./actions";

/** Drops one side's own resume, so that side uses the shared one again. */
export default function StopUsingButton({ id }: { id: string }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <>
      {error && <span className="text-subhead text-bad">{error}</span>}
      <button
        type="button"
        disabled={pending}
        className="btn disabled:opacity-60"
        onClick={() =>
          startTransition(async () => {
            const res = await stopUsingResumeAction({ id }).catch(() => ({ ok: false as const, message: "Couldn't reach the app." }));
            setError(res.ok ? null : res.message);
          })
        }
      >
        Stop using it
      </button>
    </>
  );
}
