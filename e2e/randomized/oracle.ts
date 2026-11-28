import type { GeneratedWidget, Grid, ScenarioAction } from "./scenario-generator";

/**
 * Symbolic oracle for drag operations. Returns a deterministic expected grid
 * for cases where the rules in `rules.md` unambiguously dictate one outcome,
 * `noop` for documented no-op cases, or `ambiguous` when the result depends
 * on engine heuristics that the oracle cannot replicate.
 */
export type OracleResult =
  | { kind: "deterministic"; expected: Grid }
  | { kind: "ambiguous"; reason: string }
  | { kind: "noop"; reason: string };

interface PackWidget {
  id: string;
  colSpan: number;
}

function rowBinPack(order: PackWidget[], maxColumns: number): Grid {
  if (order.length === 0) return [];
  const nextRowForCol = new Array(maxColumns).fill(0);
  const placements: { id: string; col: number; row: number; span: number }[] = [];
  for (const w of order) {
    const span = Math.max(1, Math.min(w.colSpan, maxColumns));
    let bestCol = 0;
    let bestRow = Infinity;
    for (let c = 0; c <= maxColumns - span; c++) {
      let r = 0;
      for (let cc = c; cc < c + span; cc++) r = Math.max(r, nextRowForCol[cc]);
      if (r < bestRow) {
        bestRow = r;
        bestCol = c;
      }
    }
    placements.push({ id: w.id, col: bestCol, row: bestRow, span });
    for (let cc = bestCol; cc < bestCol + span; cc++) nextRowForCol[cc] = bestRow + 1;
  }
  const maxRow = Math.max(...placements.map(p => p.row));
  const grid: Grid = [];
  for (let r = 0; r <= maxRow; r++) grid.push(new Array(maxColumns).fill(null));
  for (const p of placements) {
    for (let c = p.col; c < p.col + p.span; c++) grid[p.row][c] = p.id;
  }
  return grid;
}

function findWidgetRow(grid: Grid, id: string): number {
  for (let r = 0; r < grid.length; r++) {
    if (grid[r].includes(id)) return r;
  }
  return -1;
}

function findWidgetCol(grid: Grid, id: string): number {
  for (let r = 0; r < grid.length; r++) {
    const c = grid[r].indexOf(id);
    if (c !== -1) return c;
  }
  return -1;
}

function gridsEqual(a: Grid, b: Grid): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function trimEmptyTrailingRows(grid: Grid): Grid {
  const out = [...grid];
  while (out.length > 0 && out[out.length - 1].every(c => c === null)) out.pop();
  return out;
}

function widgetsByOrder(widgets: GeneratedWidget[]): GeneratedWidget[] {
  return [...widgets].filter(w => w.visible).sort((a, b) => a.order - b.order);
}

function bingPackFromCurrent(
  widgets: GeneratedWidget[],
  spanOverrides: Record<string, number>,
  maxColumns: number,
): Grid {
  const ordered = widgetsByOrder(widgets);
  const pack: PackWidget[] = ordered.map(w => ({
    id: w.id,
    colSpan: spanOverrides[w.id] ?? w.colSpan,
  }));
  return rowBinPack(pack, maxColumns);
}

function reorderToBefore(
  widgets: GeneratedWidget[],
  movedId: string,
  beforeId: string,
): GeneratedWidget[] {
  const sorted = widgetsByOrder(widgets);
  const moved = sorted.find(w => w.id === movedId);
  if (!moved) return widgets;
  const without = sorted.filter(w => w.id !== movedId);
  const idx = without.findIndex(w => w.id === beforeId);
  if (idx < 0) return widgets;
  without.splice(idx, 0, moved);
  return without.map((w, i) => ({ ...w, order: i }));
}

