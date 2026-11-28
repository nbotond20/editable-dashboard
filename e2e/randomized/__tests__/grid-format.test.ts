import { describe, it, expect } from "vitest";
import { gridToNotation, notationToGrid } from "../grid-format";

describe("gridToNotation", () => {
  it("converts simple single-row grid", () => {
    expect(gridToNotation([["a", "b"]])).toEqual(["A B"]);
  });

  it("uppercases widget IDs and uses 'x' for null", () => {
    expect(gridToNotation([["a", null, "b"]])).toEqual(["A x B"]);
  });

  it("handles multi-cell widgets by repeating the letter", () => {
    expect(gridToNotation([["a", "a", "b"]])).toEqual(["A A B"]);
  });

  it("handles multi-row grids", () => {
    expect(gridToNotation([["a", "b"], ["c", "d"]])).toEqual(["A B", "C D"]);
  });

  it("empty grid → empty array", () => {
    expect(gridToNotation([])).toEqual([]);
  });
});

describe("notationToGrid", () => {
  it("parses simple notation", () => {
    expect(notationToGrid(["A B"], 2)).toEqual([["a", "b"]]);
  });

  it("parses 'x' as null", () => {
    expect(notationToGrid(["A x B"], 3)).toEqual([["a", null, "b"]]);
  });

  it("parses multi-cell widgets", () => {
    expect(notationToGrid(["A A B"], 3)).toEqual([["a", "a", "b"]]);
  });

  it("pads short rows to maxColumns with null", () => {
    expect(notationToGrid(["A"], 3)).toEqual([["a", null, null]]);
  });
});

describe("round-trip", () => {
  it("gridToNotation ∘ notationToGrid is identity for representable grids", () => {
    const grids = [
      [["a", "b"]],
      [["a", null, "b"]],
      [["a", "a", "b"], ["c", null, null]],
    ];
    for (const g of grids) {
      const maxCols = Math.max(...g.map(r => r.length));
      expect(notationToGrid(gridToNotation(g), maxCols)).toEqual(g);
    }
  });
});
