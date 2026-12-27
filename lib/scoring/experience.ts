/**
 * Reads how many years of experience a posting requires. Pure: no config, no I/O.
 *
 * New-grad lists are full of plain "Software Engineer" roles, and what tells an
 * entry-level one from the rest is a line like "2+ years of professional
 * experience". The same postings say "3+ years preferred", "a 4-year degree",
 * "vests over 4 years" and "bachelor's, or 4 years of equivalent experience",
 * none of which is a requirement on someone with the degree.
 */

export interface Experience {
  /** The fewest years that meet the posting's highest requirement: "2-4 years" is 2. */
  years: number;
  /** The requirement as the posting writes it. */
  matched: string;
}

const WORDS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};
const NUMBER = String.raw`\d{1,2}(?:\.\d)?|zero|one|two|three|four|five|six|seven|eight|nine|ten`;
/** Past this it's a company talking about itself: "over 30 years of industry experience". */
const MOST_YEARS = 12;

/** "3+ years", "2-4 yrs", "two (2) years", "3 or more years", "5 to 7 years", "between 1 and 3 years". */
const YEARS_RE = new RegExp(
  String.raw`(?<![\d.$]|\blevel )\b(${NUMBER})\s*(?:\(\s*\d{1,2}\s*\+?\s*\))?\s*(\+|plus\b|or\s+more\b)?\s*(?:(?:-|–|—|\bto\b|(?<=\bbetween (?:${NUMBER}) )and\b)\s*(?:${NUMBER})\s*(?:\(\s*\d{1,2}\s*\))?\s*\+?)?\s*(?:or\s+more\s+)?(?:years?|yrs?)\b['’.]?`,
  "gi",
);

