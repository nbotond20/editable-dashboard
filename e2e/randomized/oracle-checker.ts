import { solveAction, gridMatchesOracle, type OracleResult } from "./oracle";
import type { GeneratedWidget, Grid, OracleStepResult, PersistedScenario } from "./scenario-generator";

/** Rebuilds widget order/colSpan from a grid. Assumes every visible widget appears in the grid (engine never hides widgets between steps). */
function widgetsFromGrid(grid: Grid, widgets: GeneratedWidget[]): GeneratedWidget[] {
  const byId = new Map(widgets.map(w => [w.id, w]));
  const seen = new Set<string>();
  const ordered: GeneratedWidget[] = [];
  for (let r = 0; r < grid.length; r++) {
    const row = grid[r];
    for (let c = 0; c < row.length; c++) {
      const id = row[c];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const span = row.filter(cell => cell === id).length;
      const base = byId.get(id);
      if (!base) continue;
      ordered.push({ ...base, colSpan: span, order: ordered.length, visible: true });
    }
  }
  for (const w of widgets) {
    if (!seen.has(w.id)) ordered.push({ ...w, order: ordered.length });
  }
  return ordered;
}

function gridsEqual(a: Grid, b: Grid): boolean {
  return JSON.stringify(trim(a)) === JSON.stringify(trim(b));
}

function trim(grid: Grid): Grid {
  const out = [...grid];
  while (out.length > 0 && out[out.length - 1].every(c => c === null)) out.pop();
  return out;
}

function computeDiff(a: Grid, b: Grid): string[] {
  const diffs: string[] = [];
  const rows = Math.max(a.length, b.length);
  for (let r = 0; r < rows; r++) {
    const ra = a[r] ?? [];
    const rb = b[r] ?? [];
    const cols = Math.max(ra.length, rb.length);
    for (let c = 0; c < cols; c++) {
      const va = ra[c] ?? null;
      const vb = rb[c] ?? null;
      if (va !== vb) diffs.push(`row ${r} col ${c}: oracle=${va ?? "null"}, engine=${vb ?? "null"}`);
    }
  }
  return diffs;
}

function classify(
  oracle: OracleResult,
  before: Grid,
  engine: Grid,
): OracleStepResult {
  if (oracle.kind === "deterministic") {
    if (gridMatchesOracle(engine, oracle, before)) {
      return { verdict: "match", reason: "engine matches deterministic oracle" };
    }
    return {
      verdict: "bug",
      reason: "engine differs from deterministic oracle",
      oracleExpected: oracle.expected,
      diff: computeDiff(oracle.expected, engine),
    };
  }
  if (oracle.kind === "noop") {
    if (gridsEqual(engine, before)) {
      return { verdict: "noop-correct", reason: oracle.reason };
    }
    return {
      verdict: "noop-violated",
      reason: `oracle expected noop (${oracle.reason}) but engine modified the grid`,
      oracleExpected: before,
      diff: computeDiff(before, engine),
    };
  }
  return { verdict: "ambiguous", reason: oracle.reason };
}

export function checkScenarioWithOracle(scenario: PersistedScenario): OracleStepResult[] {
  const results: OracleStepResult[] = [];
  let before = scenario.initialGrid;
  let currentWidgets = scenario.widgets;
  for (const step of scenario.steps) {
    const oracle = solveAction(before, step.action, currentWidgets, scenario.maxColumns);
    const engine = step.expected;
    results.push(classify(oracle, before, engine));
    before = engine;
    currentWidgets = widgetsFromGrid(engine, currentWidgets);
  }
  return results;
}