function reorderToAfter(
  widgets: GeneratedWidget[],
  movedId: string,
  afterId: string,
): GeneratedWidget[] {
  const sorted = widgetsByOrder(widgets);
  const moved = sorted.find(w => w.id === movedId);
  if (!moved) return widgets;
  const without = sorted.filter(w => w.id !== movedId);
  const idx = without.findIndex(w => w.id === afterId);
  if (idx < 0) return widgets;
  without.splice(idx + 1, 0, moved);
  return without.map((w, i) => ({ ...w, order: i }));
}

function withSpan(widgets: GeneratedWidget[], id: string, colSpan: number): GeneratedWidget[] {
  return widgets.map(w => (w.id === id ? { ...w, colSpan } : w));
}

function swapOrders(
  widgets: GeneratedWidget[],
  aId: string,
  bId: string,
): GeneratedWidget[] {
  const a = widgets.find(w => w.id === aId);
  const b = widgets.find(w => w.id === bId);
  if (!a || !b) return widgets;
  return widgets.map(w => {
    if (w.id === aId) return { ...w, order: b.order };
    if (w.id === bId) return { ...w, order: a.order };
    return w;
  });
}

function solveSwap(
  before: Grid,
  action: Extract<ScenarioAction, { do: "swap" }>,
  widgets: GeneratedWidget[],
  maxColumns: number,
): OracleResult {
  if (action.source === action.target) {
    return { kind: "noop", reason: "swap source === target" };
  }
  const src = widgets.find(w => w.id === action.source);
  const tgt = widgets.find(w => w.id === action.target);
  if (!src || !tgt) {
    return { kind: "ambiguous", reason: "swap involves unknown widget" };
  }
  const newWidgets = swapOrders(widgets, action.source, action.target);
  const grid = bingPackFromCurrent(newWidgets, {}, maxColumns);
  return { kind: "deterministic", expected: trimEmptyTrailingRows(grid) };
}

function solveAutoResize(
  before: Grid,
  action: Extract<ScenarioAction, { do: "autoResize" }>,
  widgets: GeneratedWidget[],
  maxColumns: number,
): OracleResult {
  const src = widgets.find(w => w.id === action.source);
  const tgt = widgets.find(w => w.id === action.target);
  if (!src || !tgt) return { kind: "ambiguous", reason: "autoResize involves unknown widget" };
  if (src.id === tgt.id) return { kind: "noop", reason: "autoResize source === target" };

  let srcSpan = src.colSpan;
  let tgtSpan = tgt.colSpan;
  if (srcSpan + tgtSpan > maxColumns) {
    const total = srcSpan + tgtSpan;
    const scale = maxColumns / total;
    const newSrcExact = srcSpan * scale;
    const newTgtExact = tgtSpan * scale;
    const newSrc = Math.max(1, Math.round(newSrcExact));
    const newTgt = Math.max(1, maxColumns - newSrc);
    const altSrc = Math.max(1, maxColumns - Math.max(1, Math.round(newTgtExact)));
    const altTgt = Math.max(1, maxColumns - altSrc);
    const newSrcExactFrac = newSrcExact - Math.floor(newSrcExact);
    if (Math.abs(newSrcExactFrac - 0.5) < 1e-9 || newSrc !== altSrc || newTgt !== altTgt) {
      return {
        kind: "ambiguous",
        reason: `autoResize shrink tie: source ${srcSpan} + target ${tgtSpan} > maxColumns ${maxColumns}`,
      };
    }
    srcSpan = newSrc;
    tgtSpan = newTgt;
  }

  let next = withSpan(widgets, src.id, srcSpan);
  next = withSpan(next, tgt.id, tgtSpan);
  next = action.side === "left"
    ? reorderToBefore(next, src.id, tgt.id)
    : reorderToAfter(next, src.id, tgt.id);
  const grid = bingPackFromCurrent(next, {}, maxColumns);
  return { kind: "deterministic", expected: trimEmptyTrailingRows(grid) };
}

