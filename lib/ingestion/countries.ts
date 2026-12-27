/**
 * Which countries a posting's locations are in. Pure.
 *
 * Sources write places every way there is: "Atlanta, GA", "NYC", "US-WA-Bellevue",
 * "Dallas, Texas", "India - Hyderabad", "Remote Canada", "London, Paris, New York".
 *
 * The two ways to be wrong don't cost the same. A foreign office taken for an
 * American one is a role you skip; an American one taken for foreign is a role
 * you never see, because scoring rules it out. So any sign of the US counts,
 * and a name that could be either ("Vienna", "New Brunswick") counts as foreign
 * only next to something that says so.
 */

const STATES: Record<string, string> = {
  AL: "alabama", AK: "alaska", AZ: "arizona", AR: "arkansas", CA: "california", CO: "colorado", CT: "connecticut",
  DE: "delaware", FL: "florida", GA: "georgia", HI: "hawaii", ID: "idaho", IL: "illinois", IN: "indiana", IA: "iowa",
  KS: "kansas", KY: "kentucky", LA: "louisiana", ME: "maine", MD: "maryland", MA: "massachusetts", MI: "michigan",
  MN: "minnesota", MS: "mississippi", MO: "missouri", MT: "montana", NE: "nebraska", NV: "nevada", NH: "new hampshire",
  NJ: "new jersey", NM: "new mexico", NY: "new york", NC: "north carolina", ND: "north dakota", OH: "ohio",
  OK: "oklahoma", OR: "oregon", PA: "pennsylvania", RI: "rhode island", SC: "south carolina", SD: "south dakota",
  TN: "tennessee", TX: "texas", UT: "utah", VT: "vermont", VA: "virginia", WA: "washington", WV: "west virginia",
  WI: "wisconsin", WY: "wyoming", DC: "district of columbia", PR: "puerto rico",
};
const STATE_NAMES = new Set(Object.values(STATES));
const PROVINCES = new Set(["ON", "BC", "QC", "AB", "MB", "SK", "NS", "NB", "NL", "PE", "YT", "NT", "NU"]);
const PROVINCE_NAMES = new Set([
  "ontario", "british columbia", "quebec", "québec", "alberta", "manitoba", "saskatchewan", "nova scotia",
  "new brunswick", "newfoundland", "prince edward island",
]);

/** American places that are written without a state. */
const US_CITIES = new Set([
  "nyc", "new york city", "manhattan", "brooklyn", "sf", "south sf", "san francisco", "south san francisco",
  "bay area", "san francisco bay area", "sf bay area", "east bay area", "south bay", "silicon valley", "palo alto", "mountain view",
  "menlo park", "sunnyvale", "santa clara", "san jose", "san mateo", "redwood city", "cupertino", "berkeley",
  "oakland", "emeryville", "los angeles", "santa monica", "el segundo", "long beach", "irvine", "san diego",
  "seattle", "bellevue", "redmond", "austin", "dallas", "houston", "chicago", "boston", "atlanta", "denver",
  "boulder", "miami", "philadelphia", "pittsburgh", "minneapolis", "detroit", "ann arbor", "cincinnati",
  "raleigh", "durham", "charlotte", "nashville", "salt lake city", "phoenix", "arlington", "reston", "mclean",
  "washington dc", "washington d.c.", "d.c.", "ashburn", "scotts valley", "hawthorne", "starbase",
  "fremont", "pleasanton", "milpitas", "burlingame", "foster city", "sacramento", "las vegas", "portland", "tempe",
  "scottsdale", "tucson", "san antonio", "plano", "irving", "fort worth", "indianapolis", "columbus", "cleveland",
  "milwaukee", "madison", "st. louis", "saint louis", "kansas city", "omaha", "tampa", "orlando", "jacksonville",
  "huntsville", "jersey city", "hoboken", "stamford", "princeton", "baltimore", "annapolis junction", "fort meade",
  "herndon", "chantilly", "tysons", "colorado springs", "boise", "lehi", "kirkland", "bothell", "hillsboro",
]);

