/**
 * Reads a posting's pay as dollars per hour. Pure: no config, no I/O.
 *
 * About half the postings with text state pay, in every shape an ATS allows:
 * "$45-$70/hr", "$7650-$12667/mon", "$105K", "Hourly Pay Range $27—$40 USD",
 * "$47/hr for Undergrad, $53/hr for Graduate students". The same text is full
 * of money that isn't pay ("raised $150M", "a $2,000 housing stipend"), so an
 * amount counts only when a unit or a pay word next to it says so.
 */

type Unit = "hour" | "week" | "two weeks" | "month" | "year";

/** Working hours in each unit, for putting salaries and hourly pay on one scale. */
const HOURS: Record<Unit, number> = { hour: 1, week: 40, "two weeks": 80, month: 2080 / 12, year: 2080 };

/** What each unit can plausibly be. "$28.12 annual" is an hourly rate with a sloppy label. */
const PLAUSIBLE: Record<Unit, [low: number, high: number]> = {
  hour: [7, 300],
  week: [280, 12_000],
  "two weeks": [560, 24_000],
  month: [1_200, 25_000],
  year: [25_000, 900_000],
};

const NUMBER = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
const AMOUNT_RE = new RegExp(String.raw`\$\s?(${NUMBER})\s?(k\b|m\b|mm\b|b\b|bn\b|million|billion|trillion)?`, "gi");
/** "/hr", "/Yr.", "per hour" and "USD" can sit between the two ends of a range. */
const MAX_RANGE_GAP = 40;
const RANGE_GAP_RE = /^\s*(?:usd)?\s*(?:(?:\/|per\s+|an?\s+)\s*(?:hour|hr|month|mo|year|yr|week|wk)\b\.?)?\s*(?:-|–|—|\bto\b|\band\b|\bthrough\b)\s*(?:usd)?\s*$/i;
/** A second end written without its own dollar sign: "$45-70/hr". */
const BARE_END_RE = new RegExp(String.raw`^\s*(?:-|–|—)\s*(${NUMBER})\s?(k\b)?`, "i");

const UNIT_AFTER_RE =
  /^\s*(?:usd|us\s+dollars)?\s*(?:\/|\bper\b|\ban?\b|\beach\b)?\s*(p\/h|hour|hr|bi-?weekly|week|wk|month|mon?\b|year|yr|annum|annual)/i;
const UNIT_BEFORE_RE = /\b(hourly|hour|bi-?weekly|weekly|week|monthly|month|annual(?:ly|ized)?|yearly|year)\b/gi;
const PAY_WORD_RE = /\b(?:pay|paid|pays|rate|salary|salaries|wages?|compensation|earn|base|ranges?)\b/i;
/** "Hourly Rate: $33.00 Housing stipend…": the label settles what the amount is. */
const PAY_LABEL_RE = /\b(?:pay|rate|salary|wage|compensation)(?:\s+range)?\s*(?:(?:is|of)\s*)?:?\s*$/i;

/** Money that isn't the wage, by what follows it or leads into it. */
const EXTRA_AFTER_RE =
  /^\s*(?:usd\s*)?(?:[\w/-]+\s+){0,3}(?:stipend|bonus|relocation|housing|reimburse\w*|allowance|scholarship|credit|discount|gift|prize|match|insurance)/i;
const EXTRA_BEFORE_RE = /\b(?:stipend|bonus|relocation|housing|allowance|scholarship|reimburse\w*)\b[^.$]{0,25}$|\bup\s+to\s*$/i;
/** "Starting at $80,000", "$80,000+": the least on offer, with no word on the most. */
const FLOOR_BEFORE_RE = /\b(?:start(?:s|ing)?\s+(?:at|from)|from|at\s+least|minimum(?:\s+of)?|upwards?\s+of|no\s+less\s+than)\s*:?\s*$/i;
const FLOOR_AFTER_RE = /^\s*\+/;
const FOREIGN_AFTER_RE = /^[^.$]{0,12}\b(?:cad|gbp|eur|aud|sgd|hkd)\b/i;
const FOREIGN_BEFORE_RE = /(?:\b(?:ca|c|a|au|hk|sg|s|nz)|cad\s*)$/i;
const UNPAID_RE = /\bunpaid\s+(?:internship|position|role|opportunity)\b|\b(?:internship|position|role)\s+is\s+unpaid\b/i;

export interface Pay {
  /** Dollars per hour: the middle of the range, or of all the ranges listed. */
  hourly: number;
  /** The most any of those ranges reaches; Infinity when one names only where it starts. */
  highest: number;
  /** The amount as the posting writes it. */
  matched: string;
}