function solveDragToColumn(
  before: Grid,
  action: Extract<ScenarioAction, { do: "dragToColumn" }>,
  widgets: GeneratedWidget[],
  maxColumns: number,
): OracleResult {
  const src = widgets.find(w => w.id === action.source);
  if (!src) return { kind: "ambiguous", reason: "dragToColumn unknown source" };
  if (src.colSpan + action.col > maxColumns) {
    return { kind: "noop", reason: `dragToColumn would overflow: col ${action.col} + span ${src.colSpan} > ${maxColumns}` };
  }
  if (findWidgetCol(before, src.id) === action.col) {
    return { kind: "noop", reason: "dragToColumn: source already at requested column" };
  }
  const sourceRow = findWidgetRow(before, src.id);
  if (sourceRow < 0) return { kind: "ambiguous", reason: "dragToColumn: source not found" };

  const otherIdsInRow = Array.from(new Set(
    before[sourceRow].filter((c): c is string => c !== null && c !== src.id),
  ));

  if (otherIdsInRow.length === 0) {
    const newRow: (string | null)[] = new Array(maxColumns).fill(null);
    for (let c = action.col; c < action.col + src.colSpan; c++) newRow[c] = src.id;
    const grid = before.map((r, i) => (i === sourceRow ? newRow : [...r]));
    return { kind: "deterministic", expected: trimEmptyTrailingRows(grid) };
  }

  return { kind: "ambiguous", reason: "dragToColumn: column-pin layout with neighbors is engine-specific" };
}

function solveDragToColumnAt(
  before: Grid,
  action: Extract<ScenarioAction, { do: "dragToColumnAt" }>,
  widgets: GeneratedWidget[],
  maxColumns: number,
): OracleResult {
  const src = widgets.find(w => w.id === action.source);
  const ref = widgets.find(w => w.id === action.ref);
  if (!src || !ref) return { kind: "ambiguous", reason: "dragToColumnAt unknown widget" };
  if (src.id === ref.id) return { kind: "noop", reason: "dragToColumnAt: ref is source" };
  if (src.colSpan + action.col > maxColumns) {
    return { kind: "noop", reason: `dragToColumnAt would overflow: col ${action.col} + span ${src.colSpan} > ${maxColumns}` };
  }
  const refRow = findWidgetRow(before, ref.id);
  if (refRow < 0) return { kind: "ambiguous", reason: "dragToColumnAt: ref not found in grid" };
  const sourceRow = findWidgetRow(before, src.id);
  const sourceCol = findWidgetCol(before, src.id);
  if (sourceRow === refRow && sourceCol === action.col) {
    return { kind: "noop", reason: "dragToColumnAt: source already at requested column in ref's row" };
  }
  return { kind: "ambiguous", reason: "dragToColumnAt: cross-row layout is engine-specific" };
}

function solveDragToEmpty(
  before: Grid,
  action: Extract<ScenarioAction, { do: "dragToEmpty" }>,
  widgets: GeneratedWidget[],
  maxColumns: number,
): OracleResult {
  const src = widgets.find(w => w.id === action.source);
  if (!src) return { kind: "ambiguous", reason: "dragToEmpty unknown source" };
  const sourceRow = findWidgetRow(before, src.id);
  if (sourceRow < 0) return { kind: "ambiguous", reason: "dragToEmpty: source not found" };
  const row = before[sourceRow];
  const sourceCols: number[] = [];
  for (let c = 0; c < row.length; c++) if (row[c] === src.id) sourceCols.push(c);
  if (sourceCols.length === 0) return { kind: "ambiguous", reason: "dragToEmpty: source has no cells" };
  const minCol = sourceCols[0];
  const maxCol = sourceCols[sourceCols.length - 1];

  if (action.direction === "right") {
    if (maxCol === maxColumns - 1) return { kind: "noop", reason: "dragToEmpty right: source touches right wall" };
    let emptyTo = maxCol;
    for (let c = maxCol + 1; c < maxColumns; c++) {
      if (row[c] === null) emptyTo = c;
      else break;
    }
    if (emptyTo === maxCol) return { kind: "noop", reason: "dragToEmpty right: no adjacent empty cell" };
    const newCol = emptyTo - src.colSpan + 1;
    const newRow = [...row];
    for (const c of sourceCols) newRow[c] = null;
    for (let c = newCol; c < newCol + src.colSpan; c++) newRow[c] = src.id;
    const newGrid = before.map((r, i) => (i === sourceRow ? newRow : [...r]));
    return { kind: "deterministic", expected: trimEmptyTrailingRows(newGrid) };
  } else {
    if (minCol === 0) return { kind: "noop", reason: "dragToEmpty left: source touches left wall" };
    let emptyFrom = minCol;
    for (let c = minCol - 1; c >= 0; c--) {
      if (row[c] === null) emptyFrom = c;
      else break;
    }
    if (emptyFrom === minCol) return { kind: "noop", reason: "dragToEmpty left: no adjacent empty cell" };
    const newCol = emptyFrom;
    const newRow = [...row];
    for (const c of sourceCols) newRow[c] = null;
    for (let c = newCol; c < newCol + src.colSpan; c++) newRow[c] = src.id;
    const newGrid = before.map((r, i) => (i === sourceRow ? newRow : [...r]));
    return { kind: "deterministic", expected: trimEmptyTrailingRows(newGrid) };
  }
}

