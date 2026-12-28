"use client";

import { X } from "lucide-react";
import { useState, useTransition } from "react";
import { KIT_GROUP_LABELS, KIT_GROUPS, MAX_KIT_ENTRIES, MAX_KIT_VALUE, type KitEntry, type KitGroup } from "@/lib/apply/kit";
import { TRACK_LABELS, TRACKS, type Track } from "@/lib/tracks";
import { saveKitAction } from "./actions";

const INPUT = "rounded-md border border-line bg-canvas px-2.5 text-body text-ink placeholder:text-faint";

const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export default function KitForm({ initial, saved }: { initial: KitEntry[]; saved: boolean }) {
  const [entries, setEntries] = useState(initial);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, startTransition] = useTransition();

  const change = (id: string, over: Partial<KitEntry>) => {
    setMessage(null);
    setEntries((all) => all.map((e) => (e.id === id ? { ...e, ...over } : e)));
  };
  const add = (group: KitGroup) =>
    setEntries((all) => [...all, { id: newId(), group, label: "", value: "", track: null }]);

  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        startTransition(async () => {
          const res = await saveKitAction(entries).catch((err: unknown) => ({
            ok: false as const,
            message: err instanceof Error ? err.message : String(err),
          }));
          setMessage(res.ok ? { ok: true, text: "Saved." } : { ok: false, text: res.message });
        });
      }}
    >
      {!saved && initial.some((e) => e.value !== "") && (
        <p className="text-callout text-warn">
          Some of this came from your cover letter letterhead. Check it, fill in the rest, then save.
        </p>
      )}

      {KIT_GROUPS.map((group) => (
        <fieldset key={group} className="card flex flex-col gap-2 p-3">
          <legend className="sr-only">{KIT_GROUP_LABELS[group]}</legend>
          <span aria-hidden className="eyebrow">
            {KIT_GROUP_LABELS[group]}
          </span>
          {entries
            .filter((e) => e.group === group)
            .map((e) => (
              <div key={e.id} className="flex flex-wrap items-start gap-2">
                <input
                  value={e.label}
                  required
                  maxLength={80}
                  aria-label="Name of the field"
                  placeholder="Field"
                  onChange={(event) => change(e.id, { label: event.target.value })}
                  className={`${INPUT} h-8 w-52 text-dim`}
                />
                {group === "answers" ? (
                  <textarea
                    value={e.value}
                    rows={3}
                    maxLength={MAX_KIT_VALUE}
                    aria-label={e.label || "Answer"}
                    onChange={(event) => change(e.id, { value: event.target.value })}
                    className={`${INPUT} order-last w-full resize-y py-1.5 leading-relaxed`}
                  />
                ) : (
                  <input
                    value={e.value}
                    maxLength={MAX_KIT_VALUE}
                    aria-label={e.label || "Value"}
                    onChange={(event) => change(e.id, { value: event.target.value })}
                    className={`${INPUT} h-8 min-w-40 flex-1`}
                  />
                )}
                <select
                  value={e.track ?? ""}
                  aria-label={`Which roles ${e.label || "this"} is for`}
                  onChange={(event) => change(e.id, { track: (event.target.value || null) as Track | null })}
                  className={`${INPUT} h-8 text-callout`}
                >
                  <option value="">Both</option>
                  {TRACKS.map((track) => (
                    <option key={track} value={track}>
                      {TRACK_LABELS[track]}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  aria-label={`Remove ${e.label || "this field"}`}
                  title="Remove"
                  onClick={() => setEntries((all) => all.filter((other) => other.id !== e.id))}
                  className="flex size-8 shrink-0 items-center justify-center rounded-md text-faint hover:bg-raised hover:text-ink"
                >
                  <X aria-hidden size={15} />
                </button>
              </div>
            ))}
          <button
            type="button"
            disabled={entries.length >= MAX_KIT_ENTRIES}
            onClick={() => add(group)}
            className="btn self-start disabled:opacity-50"
          >
            Add a field
          </button>
        </fieldset>
      ))}

      <div className="flex items-center gap-3">
        <button type="submit" disabled={pending} className="btn btn-primary disabled:opacity-60">
          {pending ? "Saving…" : "Save"}
        </button>
        {message && (
          <span role={message.ok ? "status" : "alert"} className={`text-callout ${message.ok ? "text-ok" : "text-bad"}`}>
            {message.text}
          </span>
        )}
      </div>
    </form>
  );
}