const toNumber = (digits: string, suffix: string | undefined): number =>
  Number(digits.replace(/,/g, "")) * (suffix?.toLowerCase() === "k" ? 1000 : 1);

function unitOf(word: string): Unit {
  const w = word.toLowerCase();
  if (w.startsWith("h") || w === "p/h") return "hour";
  if (w.startsWith("bi")) return "two weeks";
  if (w.startsWith("w")) return "week";
  if (w.startsWith("m")) return "month";
  return "year";
}

const fits = (unit: Unit, amount: number): boolean => amount >= PLAUSIBLE[unit][0] && amount <= PLAUSIBLE[unit][1];

/** The unit written beside the amount, or else the one its size implies when a pay word leads into it. */
function findUnit(amount: number, before: string, after: string): Unit | null {
  const next = UNIT_AFTER_RE.exec(after);
  if (next && fits(unitOf(next[1]), amount)) return unitOf(next[1]);
  const previous = [...before.matchAll(UNIT_BEFORE_RE)].at(-1);
  if (previous && PAY_WORD_RE.test(before) && fits(unitOf(previous[1]), amount)) return unitOf(previous[1]);
  if (!PAY_WORD_RE.test(before)) return null;
  return (["hour", "month", "year"] as const).find((unit) => fits(unit, amount)) ?? null;
}

function readPay(text: string): Pay | null {
  const amounts = [...text.matchAll(AMOUNT_RE)].map((m) => ({
    start: m.index,
    end: m.index + m[0].trimEnd().length,
    value: toNumber(m[1], m[2]),
    // "$150M raised" is never a wage.
    huge: m[2] !== undefined && m[2].toLowerCase() !== "k",
  }));

  const found: Pay[] = [];
  for (let i = 0; i < amounts.length; i += 1) {
    const { start, value: low, huge } = amounts[i];
    let { end } = amounts[i];
    let high = low;
    const next = amounts[i + 1];
    const bare = BARE_END_RE.exec(text.slice(end, end + 20));
    // The length check comes first: on a long run of spaces the pattern is slow enough to hang the worker.
    if (next && !next.huge && next.start - end <= MAX_RANGE_GAP && RANGE_GAP_RE.test(text.slice(end, next.start))) {
      high = next.value;
      end = next.end;
      i += 1;
    } else if (bare) {
      high = toNumber(bare[1], bare[2]);
      end += bare[0].length;
    }
    if (huge) continue;

    const before = text.slice(Math.max(0, start - 90), start);
    const after = text.slice(end, end + 45);
    if (FOREIGN_AFTER_RE.test(after) || FOREIGN_BEFORE_RE.test(before)) continue;
    const plainlyPay = PAY_LABEL_RE.test(before) || /^\s*(?:usd)?\s*(?:\/|per\s+|an\s+|p\/)\s*h/i.test(after);
    if (!plainlyPay && (EXTRA_AFTER_RE.test(after) || EXTRA_BEFORE_RE.test(before))) continue;

    // "$8K – $10K": a bare low end borrows the high end's thousands.
    const from = low < 1000 && high >= 20_000 ? low * 1000 : low;
    const middle = (from + Math.max(from, high)) / 2;
    const unit = findUnit(middle, before, after);
    if (unit) {
      found.push({
        hourly: middle / HOURS[unit],
        highest:
          high === low && (FLOOR_BEFORE_RE.test(before) || FLOOR_AFTER_RE.test(after))
            ? Infinity
            : Math.max(from, high) / HOURS[unit],
        matched: text.slice(start, end).replace(/\s+/g, " ").trim(),
      });
    }
  }
  if (found.length === 0) return null;
  // A pay table lists one rate per class year or city; its middle is a fair guess.
  found.sort((a, b) => a.hourly - b.hourly);
  return { ...found[Math.floor((found.length - 1) / 2)], highest: Math.max(...found.map((p) => p.highest)) };
}

/** The source's own pay field first; the posting's text when that says nothing. */
export function parsePay(salary: string | null, postingText: string | null): Pay | null {
  if (salary) {
    const listed = /unpaid/i.test(salary) ? { hourly: 0, highest: 0, matched: salary } : readPay(`Pay: ${salary}`);
    if (listed) return listed;
  }
  if (!postingText) return null;
  return readPay(postingText) ?? (UNPAID_RE.test(postingText) ? { hourly: 0, highest: 0, matched: "unpaid" } : null);
}
