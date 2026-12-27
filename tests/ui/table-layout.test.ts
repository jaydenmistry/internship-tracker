import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  COLUMN_DEFS,
  compactColumns,
  defaultLayout,
  dragShifts,
  dropIndex,
  gridTemplate,
  layoutCookie,
  MAX_COLUMN_WIDTH,
  moveColumn,
  parseLayout,
  resizeColumn,
  serializeLayout,
  toggleColumn,
  toggleToolbarItem,
  visibleColumns,
  type TableLayout,
} from "@/app/listings/table-layout";

const cookie = (value: unknown) => encodeURIComponent(JSON.stringify(value));

const DEFAULT_LAYOUT = defaultLayout("INTERNSHIP");
const DEFAULT_ORDER = DEFAULT_LAYOUT.order;

describe("parseLayout — the cookie is untrusted", () => {
  it("falls back to the default for nothing, garbage and the wrong shape", () => {
    for (const raw of [undefined, null, "", "%", "not json", cookie([1, 2]), cookie({ o: "rank" }), cookie({ w: { rank: "wide" } })]) {
      expect(parseLayout(raw, "INTERNSHIP")).toEqual(DEFAULT_LAYOUT);
    }
  });

  it("round-trips through serializeLayout, encoded or already decoded", () => {
    let layout: TableLayout = moveColumn(DEFAULT_LAYOUT, "company", 4);
    layout = toggleColumn(layout, "source");
    layout = resizeColumn(layout, "location", 220);
    layout = toggleToolbarItem(layout, "chip-closing");
    const raw = serializeLayout(layout, "INTERNSHIP");
    expect(parseLayout(raw, "INTERNSHIP")).toEqual(layout);
    expect(parseLayout(decodeURIComponent(raw), "INTERNSHIP")).toEqual(layout);
  });

  it("writes nothing for the default layout", () => {
    expect(decodeURIComponent(serializeLayout(DEFAULT_LAYOUT, "INTERNSHIP"))).toBe("{}");
  });

  it("drops unknown and duplicate ids and restores missing columns in their default place", () => {
    const layout = parseLayout(cookie({ o: ["score", "rank", "<script>", "score", "role"], h: ["nope", "age", "age"], t: ["views", "bogus", "f-term"] }), "INTERNSHIP");
    // company follows score, its default predecessor, wherever score now is.
    expect(layout.order).toEqual(["score", "company", "rank", "role", "location", "age", "deadline", "status", "source"]);
    expect(layout.hidden).toEqual(["age"]);
    // "f-term" was a toolbar item once; an old cookie naming it is harmless.
    expect(layout.toolbarHidden).toEqual(["views"]);
  });

  it("never hides the locked role column", () => {
    expect(parseLayout(cookie({ h: ["role", "company"] }), "INTERNSHIP").hidden).toEqual(["company"]);
    expect(toggleColumn(DEFAULT_LAYOUT, "role")).toBe(DEFAULT_LAYOUT);
  });

  it("clamps widths and ignores unknown columns", () => {
    const { widths } = parseLayout(cookie({ w: { location: 5, company: 1e9, ghost: 100 } }), "INTERNSHIP");
    expect(widths).toEqual({ location: 64, company: MAX_COLUMN_WIDTH });
  });
});

describe("the full-time table's own columns", () => {
  it("has pay and experience; the internship table doesn't", () => {
    expect(defaultLayout("FULL_TIME").order).toEqual([
      "rank", "score", "company", "role", "location", "pay", "experience", "age", "deadline", "status", "source",
    ]);
    expect(DEFAULT_LAYOUT.order).not.toContain("pay");
    expect(layoutCookie("FULL_TIME")).not.toBe(layoutCookie("INTERNSHIP"));
  });

  it("starts with deadline and source hidden, and remembers when they're brought back", () => {
    const fresh = parseLayout(undefined, "FULL_TIME");
    expect(visibleColumns(fresh).map((c) => c.id)).not.toContain("deadline");
    expect(decodeURIComponent(serializeLayout(fresh, "FULL_TIME"))).toBe("{}");
    const shown = toggleColumn(toggleColumn(fresh, "deadline"), "source");
    expect(parseLayout(serializeLayout(shown, "FULL_TIME"), "FULL_TIME").hidden).toEqual([]);
  });

  it("ignores columns the other table has", () => {
    const layout = parseLayout(cookie({ o: ["pay", "rank"], h: ["experience"] }), "INTERNSHIP");
    expect(layout.order).not.toContain("pay");
    expect(layout.hidden).toEqual([]);
  });
});

