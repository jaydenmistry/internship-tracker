import type { AlertChannel, AlertKind } from "@/lib/alerts/types";
import { DEFAULT_ALERT_SETTINGS, type AlertSettings } from "@/lib/alerts/settings";

/**
 * Pure presentation data for /alerts. No React, no DOM, no I/O — and no import
 * that reaches the Prisma client, so the client bundle stays clean. The bounds
 * below mirror `AlertSettingsSchema`; the server re-validates regardless, these
 * only drive the native input affordances.
 */

export const KIND_LABELS: Record<AlertKind, string> = {
  DAILY_DIGEST: "Daily digest",
  HIGH_SCORE: "High score",
  CLOSING_SOON: "Closing soon",
};

export const KIND_BLURBS: Record<AlertKind, string> = {
  DAILY_DIGEST: "Roles that clear the digest score and haven't been in a digest yet.",
  HIGH_SCORE: "Fires as soon as a listing lands at or above the high-score threshold.",
  CLOSING_SOON: "Saved or high-scoring roles with a deadline in the window and no application.",
};

export const CHANNEL_LABELS: Record<AlertChannel, string> = {
  DISCORD: "Discord",
  EMAIL: "Email",
};

export const KINDS: AlertKind[] = ["DAILY_DIGEST", "HIGH_SCORE", "CLOSING_SOON"];

type NumericKey = {
  [K in keyof AlertSettings]: AlertSettings[K] extends number ? K : never;
}[keyof AlertSettings];

export interface NumberField {
  key: NumericKey;
  label: string;
  hint: string;
  min: number;
  max: number;
  unit?: string;
  /** Shown with the full-time switch rather than among the rest. */
  fullTime?: true;
}

export const NUMBER_FIELDS: NumberField[] = [
  {
    key: "digestMinScore",
    label: "Digest score minimum",
    hint: "A new internship needs at least this score to appear in the daily digest.",
    min: 0,
    max: 100,
  },
  {
    key: "digestLookbackDays",
    label: "Digest lookback",
    hint: "How long after it was found a role can still make the digest, if its score only now gets there.",
    min: 1,
    max: 60,
    unit: "days",
  },
  {
    key: "highScoreMin",
    label: "High-score minimum",
    hint: "At or above this score an internship is alerted immediately, after every cycle.",
    min: 0,
    max: 100,
  },
  {
    key: "closingSoonDays",
    label: "Closing-soon window",
    hint: "A deadline this many calendar days out (or fewer) counts as closing soon.",
    min: 1,
    max: 90,
    unit: "days",
  },
  {
    key: "maxItemsPerDigest",
    label: "Max items per digest",
    hint: "Listings named in one digest; anything beyond is counted, not listed.",
    min: 1,
    max: 200,
  },
  {
    key: "maxAlertsPerRun",
    label: "Max alerts per run",
    hint: "Cap on per-listing alerts in one run, applied after dedupe so a backlog drains over later runs.",
    min: 1,
    max: 200,
  },
  {
    key: "fullTimeDigestMinScore",
    label: "Full-time digest minimum",
    hint: "A new full-time role needs at least this score to appear in the daily digest.",
    min: 0,
    max: 100,
    fullTime: true,
  },
  {
    key: "fullTimeHighScoreMin",
    label: "Full-time high-score minimum",
    hint: "At or above this score a full-time role is alerted immediately.",
    min: 0,
    max: 100,
    fullTime: true,
  },
];

export interface ToggleField {
  key: "discordEnabled" | "emailEnabled";
  channel: AlertChannel;
}

export const TOGGLE_FIELDS: ToggleField[] = [
  { key: "discordEnabled", channel: "DISCORD" },
  { key: "emailEnabled", channel: "EMAIL" },
];

/** Settings as form strings, so a half-typed number never becomes NaN. */
export type SettingsForm = Record<NumericKey, string> & {
  discordEnabled: boolean;
  emailEnabled: boolean;
  fullTimeEnabled: boolean;
};

export function toForm(settings: AlertSettings): SettingsForm {
  const { discordEnabled, emailEnabled, fullTimeEnabled } = settings;
  const form = { discordEnabled, emailEnabled, fullTimeEnabled } as SettingsForm;
  for (const field of NUMBER_FIELDS) form[field.key] = String(settings[field.key]);
  return form;
}

/**
 * Form back to a payload for the Server Action. Returns the first problem
 * rather than a partial object: the action validates again, but catching an
 * empty box here keeps the error next to the field that caused it.
 */
export function fromForm(form: SettingsForm): { ok: true; value: AlertSettings } | { ok: false; message: string } {
  const out: Record<string, number | boolean> = {
    discordEnabled: form.discordEnabled,
    emailEnabled: form.emailEnabled,
    fullTimeEnabled: form.fullTimeEnabled,
  };
  for (const field of NUMBER_FIELDS) {
    const raw = form[field.key].trim();
    const value = Number(raw);
    const problem =
      raw === "" || !Number.isInteger(value)
        ? "must be a whole number"
        : value < field.min || value > field.max
          ? `must be between ${field.min} and ${field.max}`
          : null;
    if (problem && field.fullTime && !form.fullTimeEnabled) {
      // Its box is hidden, so there is nothing on screen to correct.
      out[field.key] = DEFAULT_ALERT_SETTINGS[field.key];
      continue;
    }
    if (problem) return { ok: false, message: `${field.label} ${problem}.` };
    out[field.key] = value;
  }
  return { ok: true, value: out as unknown as AlertSettings };
}