/** Country names, codes and spellings → the code stored on the listing. */
const COUNTRIES: Record<string, string> = {
  "united states": "US", "united states of america": "US", usa: "US", us: "US", "u.s.": "US", "u.s.a.": "US",
  canada: "CA", can: "CA",
  "united kingdom": "UK", uk: "UK", "u.k.": "UK", gb: "UK", gbr: "UK", "great britain": "UK", england: "UK",
  scotland: "UK", wales: "UK", "northern ireland": "UK",
  germany: "DE", deutschland: "DE", deu: "DE", france: "FR", fra: "FR", ireland: "IE", irl: "IE",
  netherlands: "NL", nld: "NL", spain: "ES", esp: "ES", italy: "IT", ita: "IT",
  poland: "PL", pol: "PL", sweden: "SE", swe: "SE", denmark: "DK", finland: "FI", norway: "NO", portugal: "PT", prt: "PT",
  belgium: "BE", austria: "AT", switzerland: "CH", "czech republic": "CZ", czechia: "CZ", romania: "RO", rou: "RO",
  hungary: "HU", luxembourg: "LU", greece: "GR", bulgaria: "BG", serbia: "RS", croatia: "HR", slovakia: "SK",
  slovenia: "SI", estonia: "EE", latvia: "LV", lithuania: "LT", ukraine: "UA", turkey: "TR", türkiye: "TR", cyprus: "CY", malta: "MT",
  india: "IN", ind: "IN", singapore: "SG", sgp: "SG", japan: "JP", jpn: "JP", china: "CN", chn: "CN", "hong kong": "HK", hkg: "HK", taiwan: "TW",
  "south korea": "KR", korea: "KR", kor: "KR", "republic of korea": "KR", vietnam: "VN", thailand: "TH", malaysia: "MY", indonesia: "ID",
  philippines: "PH", pakistan: "PK", bangladesh: "BD", "sri lanka": "LK", nepal: "NP",
  australia: "AU", aus: "AU", "new zealand": "NZ", nz: "NZ",
  israel: "IL", isr: "IL", "united arab emirates": "AE", uae: "AE", are: "AE", qatar: "QA", "saudi arabia": "SA", egypt: "EG",
  jordan: "JO", lebanon: "LB", morocco: "MA", tunisia: "TN", nigeria: "NG", kenya: "KE", ghana: "GH", "south africa": "ZA",
  mexico: "MX", mex: "MX", méxico: "MX", brazil: "BR", bra: "BR", brasil: "BR", argentina: "AR", chile: "CL", colombia: "CO", peru: "PE",
  uruguay: "UY", "costa rica": "CR",
};

/** Foreign cities that turn up without a country, or with its two-letter code. */
const FOREIGN_CITIES: Record<string, string> = {
  toronto: "CA", vancouver: "CA", montreal: "CA", montréal: "CA", ottawa: "CA", waterloo: "CA", calgary: "CA",
  edmonton: "CA", mississauga: "CA", markham: "CA", kitchener: "CA",
  london: "UK", manchester: "UK", edinburgh: "UK", glasgow: "UK", bristol: "UK", leeds: "UK", belfast: "UK", cardiff: "UK",
  berlin: "DE", munich: "DE", münchen: "DE", hamburg: "DE", frankfurt: "DE", cologne: "DE", stuttgart: "DE",
  paris: "FR", toulouse: "FR", dublin: "IE", amsterdam: "NL", rotterdam: "NL", eindhoven: "NL", madrid: "ES", barcelona: "ES", milan: "IT", turin: "IT", rome: "IT",
  warsaw: "PL", krakow: "PL", kraków: "PL", wroclaw: "PL", wrocław: "PL", gdansk: "PL", gdańsk: "PL", stockholm: "SE", copenhagen: "DK", helsinki: "FI", oslo: "NO",
  lisbon: "PT", porto: "PT", brussels: "BE", vienna: "AT", zurich: "CH", zürich: "CH", geneva: "CH", lausanne: "CH", prague: "CZ",
  brno: "CZ", bucharest: "RO", "cluj-napoca": "RO", budapest: "HU", athens: "GR", sofia: "BG", belgrade: "RS", kyiv: "UA", lviv: "UA", istanbul: "TR",
  bangalore: "IN", bengaluru: "IN", hyderabad: "IN", mumbai: "IN", pune: "IN", chennai: "IN", delhi: "IN", "new delhi": "IN",
  gurgaon: "IN", gurugram: "IN", noida: "IN", kolkata: "IN",
  tokyo: "JP", osaka: "JP", shanghai: "CN", beijing: "CN", shenzhen: "CN", hangzhou: "CN", guangzhou: "CN", taipei: "TW", hsinchu: "TW",
  seoul: "KR", hanoi: "VN", "ho chi minh": "VN", "ho chi minh city": "VN", bangkok: "TH", "kuala lumpur": "MY", jakarta: "ID", manila: "PH",
  sydney: "AU", melbourne: "AU", brisbane: "AU", canberra: "AU", auckland: "NZ", wellington: "NZ",
  "tel aviv": "IL", haifa: "IL", herzliya: "IL", jerusalem: "IL", dubai: "AE", "abu dhabi": "AE", doha: "QA", riyadh: "SA", cairo: "EG",
  "cape town": "ZA", johannesburg: "ZA", nairobi: "KE", lagos: "NG", tbilisi: "GE",
  "mexico city": "MX", guadalajara: "MX", monterrey: "MX", "são paulo": "BR", "sao paulo": "BR", "nova lima": "BR", "buenos aires": "AR",
  santiago: "CL", bogota: "CO", bogotá: "CO", lima: "PE", montevideo: "UY",
};

