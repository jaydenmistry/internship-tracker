import { describe, expect, it } from "vitest";
import { isNewGradTitle, isSoftwareTitle } from "@/lib/ingestion/new-grad";
import { trackOf } from "@/lib/tracks";

// Titles from the watched boards, December 2026.
describe("isNewGradTitle", () => {
  it.each([
    "Software Engineer, New Grad",
    "Software Engineer (Entry Level)",
    "New Graduate Engineer, Software Security - '26/'27 (Starlink)",
    "2027 Early Career Flight Software Engineer",
    "Backend Software Engineer - University Graduate 2027",
    "Campus Full Time 2027 - Software Developer",
    "Software Engineer Grad 2027",
    "Graduate Software Engineer (DV Commodities)",
    "Associate Software Engineer - 2027 Start Dates",
    "Junior Software Engineer",
    "Software Engineer I, Backend",
    "Engineer I, Software - Autonomy Capabilities",
    // The end of the title settles it.
    "Engineer II, Software - Autonomy Capabilities - New Grad - 6131",
    // Level I is one of the choices.
    "AI Engineer I/II/III",
    // "V&V" is verification and validation, not level five.
    "Junior Software Engineer, V&V",
    "Junior Software Developer 3 Month Contract",
    // A job title, not a rank.
    "Member of Technical Staff, New Grad",
    "Data Engineer NCG",
  ])("keeps %s", (title) => expect(isNewGradTitle(title)).toBe(true));

  it.each([
    // Nothing says it's for someone starting out.
    "Software Engineer",
    "Software Engineer, Sentry Software (Manufacturing)",
    "Senior Software Engineer",
    "Principal Software Engineer I",
    "Software Engineer II",
    "Actuarial Software Engineer II - Associate",
    "Associate/VP, Back-End Software Engineer",
    // Other trades.
    "Entry-Level Civil Engineer",
    "Electrical Engineer I - New Grad (BOS)",
    "RF Integration Systems Engineer, Early Career",
    "2027 New Grad Product Manager",
    "Technical Recruiter - New Grad",
    "Associate Product Developer - Indoor Heated",
    "Data Privacy and AI Associate",
    // Doctorates, MBAs and internships.
    "AI Researcher - New Grad (PhD)",
    "Strategist, Agent Development (MBA Grad 2027)",
    "Software Engineer Intern",
  ])("leaves out %s", (title) => expect(isNewGradTitle(title)).toBe(false));
});

describe("isSoftwareTitle", () => {
  it.each([
    ["Avionics Software Engineer", true],
    ["Avionics Engineer", false],
    ["Embedded Software Engineer", true],
    ["Data Scientist", true],
    ["Server Repair Technician", false],
    ["Associate Product Manager - AI", false],
  ])("%s → %s", (title, software) => expect(isSoftwareTitle(title)).toBe(software));
});

describe("trackOf", () => {
  it.each([
    ["Software Engineer Intern", "FULL_TIME", "INTERNSHIP"],
    ["Software Engineer, New Grad", "INTERNSHIP", "FULL_TIME"],
    ["Software Engineer New Grad Intern - Full-Time", "FULL_TIME", "INTERNSHIP"],
    // Says neither: the list it came from decides.
    ["Software Engineer", "FULL_TIME", "FULL_TIME"],
    ["Software Engineer", "INTERNSHIP", "INTERNSHIP"],
    ["Software Engineer, Internal Tools", "FULL_TIME", "FULL_TIME"],
  ] as const)("%s from a list of %s → %s", (title, from, track) => expect(trackOf(title, from)).toBe(track));
});
