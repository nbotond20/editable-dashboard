import { getParsedExamples, type ParsedExample } from "./test-parser";
import { checkScenarioWithOracle } from "./oracle-checker";
import { notationToGrid } from "./grid-format";
import type { Grid, PersistedScenario, GeneratedWidget } from "./scenario-generator";

const PER_ACTION_LIMIT = 4;

function padGrid(grid: Grid, maxColumns: number): Grid {
  return grid.map(row => {
    const padded = [...row];
    while (padded.length < maxColumns) padded.push(null);
    return padded;
  });
}

function deriveWidgets(layout: string[]): GeneratedWidget[] {
  const seen = new Map<string, { colSpan: number; order: number }>();
  let order = 0;
  for (const line of layout) {
    const tokens = line.trim().split(/\s+/);
    let i = 0;
    while (i < tokens.length) {
      const t = tokens[i].toLowerCase();
      if (t === "x") { i++; continue; }
      let span = 1;
      while (i + span < tokens.length && tokens[i + span].toLowerCase() === t) span++;
      if (!seen.has(t)) seen.set(t, { colSpan: span, order: order++ });
      i += span;
    }
  }
  return Array.from(seen.entries()).map(([id, { colSpan, order: o }]) => ({
    id, type: "stats", colSpan, order: o, visible: true,
  }));
}

export function buildControlScenarios(): PersistedScenario[] {
  const all = getParsedExamples().filter(ex => !/short dwell/i.test(ex.name));
  const byAction = new Map<string, ParsedExample[]>();
  for (const ex of all) {
    if (!byAction.has(ex.action.do)) byAction.set(ex.action.do, []);
    byAction.get(ex.action.do)!.push(ex);
  }
  const picks: ParsedExample[] = [];
  for (const list of byAction.values()) {
    picks.push(...list.slice(0, PER_ACTION_LIMIT));
  }
  return picks.map((ex, i): PersistedScenario => {
    const widgets = deriveWidgets(ex.layout);
    const initialGrid = notationToGrid(ex.layout, ex.maxColumns);
    return {
      seed: -1 - i,
      name: `control-${ex.group}-${ex.name}`,
      maxColumns: ex.maxColumns,
      layout: ex.layout,
      widgets,
      hash: `control-${i}`,
      steps: [{ action: ex.action as PersistedScenario["steps"][number]["action"], expected: padGrid(ex.expected, ex.maxColumns) }],
      initialGrid,
      widgetHeights: {},
      status: "pass",
      runDate: new Date().toISOString(),
      confidence: null,
      aiReasoning: null,
      suspiciousSteps: [],
      invariantResult: null,
      invariantErrors: [],
      humanFeedback: null,
    };
  });
}

export interface ControlResult {
  total: number;
  oraclePassed: number;
  oracleFailed: { name: string; reason: string }[];
}

export function runOracleControl(): ControlResult {
  const scenarios = buildControlScenarios();
  const failed: ControlResult["oracleFailed"] = [];
  let passed = 0;
  for (const s of scenarios) {
    const results = checkScenarioWithOracle(s);
    const ok = results.every(r => r.verdict === "match" || r.verdict === "noop-correct" || r.verdict === "ambiguous");
    if (ok) passed++;
    else {
      const bad = results.find(r => r.verdict === "bug" || r.verdict === "noop-violated");
      failed.push({ name: s.name, reason: bad?.reason ?? "unknown" });
    }
  }
  return { total: scenarios.length, oraclePassed: passed, oracleFailed: failed };
}