/** Says the years are something you bring: "of experience", "professional", "building systems". */
const EXPERIENCE_AFTER_RE =
  /^\s*(?:\([^)]*\)\s*)?(?:(?:or\s+more|or\s+less|or\s+fewer|minimum)\s+)?(?:(?:of|in|as|with)\b[^.;]{0,80}?\b(?:experience|exp|professional|industry|work|employment|engineer(?:ing)?|developer|development|programming|coding|software|role|position)\b|(?:[\w/+#.-]+\s+){0,5}(?:experience|exp)\b|(?:working|building|developing|designing|writing|coding|programming|shipping|managing|deploying|administering|professional|professionally|full[-\s]time|hands[-\s]on|relevant|related)\b)/i;
const EXPERIENCE_BEFORE_RE = /\b(?:experience|minimum|at\s+least|requires?|must\s+have)\b[^.;]{0,60}$/i;
/** "5+ years" standing alone says it too; "stayed for 10+ years, citing our culture" doesn't. */
const BARE_AFTER_RE = /^\s*(?:$|\(|(?:of|in|with)\b)/i;

/** Years of something else. */
const OTHER_AFTER_RE =
  /^\s*(?:ago|old\b|of\s+age|or\s+older|degree|college|university|program|rotation|contract|commitment|term\b|warranty|vest|in\s+business|in\s+a\s+row|anniversar|of\s+(?:service|tenure|college|university|study|school|undergraduate|coursework|(?:u\.?\s?s\.?\s+)?residen)|(?:[\w-]+\s+){0,3}education\s+(?:and\/)?or\s+experience)/i;
const OTHER_BEFORE_RE =
  /\b(?:(?:after|first|past|last|next|within|every|founded|over\s+the|for\s+(?:over|more\s+than|the)|combined|collective|vest\w*(?:\s+over)?|cliff|our|we(?:['’]ve|\s+have)|company)\b[^.;]{0,25}|(?:a|our)\s+|^with\s+(?:over|more\s+than|nearly|almost)\s+|\b(?:alongside|learn(?:ing)?\s+from|mentor\w*\s+(?:by|from)|(?:led|founded)\s+by)\b[^.;]{0,60}|\b(?:resid\w+|lived)\b.{0,60})$/i;
/** Asked of the other levels one posting covers: "Entry: 0-3 years. Senior: 7+ years". */
const HIGHER_LEVEL_RE =
  /\b(?:mid|intermediate|journeyman|senior|sen|sr|lead|staff|principal|expert|(?:level|engineer|developer|analyst|scientist)\s+(?:ii|iii|iv|v|[2-9]))\b[^.;]{0,40}$/i;
/** A line, or a heading over several, that belongs to one level of a posting that covers more: "Level 3 - 5 years". */
const LEVEL_LINE_RE = /^\W*(?:software\s+)?(?:level|engineer|developer|analyst|scientist)\s+(i{1,3}|iv|v|[1-9])\b/i;
/** "5+ years of experience in embedded software (will consider new graduates)". */
const NEW_GRADS_TOO_RE =
  /\b(?:consider|open\s+to|welcom\w*|encourag\w*)\s+(?:[\w-]+\s+){0,2}(?:new|recent)\s+(?:college\s+|university\s+)?grad/i;
/** What stands in for a bachelor's degree, which whoever has one can ignore. */
const SUBSTITUTE_BEFORE_RE =
  /\b(?:in\s+lieu\s+of|instead\s+of|(?:no|without\s+an?)\s+(?:degree|bachelor\S*)|substitut\w*|high\s+school|ged|associate(?:['’]?s)?\s+degree)\b[^.;]{0,60}$/i;
const SUBSTITUTE_AFTER_RE =
  /^[^.;]{0,140}?\b(?:in\s+lieu\s+of|instead\s+of|in\s+place\s+of|substitut\w*|or\s+(?:an?\s+)?(?:bachelor|b\.?s\.?\b|(?:\w+\s+){0,2}degree))/i;
/** What you would have by the end of it, or how long people stay. */
const GAINED_BEFORE_RE = /\b(?:gain(?:ed|ing)?|path\s+to|been|stayed|served)\b[^.;]{0,30}$/i;
/** A ceiling, not a floor: "0-2 years" says the same with a zero. So does "new grad to 5 years". */
const CEILING_BEFORE_RE =
  /\b(?:up\s+to|at\s+most|less\s+than|fewer\s+than|under|no(?:t)?\s+more\s+than|not\s+(?:to\s+)?exceed(?:ing)?|maximum(?:\s+of)?|max|(?:grads?|graduates?|entry[-\s]level|junior)\s*(?:to|through|-|–))\s*(?:~|about\s+|approximately\s+)?$/i;
const CEILING_AFTER_RE = /^\s*(?:(?:[\w/-]+\s+){0,5}experience\s+)?(?:or\s+(?:less|fewer)|max(?:imum)?)\b/i;

/** The years themselves are optional. "3+ years, preferably with APIs" are not. */
const OPTIONAL_BEFORE_RE = /\b(?:preferred|preferably|ideally|bonus|nice\s+to\s+have|a\s+plus)\b[^.;]{0,40}$/i;
const OPTIONAL_AFTER_RE =
  /^[^.;(]{0,140}?\b(?:preferred|a\s+(?:strong\s+|big\s+|huge\s+)?plus|nice\s+to\s+have|a\s+bonus|desired|desirable|helpful|an?\s+(?:advantage|asset)|advantageous|not\s+required)\b/i;
const PREFERRED_HEADING_RE =
  /\b(?:preferred|preferences|desired|desirable|nice[-\s]to[-\s]haves?|good[-\s]to[-\s]haves?|bonus|pluses|plus|ideal|extra\s+credit|stand\s+out|set\s+you\s+apart|even\s+better|additional\s+(?:skills|qualifications))\b/i;
const OTHER_HEADING_RE =
  /\b(?:required?|requirements?|minimum|basic|must[-\s]haves?|qualifications?|what\s+you|who\s+you|you\s+(?:have|are|bring|will)|about|responsibilit\w*|benefits|compensation|salary|perks|duties|the\s+role|overview|education|skills|experience|how\s+to\s+apply)\b/i;
const MAX_HEADING = 90;

const BACHELORS_RE = /\bbachelor|\bb\.?\s?s\.?c?\b|\bb\.?a\b|\bundergraduate\b|\bcollege\s+degree|\bfour[-\s]year\s+degree|\b4[-\s]year\s+degree/i;
const HIGHER_RE = /\bmaster|\bm\.?\s?s\.?\b|\bph\.?\s?d/i;
const DEGREE_RE = /\bdegree|\bbachelor|\bb\.?\s?s\.?\b|\bmaster|\bm\.?\s?s\.?\b|\bdiploma/i;

const toNumber = (text: string): number => WORDS[text.toLowerCase()] ?? Math.floor(Number(text));

interface Found extends Experience {
  start: number;
}

/** Every "N years" in one line that is experience you must already have. */
function requirementsIn(line: string): Found[] {
  const found: Found[] = [];
  for (const match of line.matchAll(YEARS_RE)) {
    const start = match.index;
    const end = start + match[0].length;
    const before = line.slice(Math.max(0, start - 200), start);
    const after = line.slice(end, end + 160);
    if (OTHER_AFTER_RE.test(after) || OTHER_BEFORE_RE.test(before) || GAINED_BEFORE_RE.test(before)) continue;
    // The rest of the line is about that level too.
    if (HIGHER_LEVEL_RE.test(before)) break;
    if (OPTIONAL_BEFORE_RE.test(before) || OPTIONAL_AFTER_RE.test(after)) continue;
    if (SUBSTITUTE_BEFORE_RE.test(before) || SUBSTITUTE_AFTER_RE.test(after)) continue;
    // "Bachelor's degree or 4 years of experience": the degree is enough.
    const instead = /\bor\b((?:(?!\b(?:and|with|plus)\b).){0,50})$/i.exec(before);
    if (instead && DEGREE_RE.test(before.slice(0, instead.index))) continue;
    const says = EXPERIENCE_AFTER_RE.exec(after);
    if (!says && !(match[2] && BARE_AFTER_RE.test(after)) && !EXPERIENCE_BEFORE_RE.test(before)) continue;
    const asked = toNumber(match[1]);
    if (asked > MOST_YEARS) continue;
    found.push({
      years: CEILING_BEFORE_RE.test(before) || CEILING_AFTER_RE.test(after) ? 0 : asked,
      matched: line.slice(start, end + (says?.[0].length ?? 0)),
      start,
    });
  }
  return found;
}

/**
 * One line's requirement. "Bachelor's with 2 years, or a master's with none"
 * offers alternatives, and the one for a bachelor's is the one that counts;
 * when it isn't clear which that is, the lowest.
 */
function requirementOf(line: string): Experience | null {
  const found = requirementsIn(line);
  if (found.length === 0) return null;
  if (NEW_GRADS_TOO_RE.test(line)) return { years: 0, matched: found[0].matched };
  const forBachelors = found.find((f, i) => {
    const beside = line.slice(i === 0 ? 0 : found[i - 1].start + 1, f.start);
    return BACHELORS_RE.test(beside) && !HIGHER_RE.test(beside);
  });
  return forBachelors ?? found.reduce((low, f) => (f.years < low.years ? f : low));
}

/** Lines as the posting lays them out; long ones into sentences. */
function linesOf(text: string): string[] {
  return text
    .split(/\n+|(?<=[.!?;])\s+(?=[A-Z(•])|\s[•·▪]\s/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** The highest requirement in the posting, or null when it states none. */
export function parseExperience(postingText: string | null): Experience | null {
  if (!postingText) return null;
  let preferred = false;
  let higherLevel = false;
  let highest: Experience | null = null;
  for (const line of linesOf(postingText)) {
    const level = LEVEL_LINE_RE.exec(line)?.[1];
    if (level) higherLevel = !/^(?:i|1)$/i.test(level);
    else if (line.length <= MAX_HEADING && !/\d/.test(line)) {
      if (PREFERRED_HEADING_RE.test(line)) preferred = true;
      else if (OTHER_HEADING_RE.test(line) && (line.endsWith(":") || line.split(" ").length <= 8)) {
        preferred = false;
        higherLevel = false;
      }
    }
    if (preferred || higherLevel) continue;
    const required = requirementOf(line);
    if (required && (highest === null || required.years > highest.years)) highest = required;
  }
  return highest && { years: highest.years, matched: highest.matched.trim() };
}