function solveDragToEmptyCell(
  before: Grid,
  action: Extract<ScenarioAction, { do: "dragToEmptyCell" }>,
  widgets: GeneratedWidget[],
  maxColumns: number,
): OracleResult {
  const src = widgets.find(w => w.id === action.source);
  if (!src) return { kind: "ambiguous", reason: "dragToEmptyCell unknown source" };
  if (src.colSpan + action.col > maxColumns) {
    return {
      kind: "noop",
      reason: `dragToEmptyCell would overflow: col ${action.col} + span ${src.colSpan} > ${maxColumns}`,
    };
  }
  const sourceRow = findWidgetRow(before, src.id);
  if (sourceRow < 0) return { kind: "ambiguous", reason: "dragToEmptyCell: source not found" };
  if (sourceRow !== before.length - 1) {
    return { kind: "ambiguous", reason: "dragToEmptyCell: source not in last row, repack is engine-specific" };
  }

  const newGrid: Grid = before.map((row, i) => {
    if (i !== sourceRow) return [...row];
    return row.map(c => (c === src.id ? null : c));
  });

  const compacted: Grid = [];
  for (const row of newGrid) {
    if (row.some(c => c !== null)) compacted.push(row);
  }

  const newRow: (string | null)[] = new Array(maxColumns).fill(null);
  for (let c = action.col; c < action.col + src.colSpan; c++) newRow[c] = src.id;
  compacted.push(newRow);

  return { kind: "deterministic", expected: compacted };
}

export function solveAction(
  before: Grid,
  action: ScenarioAction,
  widgets: GeneratedWidget[],
  maxColumns: number,
): OracleResult {
  switch (action.do) {
    case "swap":
      return solveSwap(before, action, widgets, maxColumns);
    case "autoResize":
      return solveAutoResize(before, action, widgets, maxColumns);
    case "dragToColumn":
      return solveDragToColumn(before, action, widgets, maxColumns);
    case "dragToColumnAt":
      return solveDragToColumnAt(before, action, widgets, maxColumns);
    case "dragToEmpty":
      return solveDragToEmpty(before, action, widgets, maxColumns);
    case "dragToEmptyCell":
      return solveDragToEmptyCell(before, action, widgets, maxColumns);
  }
}

export function gridMatchesOracle(engineGrid: Grid, oracle: OracleResult, before: Grid): boolean {
  if (oracle.kind === "deterministic") {
    return gridsEqual(trimEmptyTrailingRows(engineGrid), trimEmptyTrailingRows(oracle.expected));
  }
  if (oracle.kind === "noop") {
    return gridsEqual(trimEmptyTrailingRows(engineGrid), trimEmptyTrailingRows(before));
  }
  return false;
}