/**
 * Foreign places with a well-known American namesake: Vienna, VA; Melbourne, FL;
 * Waterloo, IA; Rome, NY; Athens, GA; New Brunswick, NJ. On their own they say nothing.
 */
const NAMESAKES = new Set([
  "athens", "bristol", "geneva", "lima", "manchester", "melbourne", "rome", "vienna", "waterloo", "wellington",
  "new brunswick",
]);

/** Two-letter prefixes Workday puts in front of a place: "US-WA-Bellevue", "PL-Warsaw". */
const PREFIXES: Record<string, string> = {
  US: "US", CA: "CA", GB: "UK", UK: "UK", IE: "IE", DE: "DE", FR: "FR", NL: "NL", ES: "ES", IT: "IT", PL: "PL", SE: "SE", PT: "PT",
  CH: "CH", RO: "RO", IN: "IN", SG: "SG", JP: "JP", CN: "CN", HK: "HK", TW: "TW", KR: "KR", AU: "AU", IL: "IL", MX: "MX", BR: "BR",
};

const US_WORD_RE = /\bUSA\b|\bU\.S\.(?:A\.)?|\bUS\b|\bUnited\s+States\b/;

/** Between places: "Boston, MA; New Brunswick, NJ", "London, UK or New York, NY". */
const BETWEEN_PLACES_RE = /\s*[;|/&•]\s*|\s+(?:or|and)\s+/;
/** Within one: "Toronto, Ontario - Canada", "Los Angeles, CA (On-site)". */
const WITHIN_PLACE_RE = /\s*[,()]\s*|\s+[-–—]\s+/;
/** A code at the end of its part, with or without a ZIP: "Plano TX 75024". */
const TRAILING_CODE_RE = /^(.*?)\s*\b([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?$/;

const clean = (part: string): string =>
  part
    .toLowerCase()
    .replace(/\b(?:remote|hybrid|on-?site|in-?office|office|hq|headquarters|metropolitan|metro|greater|area|in|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const get = (table: Record<string, string>, key: string): string | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;

/** What one part of a place says. */
interface Part {
  name: string;
  /** Two capitals standing alone: "GA", "ON", "DE". */
  code: string | null;
  /** The country it names. */
  country: string | undefined;
  /** The country of the foreign city it names. */
  city: string | undefined;
  province: boolean;
  stateName: boolean;
  american: boolean;
}

function readPart(text: string): Part {
  const name = clean(text);
  // Both spellings: "area" is noise in "NYC metro area" but part of the name in "Bay Area".
  const names = [name, text.toLowerCase()];
  const code = /^[A-Z]{2}$/.test(text) ? text : null;
  return {
    name,
    code,
    country: get(COUNTRIES, names[0]) ?? get(COUNTRIES, names[1]),
    city: get(FOREIGN_CITIES, names[0]) ?? get(FOREIGN_CITIES, names[1]),
    province: PROVINCES.has(code ?? "") || names.some((n) => PROVINCE_NAMES.has(n)),
    // "New York" and "Washington" are more often the cities, standing by themselves.
    stateName: names.some((n) => STATE_NAMES.has(n) && n !== "new york" && n !== "washington"),
    american: names.some((n) => US_CITIES.has(n) || STATE_NAMES.has(n)),
  };
}

/** "Plano TX 75024" → "Plano", "TX". */
function splitCode(text: string): string[] {
  const [, before, code] = TRAILING_CODE_RE.exec(text) ?? [];
  return code in STATES || PROVINCES.has(code) ? [before, code].filter(Boolean) : [text];
}

/** Whether part `i` is an American state, and not the same two letters meaning something else. */
function isState(parts: readonly Part[], i: number): boolean {
  const part = parts[i];
  if (!part?.code || !(part.code in STATES)) return part?.stateName ?? false;
  const before = parts.slice(0, i);
  // The city's own country: "Berlin, DE", "Bengaluru, KA, IN", "Vancouver, CA".
  if (before.some((p) => p.city === part.code)) return false;
  // "Perth, WA, Australia", "Chennai, TN, India".
  const next = parts[i + 1]?.country;
  if (next && next !== "US") return false;
  // "Kanata, ON, CA" and "Quebec, CA" are in Canada, but "Ontario, CA" is in California.
  if (part.code === "CA" && before.at(-1)?.province) return before.length === 1 && before[0].name === "ontario";
  return true;
}

/** "US-WA-Bellevue", "PL-Warsaw". CA, DE, IL and IN are states as well, so the rest has to say which. */
function countriesOfPrefixed(code: string, rest: string): string[] {
  const country = PREFIXES[code];
  if (!country) return code in STATES ? ["US"] : [];
  if (!(code in STATES)) return [country];
  const parts = rest.split("-").map((p) => readPart(p.trim()));
  if (parts.some((p) => p.city === country || (country === "CA" && p.province))) return [country];
  return parts.some((p) => p.american) ? ["US"] : [];
}

function countriesOfPlace(place: string): string[] {
  if (/^remote$/i.test(place)) return ["US"];
  const prefix = /^([A-Z]{2})-(?=\S)/.exec(place);
  if (prefix) return countriesOfPrefixed(prefix[1], place.slice(prefix[0].length));
  const named = get(COUNTRIES, place.split("-", 1)[0].toLowerCase()); // "Romania-Bucharest Office"
  if (named) return [named];

  const found = new Set<string>();
  if (US_WORD_RE.test(place)) found.add("US");
  const parts = place.split(WITHIN_PLACE_RE).filter(Boolean).flatMap(splitCode).map(readPart);
  parts.forEach((part, i) => {
    if (part.american || isState(parts, i)) found.add("US");
    // The next part says whose this one is: "Malta, NY", "New Brunswick, New Jersey".
    else if (isState(parts, i + 1)) return;
    else if (part.country) found.add(part.country);
    else if (part.province) {
      if (i > 0 || !NAMESAKES.has(part.name)) found.add("CA");
    } else if (part.city && !parts[i + 1]?.province) {
      const said = parts.slice(i + 1).some((p) => p.code === part.city);
      if (said || !NAMESAKES.has(part.name)) found.add(part.city);
    }
  });
  return [...found];
}

/** Every code `deriveCountries` can give. */
export const COUNTRY_CODES: readonly string[] = [
  ...new Set([...Object.values(COUNTRIES), ...Object.values(FOREIGN_CITIES), ...Object.values(PREFIXES)]),
].sort();

/**
 * Country codes for a posting's locations, without repeats, in order. A bare
 * "Remote", or a remote posting whose places say nothing, counts as the US: the
 * search is for US-based work.
 */
export function deriveCountries(locations: readonly string[], remote: boolean): string[] {
  const out = new Set<string>();
  for (const location of locations) {
    for (const place of location.replace(/\s+/g, " ").trim().split(BETWEEN_PLACES_RE)) {
      for (const country of countriesOfPlace(place)) out.add(country);
    }
  }
  if (out.size === 0 && remote) out.add("US");
  return [...out];
}
