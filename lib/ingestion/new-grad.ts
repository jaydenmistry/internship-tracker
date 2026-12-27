/**
 * Which postings belong in the full-time search, by title. Pure.
 *
 * Boards list thousands of plain "Software Engineer" roles, nearly all for
 * experienced people, so from a board a role counts only when its title says it
 * is for someone starting out. A curated new-grad list has done that part
 * already; from one of those, only the kind of work is checked.
 */
import { INTERN_RE, NEW_GRAD_RE } from "@/lib/tracks";
import { isForAnotherTerm } from "./terms";

/** The work: software and what is close to it. */
const SOFTWARE_RE =
  /\b(?:software|developer|swe|sde|sdet|programm(?:er|ing)|data|machine\s+learning|deep\s+learning|ml|ai|cyber\w*|security|infrastructure|platform|back[-\s]?end|front[-\s]?end|full[-\s]?stack|mobile|ios|android|cloud|devops|sre|reliability|quant(?:itative)?|computer|robotics|autonomy|algorithms?|firmware|embedded|systems?|forward\s+deployed|applications?\s+engineer|product\s+engineer|research\s+(?:engineer|scientist)|technical\s+staff)\b/i;

/** Engineering that isn't, whatever else its title says ("RF Systems Engineer")… */
const OTHER_ENGINEERING_RE =
  /\b(?:mechanical|electrical|civil|construction|chemical|structural|geotechnical|environmental|nuclear|industrial|manufacturing|materials?|propulsion|avionics|aerospace|aerodynamics?|spacecraft|vehicle|thermal|fluids?|optical|photonics?|rf|radar|antenna|analog|asic|fpga|silicon|soc|pcb|vlsi|harness|power\s+(?:electronics|systems?)|battery|hvac|process|packaging|supply\s+chain|clinical|validation|technician|technologist)\b/i;

/** …unless it says it's software after all ("Avionics Software Engineer"). */
const SURELY_SOFTWARE_RE =
  /\b(?:software|(?<!(?:product|business|content|course|curriculum)\s)developer|swe|sde|sdet|programmer|firmware|full[-\s]?stack|back[-\s]?end|devops)\b/i;
/** Jobs around software rather than in it. */
const NOT_BUILDING_RE =
  /\b(?:(?:product|program|project|account)\s+manager|(?:product|business|content|course|curriculum)\s+developer|recruiter|recruiting|sales|marketing|designer|artist)\b/i;

/** The job is building things: keeps "Data Privacy Associate" and "Strategy Associate, AI" out. */
const BUILDER_RE = /\b(?:engineer(?:ing|s)?|developer|programmer|scientist|researcher|swe|sde|sdet|sre|quant)\b/i;

/** Ways of saying "just out of school" that are only clear on a list of full-time jobs. */
const GRADUATE_RE = /\bgrad(?:uate)?s?\b|\bcampus\s+full[-\s]?time\b/i;
const JUNIOR_RE = /\bjunior\b|\bjr\b|\bassociate\b/i;
/** "Software Engineer I", "Engineer 1, Software"; not the "I" of "I/II" on its own. */
const LEVEL_ONE_RE = /\b(?:engineer|developer|programmer|scientist|swe|sde|sre)\s*,?\s*(?:level\s*)?(?:i|1)\b/i;

/** Above entry level. "Member of Technical Staff" is a job title, not a rank. */
const SENIOR_RE =
  /\b(?:senior|sr|(?<!technical\s)staff(?!\s+(?:i|1)\b)|lead|principal|manager|director|head|vp|vice\s+president|distinguished|fellow)\b/i;
/** Level II and up, when level I isn't offered too ("Engineer I/II"). */
const LEVEL_TWO_UP_RE =
  /\b(?:engineer|developer|programmer|scientist|swe|sde|sre)\s*,?\s*(?:level\s*)?(?:ii|iii|iv|v|[2-9])\b(?!\s*(?:&|-?\s*(?:month|year|week)))/i;
const DOCTORAL_RE = /\bph\.?\s?d\b|\bpost-?doc|\bdoctora/i;
const MBA_RE = /\bmba\b/i;

/** Software work, or close to it: what the full-time search is for. */
export function isSoftwareTitle(title: string): boolean {
  if (NOT_BUILDING_RE.test(title)) return false;
  if (SURELY_SOFTWARE_RE.test(title)) return true;
  return SOFTWARE_RE.test(title) && !OTHER_ENGINEERING_RE.test(title);
}

/** New-grad lists carry the odd internship, some for a term that isn't followed. */
export function isInternshipForAnotherTerm(title: string): boolean {
  return INTERN_RE.test(title) && isForAnotherTerm(title);
}

/** From a company's own board: a software role whose title says it's for people starting out. */
export function isNewGradTitle(title: string): boolean {
  if (INTERN_RE.test(title) || DOCTORAL_RE.test(title) || MBA_RE.test(title)) return false;
  if (!isSoftwareTitle(title)) return false;
  // "Engineer II - New Grad" means what it says at the end.
  if (NEW_GRAD_RE.test(title)) return true;
  if (SENIOR_RE.test(title) || LEVEL_TWO_UP_RE.test(title) || !BUILDER_RE.test(title)) return false;
  return GRADUATE_RE.test(title) || JUNIOR_RE.test(title) || LEVEL_ONE_RE.test(title);
}
