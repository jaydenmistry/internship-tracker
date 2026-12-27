import { describe, expect, it } from "vitest";
import { COUNTRY_CODES, deriveCountries } from "@/lib/ingestion/countries";

describe("deriveCountries", () => {
  it.each<[string[], boolean, string[]]>([
    [["Atlanta, GA"], false, ["US"]],
    [["Washington, DC"], false, ["US"]],
    [["Toronto, ON, Canada"], false, ["CA"]],
    [["Toronto, ON"], false, ["CA"]],
    [["Vancouver"], false, ["CA"]],
    // Region code beats the Canadian-city fallback.
    [["Vancouver, WA"], false, ["US"]],
    [["London, UK"], false, ["UK"]],
    [["London, United Kingdom"], false, ["UK"]],
    [["Berlin, Germany"], false, ["DE"]],
    [["Dublin, Ireland"], false, ["IE"]],
    [["Amsterdam, Netherlands"], false, ["NL"]],
    [["Stockholm, Sweden"], false, ["SE"]],
    // Bare "Remote" → US (this app's context is US-remote).
    [["Remote"], false, ["US"]],
    [["Remote in USA"], false, ["US"]],
    [[], true, ["US"]],
    // Multi-country, deduped, insertion order.
    [["Atlanta, GA", "Toronto, ON"], false, ["US", "CA"]],
    [["Atlanta, GA", "Austin, TX"], false, ["US"]],
    // Unknown.
    [["Narnia"], false, []],
    [[], false, []],
    // The spellings sources really use.
    [["NYC"], false, ["US"]],
    [["SF"], false, ["US"]],
    [["Dallas, Texas"], false, ["US"]],
    [["Washington, D.C."], false, ["US"]],
    [["Los Angeles, CA (On-site)"], false, ["US"]],
    [["San Francisco Bay Area"], false, ["US"]],
    [["New York Metropolitan Area"], false, ["US"]],
    [["New York or San Francisco"], false, ["US"]],
    [["6105 Tennyson Pkwy, Suite 300, Plano TX 75024"], false, ["US"]],
    [["US-WA-Bellevue"], false, ["US"]],
    [["CA-Ontario-Toronto"], false, ["CA"]],
    [["PL-Warsaw-Lixa C"], false, ["PL"]],
    [["India - Hyderabad"], false, ["IN"]],
    [["Hong Kong"], false, ["HK"]],
    [["Seoul, South Korea"], false, ["KR"]],
    [["Remote Canada"], true, ["CA"]],
    [["Remote in Netherlands"], true, ["NL"]],
    [["The Netherlands"], false, ["NL"]],
    [["Romania-Bucharest Office"], false, ["RO"]],
    [["Remote - USA"], true, ["US"]],
    // An American office among foreign ones has to count, or the role looks closed to you.
    [["London, UK", "NYC"], false, ["UK", "US"]],
    [["London, Paris, New York"], false, ["UK", "FR", "US"]],
    // A state beside a name that is also a country or a foreign city.
    [["Malta, NY"], false, ["US"]],
    [["Paris, TX"], false, ["US"]],
    [["Dublin, CA"], false, ["US"]],
    [["London, ON"], false, ["CA"]],
    // The two letters can be the country's own.
    [["Berlin, DE"], false, ["DE"]],
    [["Bangalore, IN"], false, ["IN"]],
    [["Toronto, ON, CA"], false, ["CA"]],
    [["Bengaluru, KA, IN"], false, ["IN"]],
    [["Vancouver, CA"], false, ["CA"]],
    // The country after the letters settles it.
    [["Chennai, TN, India"], false, ["IN"]],
    [["Perth, WA, Australia"], false, ["AU"]],
    // American places with a foreign name. Taking one for foreign hides the role.
    [["New Brunswick, NJ"], false, ["US"]],
    [["New Brunswick, New Jersey, United States"], false, ["US"]],
    [["New Brunswick"], false, []],
    [["Moncton, New Brunswick"], false, ["CA"]],
    [["Ontario, CA"], false, ["US"]],
    [["Ontario, OR"], false, ["US"]],
    [["Ontario, Canada"], false, ["CA"]],
    [["Ontario, CA, Canada"], false, ["CA"]],
    [["Kanata, Ontario, CA"], false, ["CA"]],
    [["Vienna, VA"], false, ["US"]],
    [["Vienna, Virginia"], false, ["US"]],
    [["Vienna"], false, []],
    [["Vienna, Austria"], false, ["AT"]],
    [["Melbourne"], false, []],
    [["Athens"], false, []],
    [["Athens, GA"], false, ["US"]],
    [["Athens, Georgia"], false, ["US"]],
    [["Waterloo, ON"], false, ["CA"]],
    // Several places in one string: each is read by itself.
    [["Boston, MA; New Brunswick, NJ; New York, NY; High Wycombe, England"], false, ["US", "UK"]],
    [["London, UK or New York, NY"], false, ["UK", "US"]],
    [["Toronto, ON / New York, NY"], false, ["CA", "US"]],
    [["Vancouver, BC or Seattle, WA"], false, ["CA", "US"]],
    [["Bangalore, IN / Seattle, WA"], false, ["IN", "US"]],
    [["Boise, ID, London, UK"], false, ["US", "UK"]],
    // Workday's prefix is a country, except that four of them are also states.
    [["CA-San Diego"], false, ["US"]],
    [["IL-Chicago"], false, ["US"]],
    [["IN-Indianapolis"], false, ["US"]],
    [["IN-Bangalore"], false, ["IN"]],
    [["DE-Berlin-Trion Building"], false, ["DE"]],
    [["CA-Somewhere"], false, []],
    [["MN-Lakeville"], false, ["US"]],
    // Says nothing about where.
    [["Multiple Locations"], false, []],
    [["In-Office"], false, []],
  ])("%j (remote=%s) → %j", (locations, remote, expected) => {
    expect(deriveCountries(locations, remote)).toEqual(expected);
  });

  it("reads a location full of spaces quickly", () => {
    const started = performance.now();
    deriveCountries([`Atlanta,${" ".repeat(200_000)}GA`, " ".repeat(200_000)], false);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("lists every code it can give", () => {
    expect(COUNTRY_CODES).toContain("US");
    expect(new Set(COUNTRY_CODES).size).toBe(COUNTRY_CODES.length);
    expect(COUNTRY_CODES.every((code) => /^[A-Z]{2}$/.test(code))).toBe(true);
  });
});