describe("the phone layout", () => {
  it("hides every column but the core ones, new ones included", () => {
    const rule = /\.lt-grid > \[data-col\]:not\(([^)]*)\) \{\s*display: none;/.exec(readFileSync("app/globals.css", "utf8"));
    const kept = [...rule![1].matchAll(/data-col="(\w+)"/g)].map((m) => m[1]);
    expect(kept).toEqual(COLUMN_DEFS.filter((c) => c.core).map((c) => c.id));
  });
});

describe("moveColumn", () => {
  it("moves among the visible columns and keeps hidden ones in place", () => {
    const layout = toggleColumn(DEFAULT_LAYOUT, "location");
    // visible: rank score company role age deadline status source
    const moved = moveColumn(layout, "company", 4); // after age
    expect(visibleColumns(moved).map((c) => c.id)).toEqual(["rank", "score", "role", "age", "company", "deadline", "status", "source"]);
    expect(moved.order.indexOf("location")).toBe(moved.order.indexOf("role") + 1);
  });

  it("moves to either end", () => {
    expect(moveColumn(DEFAULT_LAYOUT, "source", 0).order[0]).toBe("source");
    expect(moveColumn(DEFAULT_LAYOUT, "rank", 99).order.at(-1)).toBe("rank");
    expect(moveColumn(DEFAULT_LAYOUT, "rank", 0)).toBe(DEFAULT_LAYOUT);
  });
});

describe("dragging", () => {
  // Three 100px columns 10px apart, then a 50px one.
  const rects = [
    { left: 0, width: 100 },
    { left: 110, width: 100 },
    { left: 220, width: 100 },
    { left: 330, width: 50 },
  ];

  it("passes a neighbour once its leading edge crosses the neighbour's midpoint", () => {
    expect(dropIndex(rects, 0, 0)).toBe(0);
    expect(dropIndex(rects, 0, 59)).toBe(0);
    expect(dropIndex(rects, 0, 61)).toBe(1);
    expect(dropIndex(rects, 2, -59)).toBe(2);
    expect(dropIndex(rects, 2, -61)).toBe(1);
    expect(dropIndex(rects, 0, 400)).toBe(3);
    expect(dropIndex(rects, 3, -400)).toBe(0);
  });

  it("slides passed columns by exactly where the committed order puts them", () => {
    // Column 0 dragged to index 2: columns 1 and 2 move left by 110, and the
    // dragged one rests where column 2 ended.
    expect(dragShifts(rects, 0, 2, 10)).toEqual([220, -110, -110, 0]);
    // The narrow last column dragged to the front pushes the rest right by 60.
    expect(dragShifts(rects, 3, 0, 10)).toEqual([60, 60, 60, -330]);
    expect(dragShifts(rects, 1, 1, 10)).toEqual([0, 0, 0, 0]);
  });
});

describe("templates", () => {
  it("gives role the leftover space and every other column a fixed width", () => {
    const template = gridTemplate(resizeColumn(DEFAULT_LAYOUT, "company", 240)).split(" ");
    expect(template[2]).toBe("240px");
    expect(template[3]).toMatch(/^minmax\(\d+px,$/);
  });

  it("pins role to a fixed width once it is resized, and fills again on reset", () => {
    const resized = resizeColumn(DEFAULT_LAYOUT, "role", 900);
    expect(gridTemplate(resized).split(" ")[3]).toBe("900px");
    // Its own ceiling, wider than the other columns'.
    expect(resizeColumn(DEFAULT_LAYOUT, "role", 1e6).widths.role).toBe(1600);
    expect(resizeColumn(DEFAULT_LAYOUT, "company", 1e6).widths.company).toBe(MAX_COLUMN_WIDTH);
    // A live drag passes the width without committing it.
    expect(gridTemplate(DEFAULT_LAYOUT, { role: 300 }).split(" ")[3]).toBe("300px");
    expect(gridTemplate(resizeColumn(resized, "role", null)).split(" ")[3]).toMatch(/^minmax\(/);
  });

  it("keeps the phone layout to the core columns, in the user's order", () => {
    const layout = moveColumn(DEFAULT_LAYOUT, "company", 0);
    expect(compactColumns(layout).map((c) => c.id)).toEqual(["company", "rank", "score", "role"]);
    // A hidden core column leaves the phone layout too, or the template
    // would have a track with no cell in it.
    expect(compactColumns(toggleColumn(layout, "score")).map((c) => c.id)).toEqual(["company", "rank", "role"]);
    expect(DEFAULT_ORDER).toHaveLength(9);
  });
});
