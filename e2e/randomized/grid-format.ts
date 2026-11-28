import type { Grid } from "./scenario-generator";

export function gridToNotation(grid: Grid): string[] {
  return grid.map(row =>
    row.map(c => (c === null ? "x" : c.toUpperCase())).join(" "),
  );
}

export function notationToGrid(notation: string[], maxColumns: number): Grid {
  return notation.map(line => {
    const tokens = line.trim().split(/\s+/);
    const row: (string | null)[] = tokens.map(t => (t === "x" ? null : t.toLowerCase()));
    while (row.length < maxColumns) row.push(null);
    return row;
  });
}
