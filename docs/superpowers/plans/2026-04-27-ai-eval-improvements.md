# AI Evaluation Improvements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Commits:** User prefers committing manually. Commit steps in this plan are guidance — feel free to defer or batch.

**Goal:** Replace noisy single-LLM eval pipeline with a three-pass system (invariants → symbolic oracle → property-check LLM) that returns a deterministic verdict for ~70% of scenarios, slashing false-flag rate.

**Architecture:** Insert deterministic Oracle pass between existing invariant + LLM passes. Wire the already-written `oracle.ts` symbolic solver into the eval flow. Restructure remaining LLM calls into two-stage triage + property-check format. Unify grid format across prompts. Add control-test calibration.

**Tech Stack:** TypeScript, Vitest (unit tests), Node fs, existing `@google/generative-ai` SDK, optional `@anthropic-ai/sdk` for stronger residual model.

**Spec:** `docs/superpowers/specs/2026-04-27-ai-eval-improvements-design.md`

---

# Phase 1 — Oracle pass + format unification

Highest-leverage. Stops ~70% of scenarios from ever touching the LLM, eliminating most current false flags.

## Task 1: Extend `PersistedScenario` types for oracle + triage

**Files:**
- Modify: `e2e/randomized/scenario-generator.ts`

- [ ] **Step 1: Add new types and fields**

In `scenario-generator.ts`, after the `HumanFeedback` interface (around line 64), add:

```typescript
export type OracleVerdict =
  | "match"            // oracle deterministic, engine matches
  | "bug"              // oracle deterministic, engine differs
  | "noop-correct"     // oracle says noop, engine unchanged
  | "noop-violated"    // oracle says noop, engine changed
  | "ambiguous";       // oracle cannot decide — LLM needed

export interface OracleStepResult {
  verdict: OracleVerdict;
  reason: string;
  oracleExpected?: Grid;
  diff?: string[];
}

export interface LlmTriageResult {
  answer: "yes" | "no" | "unsure";
  rule: string | null;
  rationale: string;
}
```

In the `PersistedScenario` interface (around line 70), add these fields after `perStep?`:

```typescript
  oracleResult?: OracleStepResult[];
  llmTriage?: (LlmTriageResult | null)[];
```

- [ ] **Step 2: Initialize new fields in `saveRecordedScenario`**

In `saveRecordedScenario` (around line 262), in the returned object after `humanFeedback: null,` add:

```typescript
    oracleResult: undefined,
    llmTriage: undefined,
```

- [ ] **Step 3: Verify TypeScript**

Run: `npm run typecheck:lib`
Expected: No new errors. (The library build excludes e2e — but the file should still compile via `tsc --noEmit` in the e2e tsconfig if there is one. If there is no e2e tsc, run `npx tsc --noEmit -p e2e` if that config exists; otherwise `npx tsc --noEmit e2e/randomized/scenario-generator.ts` from repo root.)

- [ ] **Step 4: (Optional) Commit**

```bash
git add e2e/randomized/scenario-generator.ts
git commit -m "feat(eval): add oracle and triage result types to PersistedScenario"
```

---

## Task 2: Write tests for `oracle-checker`

**Files:**
- Create: `e2e/randomized/__tests__/oracle-checker.test.ts`

- [ ] **Step 1: Write failing tests**

Create `e2e/randomized/__tests__/oracle-checker.test.ts`:

```typescript
import { describe, it, expect } from "vitest";
import { checkScenarioWithOracle } from "../oracle-checker";
import type { PersistedScenario } from "../scenario-generator";

function makeScenario(overrides: Partial<PersistedScenario>): PersistedScenario {
  return {
    seed: 1,
    name: "test",
    maxColumns: 2,
    layout: ["A B"],
    widgets: [
      { id: "a", type: "stats", colSpan: 1, order: 0, visible: true },
      { id: "b", type: "chart", colSpan: 1, order: 1, visible: true },
    ],
    hash: "h",
    initialGrid: [["a", "b"]],
    widgetHeights: {},
    status: "unverified",
    runDate: "",
    confidence: null,
    aiReasoning: null,
    suspiciousSteps: [],
    invariantResult: null,
    invariantErrors: [],
    humanFeedback: null,
    steps: [],
    ...overrides,
  };
}

describe("checkScenarioWithOracle", () => {
  it("returns 'match' when oracle deterministic and engine matches", () => {
    const s = makeScenario({
      steps: [{
        action: { do: "swap", source: "a", target: "b" },
        expected: [["b", "a"]],
      }],
    });
    const result = checkScenarioWithOracle(s);
    expect(result[0].verdict).toBe("match");
  });

  it("returns 'bug' when oracle deterministic and engine differs", () => {
    const s = makeScenario({
      steps: [{
        action: { do: "swap", source: "a", target: "b" },
        expected: [["a", "b"]],
      }],
    });
    const result = checkScenarioWithOracle(s);
    expect(result[0].verdict).toBe("bug");
    expect(result[0].diff && result[0].diff.length).toBeGreaterThan(0);
  });

  it("returns 'noop-correct' when action is noop and engine unchanged", () => {
    const s = makeScenario({
      steps: [{
        action: { do: "swap", source: "a", target: "a" },
        expected: [["a", "b"]],
      }],
    });
    const result = checkScenarioWithOracle(s);
    expect(result[0].verdict).toBe("noop-correct");
  });

  it("returns 'noop-violated' when action is noop but engine changed", () => {
    const s = makeScenario({
      steps: [{
        action: { do: "swap", source: "a", target: "a" },
        expected: [["b", "a"]],
      }],
    });
    const result = checkScenarioWithOracle(s);
    expect(result[0].verdict).toBe("noop-violated");
  });

  it("returns 'ambiguous' when oracle cannot decide", () => {
    const s = makeScenario({
      maxColumns: 3,
      layout: ["A B C"],
      widgets: [
        { id: "a", type: "stats", colSpan: 1, order: 0, visible: true },
        { id: "b", type: "chart", colSpan: 1, order: 1, visible: true },
        { id: "c", type: "notes", colSpan: 1, order: 2, visible: true },
      ],
      initialGrid: [["a", "b", "c"]],
      steps: [{
        action: { do: "dragToColumn", source: "b", col: 2 },
        expected: [["a", "c", "b"]],
      }],
    });
    const result = checkScenarioWithOracle(s);
    expect(result[0].verdict).toBe("ambiguous");
  });

  it("threads grids step-by-step (uses prior step result as next 'before')", () => {
    const s = makeScenario({
      steps: [
        {
          action: { do: "swap", source: "a", target: "b" },
          expected: [["b", "a"]],
        },
        {
          action: { do: "swap", source: "b", target: "a" },
          expected: [["a", "b"]],
        },
      ],
    });
    const result = checkScenarioWithOracle(s);
    expect(result).toHaveLength(2);
    expect(result[0].verdict).toBe("match");
    expect(result[1].verdict).toBe("match");
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run e2e/randomized/__tests__/oracle-checker.test.ts`
Expected: FAIL — module `../oracle-checker` does not exist.

---

## Task 3: Implement `oracle-checker.ts`

**Files:**
- Create: `e2e/randomized/oracle-checker.ts`

- [ ] **Step 1: Write the module**

Create `e2e/randomized/oracle-checker.ts`:

```typescript
import { solveAction, gridMatchesOracle, type OracleResult } from "./oracle";
import type { Grid, OracleStepResult, PersistedScenario } from "./scenario-generator";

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
  for (const step of scenario.steps) {
    const oracle = solveAction(before, step.action, scenario.widgets, scenario.maxColumns);
    const engine = step.expected;
    results.push(classify(oracle, before, engine));
    before = engine;
  }
  return results;
}
```

- [ ] **Step 2: Run tests to verify they pass**

Run: `npx vitest run e2e/randomized/__tests__/oracle-checker.test.ts`
Expected: PASS — all 6 tests green.

- [ ] **Step 3: (Optional) Commit**

```bash
git add e2e/randomized/oracle-checker.ts e2e/randomized/__tests__/oracle-checker.test.ts
git commit -m "feat(eval): add oracle-checker for deterministic step verdicts"
```

---

## Task 4: Wire oracle pass into `llm-evaluator.ts`

**Files:**
- Modify: `e2e/randomized/llm-evaluator.ts`

- [ ] **Step 1: Import oracle-checker**

At the top of `llm-evaluator.ts`, add:

```typescript
import { checkScenarioWithOracle } from "./oracle-checker";
import type { OracleStepResult } from "./scenario-generator";
```

- [ ] **Step 2: Insert oracle pass and short-circuit logic**

Replace the body of `evaluateScenarios` from the line `let invariantFailed = 0;` through the end of the Pass 1 loop (currently around lines 69–89) with:

```typescript
  let invariantFailed = 0;
  let oracleDecided = 0;
  let llmEvaluated = 0;
  const llmCandidates: PersistedScenario[] = [];

  console.log(`Pass 1: Checking invariants for ${toEvaluate.length} scenarios...`);
  for (const scenario of toEvaluate) {
    const result = checkInvariants(scenario);
    scenario.invariantResult = result.result;
    scenario.invariantErrors = result.errors;
    if (result.result === "fail") {
      scenario.confidence = 0;
      scenario.aiReasoning = `Invariant check failed: ${result.errors.join("; ")}`;
      scenario.suspiciousSteps = [];
      invariantFailed++;
      writeEvalTmp(scenario);
      continue;
    }

    const oracleResults = checkScenarioWithOracle(scenario);
    scenario.oracleResult = oracleResults;

    const decided = decideFromOracle(oracleResults);
    if (decided) {
      scenario.confidence = decided.confidence;
      scenario.aiReasoning = decided.reasoning;
      scenario.suspiciousSteps = decided.suspiciousSteps;
      oracleDecided++;
      writeEvalTmp(scenario);
    } else {
      llmCandidates.push(scenario);
    }
  }
  console.log(
    `  ${invariantFailed} failed invariants, ${oracleDecided} decided by oracle, ${llmCandidates.length} passed to LLM.`,
  );
```

- [ ] **Step 3: Add `decideFromOracle` helper**

Add this function above `evaluateScenarios`:

```typescript
function decideFromOracle(results: OracleStepResult[]): {
  confidence: number;
  reasoning: string;
  suspiciousSteps: number[];
} | null {
  if (results.some(r => r.verdict === "ambiguous")) return null;

  const suspicious: number[] = [];
  const lines: string[] = [];
  let allGood = true;
  results.forEach((r, i) => {
    lines.push(`Step ${i}: oracle=${r.verdict} — ${r.reason}` +
      (r.diff && r.diff.length ? ` | diff: ${r.diff.slice(0, 4).join("; ")}` : ""));
    if (r.verdict === "bug" || r.verdict === "noop-violated") {
      suspicious.push(i);
      allGood = false;
    }
  });
  return {
    confidence: allGood ? 100 : 0,
    reasoning: lines.join("\n"),
    suspiciousSteps: suspicious,
  };
}
```

- [ ] **Step 4: Update final log line**

Find `console.log(\`Done. Evaluated ${toEvaluate.length} scenarios.\`);` (near line 142) and change to:

```typescript
  console.log(`Done. Evaluated ${toEvaluate.length} scenarios (${invariantFailed} invariant fail, ${oracleDecided} oracle, ${llmEvaluated} LLM).`);
```

Update the return statement at the end:

```typescript
  return { evaluated: toEvaluate.length, invariantFailed, llmEvaluated };
```

(No new return field — keep API compatible. `oracleDecided` is logged only.)

- [ ] **Step 5: Verify typecheck**

Run: `npx tsc --noEmit e2e/randomized/llm-evaluator.ts` (or your e2e tsc target)
Expected: No errors.

- [ ] **Step 6: Smoke test — evaluate existing suite, oracle pass should resolve many cases**

Run: `GEMINI_API_KEY="" npm run test:e2e:evaluate` (empty key forces the LLM-skip branch in `llm-evaluator.ts`)

Expected: log shows "N decided by oracle" with N > 0. No crashes.

- [ ] **Step 7: (Optional) Commit**

```bash
git add e2e/randomized/llm-evaluator.ts
git commit -m "feat(eval): wire oracle pass between invariants and LLM"
```

---

## Task 5: Tighten oracle's deterministic paths

**Files:**
- Modify: `e2e/randomized/oracle.ts`

Goal: convert `dragToColumn`/`dragToColumnAt`/`dragToEmptyCell` `ambiguous` returns to `deterministic` where the rule unambiguously dictates one outcome.

- [ ] **Step 1: Write tests for new deterministic cases**

Add to `e2e/randomized/__tests__/oracle-checker.test.ts` inside the existing `describe`:

```typescript
  it("dragToColumn: deterministic when source is alone in row and col fits", () => {
    const s = makeScenario({
      maxColumns: 3,
      initialGrid: [["a", null, null]],
      widgets: [{ id: "a", type: "stats", colSpan: 1, order: 0, visible: true }],
      steps: [{
        action: { do: "dragToColumn", source: "a", col: 2 },
        expected: [[null, null, "a"]],
      }],
    });
    const result = checkScenarioWithOracle(s);
    expect(result[0].verdict).toBe("match");
  });

  it("dragToEmptyCell: deterministic placement at new bottom row at col", () => {
    const s = makeScenario({
      maxColumns: 3,
      initialGrid: [["a", "b", "c"]],
      widgets: [
        { id: "a", type: "stats", colSpan: 1, order: 0, visible: true },
        { id: "b", type: "chart", colSpan: 1, order: 1, visible: true },
        { id: "c", type: "notes", colSpan: 1, order: 2, visible: true },
      ],
      steps: [{
        action: { do: "dragToEmptyCell", source: "b", col: 1 },
        expected: [["a", null, "c"], [null, "b", null]],
      }],
    });
    const result = checkScenarioWithOracle(s);
    expect(result[0].verdict).toBe("match");
  });
```

Run: `npx vitest run e2e/randomized/__tests__/oracle-checker.test.ts`
Expected: New tests FAIL (oracle returns ambiguous).

- [ ] **Step 2: Tighten `solveDragToColumn`**

In `oracle.ts`, replace the body of `solveDragToColumn` after the `noop` early returns with:

```typescript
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
```

- [ ] **Step 3: Tighten `solveDragToEmptyCell`**

In `oracle.ts`, replace the body of `solveDragToEmptyCell` after the overflow noop check with:

```typescript
  const sourceRow = findWidgetRow(before, src.id);
  if (sourceRow < 0) return { kind: "ambiguous", reason: "dragToEmptyCell: source not found" };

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
```

- [ ] **Step 4: Run all oracle-checker tests**

Run: `npx vitest run e2e/randomized/__tests__/oracle-checker.test.ts`
Expected: All tests PASS.

- [ ] **Step 5: Run against existing suite — verify no false bugs**

Re-run the smoke test from Task 4 step 6. Inspect `suite/scenarios.json`: any `oracleResult` step with `verdict: "bug"` should be cross-checked against the existing approved scenarios. If a previously-approved scenario now flags as bug, the oracle is too aggressive — revert that specific case to `ambiguous`.

Run: `jq '[.scenarios[] | select(.oracleResult[]?.verdict == "bug" and .status == "pass")] | length' e2e/randomized/suite/scenarios.json`
Expected: 0.

- [ ] **Step 6: (Optional) Commit**

```bash
git add e2e/randomized/oracle.ts e2e/randomized/__tests__/oracle-checker.test.ts
git commit -m "feat(eval): tighten oracle deterministic paths for dragToColumn/dragToEmptyCell"
```

---

## Task 6: Build canonical `grid-format.ts`

**Files:**
- Create: `e2e/randomized/grid-format.ts`
- Create: `e2e/randomized/__tests__/grid-format.test.ts`

- [ ] **Step 1: Write failing tests**

Create `e2e/randomized/__tests__/grid-format.test.ts`:

```typescript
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
```

Run: `npx vitest run e2e/randomized/__tests__/grid-format.test.ts`
Expected: FAIL — module does not exist.

- [ ] **Step 2: Implement `grid-format.ts`**

Create `e2e/randomized/grid-format.ts`:

```typescript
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
```

- [ ] **Step 3: Verify tests pass**

Run: `npx vitest run e2e/randomized/__tests__/grid-format.test.ts`
Expected: All tests PASS.

- [ ] **Step 4: (Optional) Commit**

```bash
git add e2e/randomized/grid-format.ts e2e/randomized/__tests__/grid-format.test.ts
git commit -m "feat(eval): add canonical grid notation format"
```

---

## Task 7: Use canonical format in `prompt-builder.ts`

**Files:**
- Modify: `e2e/randomized/prompt-builder.ts`

- [ ] **Step 1: Import gridToNotation and replace formatGrid**

At the top of `prompt-builder.ts`, add:

```typescript
import { gridToNotation } from "./grid-format";
```

Replace the `formatGrid` function body (around line 79) with:

```typescript
function formatGrid(grid: Grid): string {
  const lines = gridToNotation(grid);
  return lines.length === 0 ? "(empty)" : lines.join("\n");
}
```

- [ ] **Step 2: Update `formatExample` and `formatScenarioExample` to use the same notation in headings**

Replace `formatExample` body with:

```typescript
function formatExample(ex: ParsedExample): string {
  return [
    `Layout (${ex.maxColumns} columns): ${ex.layout.join(" / ")}`,
    `Action: ${JSON.stringify(ex.action)}`,
    `Expected:`,
    formatGrid(ex.expected),
  ].join("\n");
}
```

Replace `formatScenarioExample` body with:

```typescript
function formatScenarioExample(s: PersistedScenario): string {
  const lines = [`Layout (${s.maxColumns} columns): ${s.layout.join(" / ")}`];
  lines.push(`Initial:\n${formatGrid(s.initialGrid)}`);
  for (let i = 0; i < s.steps.length; i++) {
    lines.push(`Step ${i}: ${JSON.stringify(s.steps[i].action)}`);
    lines.push(`Result:\n${formatGrid(s.steps[i].expected)}`);
  }
  return lines.join("\n");
}
```

- [ ] **Step 3: Update the response format instruction**

In the prompt template around the "Response format" section (around line 180), replace the grid format note. Find the line:

```
Grids use lowercase widget IDs and `null` for empty cells. Every row padded to exactly `maxColumns` entries.
```

Replace with:

```
For `prediction` and `proposal`: respond with arrays of arrays as before — lowercase widget IDs and `null` for empty cells, every row padded to `maxColumns`. (The DISPLAY format above uses uppercase letters and `x` for empty for readability — but your JSON output uses lowercase + null.)
```

- [ ] **Step 4: Verify typecheck and existing tests**

Run: `npx vitest run e2e/randomized/__tests__/`
Expected: All existing tests still PASS.

- [ ] **Step 5: (Optional) Commit**

```bash
git add e2e/randomized/prompt-builder.ts
git commit -m "feat(eval): use canonical grid notation in prompt formatters"
```

---

## Task 8: Convert `rules.md` examples to canonical notation

**Files:**
- Modify: `e2e/randomized/rules.md`

- [ ] **Step 1: Replace all ASCII grid examples**

Open `e2e/randomized/rules.md`. Every fenced code block showing a Before/After ASCII grid uses lowercase letters with periods/spaces. Convert each grid block to the canonical notation:
- Uppercase letters
- Single space between cells
- `x` for empty cells (replacing `.`)

Example transformation:

```
a b              d b
c d              c a
```

Becomes:

```
A B              D B
C D              C A
```

Apply consistently across all 7 examples in the file (swap, autoResize×2, dragToColumn, dragToColumnAt, dragToEmpty, dragToEmptyCell, dragToColumn no-op).

Also update the "Grid Format" section (around line 21) to describe the new notation:

```markdown
## Grid Format

Grids in this document use:
- Uppercase letters for widget IDs (`A`, `B`, ...)
- `x` for empty cells
- Spaces between cells in a row
- Multi-column widgets repeat their letter (`A A` = colSpan 2)
- Each line is one row

Example: a 3-col grid with widget A spanning 2 cols and widget B spanning 1:
```
A A B
```

In JSON output you produce, use lowercase IDs and `null` for empty: `[["a", "a", "b"]]`.
```

- [ ] **Step 2: Smoke check that `rules.md` is still loaded correctly**

Run: `npx vitest run e2e/randomized/__tests__/`
Expected: All tests PASS (no test reads rules.md directly, but ensure nothing crashes).

Read the rendered prompt for one scenario: temporarily add a `console.log(buildPrompt(...).slice(0, 2000))` call from a node script or REPL — confirm the rules section reads cleanly.

- [ ] **Step 3: (Optional) Commit**

```bash
git add e2e/randomized/rules.md
git commit -m "docs(eval): convert rules.md examples to canonical grid notation"
```

---

## Task 9: Layout-aware retrieval

**Files:**
- Modify: `e2e/randomized/prompt-builder.ts`

- [ ] **Step 1: Replace `selectExamples` scoring**

Replace the `selectExamples` function body with:

```typescript
function selectExamples(
  scenario: PersistedScenario,
  maxCount: number,
): ParsedExample[] {
  const allExamples = getParsedExamples();
  const actionTypes = new Set<string>(scenario.steps.map(s => s.action.do));
  const sourceColSpans = new Map<string, number>();
  for (const w of scenario.widgets) sourceColSpans.set(w.id, w.colSpan);

  const scored = allExamples.map(ex => {
    let score = 0;
    if (JSON.stringify(ex.layout) === JSON.stringify(scenario.layout)) score += 100;
    if (actionTypes.has(ex.action.do)) score += 30;
    if (ex.maxColumns === scenario.maxColumns) score += 10;

    const exWidgetCount = new Set(ex.layout.join(" ").replace(/x/gi, "").trim().split(/\s+/)).size;
    const scenWidgetCount = scenario.widgets.length;
    if (exWidgetCount === scenWidgetCount) score += 5;

    for (const step of scenario.steps) {
      if (step.action.do !== ex.action.do) continue;
      const srcSpan = sourceColSpans.get(step.action.source);
      const exSrcMatches = ex.layout.join(" ").toLowerCase().includes(step.action.source);
      if (exSrcMatches && srcSpan !== undefined) score += 5;
      if ("target" in step.action && "target" in ex.action && step.action.target === ex.action.target) score += 10;
    }
    return { example: ex, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxCount).map(s => s.example);
}
```

- [ ] **Step 2: Update the call site count from 3 to 5**

Find the line `const handWritten = selectExamples(scenario, 3);` (around line 116) and change to:

```typescript
  const handWritten = selectExamples(scenario, 5);
```

- [ ] **Step 3: Verify existing tests still pass**

Run: `npx vitest run e2e/randomized/__tests__/`
Expected: All tests PASS.

- [ ] **Step 4: (Optional) Commit**

```bash
git add e2e/randomized/prompt-builder.ts
git commit -m "feat(eval): layout-aware retrieval — boost exact-shape matches"
```

---

## Task 10: Drop "Past Mistakes" feedback block

**Files:**
- Modify: `e2e/randomized/prompt-builder.ts`

- [ ] **Step 1: Replace `formatFeedback` and remove the call**

Replace the `formatFeedback` function with:

```typescript
function formatFeedback(_entries: FeedbackEntry[]): string {
  return "";
}
```

Remove the now-unused load: in `buildPrompt`, you can leave the call (it returns "") or delete the line `const feedback = loadFeedback();` and the `sections.push(formatFeedback(feedback));`. Prefer deleting both for clarity.

- [ ] **Step 2: Verify tests pass**

Run: `npx vitest run e2e/randomized/__tests__/`
Expected: All tests PASS.

- [ ] **Step 3: (Optional) Commit**

```bash
git add e2e/randomized/prompt-builder.ts
git commit -m "refactor(eval): drop Past Mistakes prompt block (replaced by rules.md compiler)"
```

---

# Phase 2 — Better LLM for residuals

The remaining ~30% of scenarios still need an LLM. These tasks make those calls reliable.

## Task 11: Property-check JSON format — prompt + parser

**Files:**
- Modify: `e2e/randomized/prompt-builder.ts`
- Modify: `e2e/randomized/llm-provider.ts`
- Modify: `e2e/randomized/__tests__/llm-provider.test.ts`

- [ ] **Step 1: Update prompt's "Per-step protocol" + "Response format"**

In `prompt-builder.ts`, replace the entire trailing template-literal block (the `## Your Task` section through the end of `buildPrompt`) with:

```typescript
  sections.push(`
## Your Task

For EACH step, output one entry in the \`perStep\` array. Do NOT predict the grid yourself — judge the engine result with property checks.

For each step:

1. **ruleApplied** — name the rule that governs this action: \`swap\`, \`autoResize\`, \`dragToColumn\`, \`dragToColumnAt\`, \`dragToEmpty\`, \`dragToEmptyCell\`, or \`noop\` (if the action's no-op case applies).

2. **checks** — answer each property explicitly. Each must be a literal \`true\`, \`false\`, or a short string explanation when intentionally exempt:
   - \`widgetsPreserved\`: same set of widget IDs before vs after.
   - \`colSpansPreserved\`: each widget's colSpan unchanged. For autoResize and empty-row maximize, set to a string explaining which widgets legally changed (e.g. \`"autoResize: a 2→2, b 3→1"\`).
   - \`sourceAtExpectedPosition\`: the source widget ends in the position the rule requires (cite cell coordinates in the explanation only if false).
   - \`noOpJustified\`: \`true\` if the action's no-op clause applies AND engine grid equals before-grid; \`false\` if no-op was wrongly applied; \`null\` if the action is not a no-op.

3. **engineCorrect** — \`true\` if all checks above are satisfied; \`false\` otherwise.

4. **confidence** — 0–100. How sure are you of \`engineCorrect\`?
   - 90+: rules unambiguous, checks all clean, a verified example shows the same pattern.
   - 70–89: rules unambiguous, checks clean, no exact example match.
   - 40–69: ambiguous rule branch or partial check failure.
   - 0–39: clear rule violation.

5. **reasoning** — ONE sentence. Cite the rule by name. No multi-paragraph essays.

6. **proposal** — ONLY include if \`engineCorrect=false\`. Provide the corrected grid as \`(string|null)[][]\` (lowercase IDs, null for empty). Otherwise set to \`null\`.

### Hard rules
- A no-op (engine grid equal to before-grid) is CORRECT when the rule's no-op clause applies. Recognize these — set \`ruleApplied: "noop"\` and \`noOpJustified: true\`.
- "Looks plausible" is not justification. Cite a rule.
- Do not output multi-paragraph reasoning. One sentence per step.

### Response format

Respond with ONLY a raw JSON object. No markdown, no code fences, no prose outside the JSON:

{
  "perStep": [
    {
      "ruleApplied": "swap",
      "checks": {
        "widgetsPreserved": true,
        "colSpansPreserved": true,
        "sourceAtExpectedPosition": true,
        "noOpJustified": null
      },
      "engineCorrect": true,
      "confidence": 95,
      "reasoning": "swap a,b: rule preserves widgets and colSpans; engine result matches expected swap.",
      "proposal": null
    }
  ]
}
`);

  return sections.join("\n");
}
```

- [ ] **Step 2: Update `PerStepResult` type and parser in `llm-provider.ts`**

Replace the `PerStepResult` interface in `llm-provider.ts`:

```typescript
export interface PerStepResult {
  ruleApplied: string;
  checks: {
    widgetsPreserved: boolean | string;
    colSpansPreserved: boolean | string;
    sourceAtExpectedPosition: boolean | string;
    noOpJustified: boolean | null;
  };
  engineCorrect: boolean;
  confidence: number;
  reasoning: string;
  proposal: (string | null)[][] | null;
}
```

Replace `parsePerStep` body:

```typescript
function parsePerStep(raw: unknown): PerStepResult[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((step): PerStepResult => {
    const s = (step ?? {}) as Record<string, unknown>;
    const checks = (s.checks ?? {}) as Record<string, unknown>;
    return {
      ruleApplied: typeof s.ruleApplied === "string" ? s.ruleApplied : "",
      checks: {
        widgetsPreserved: typeof checks.widgetsPreserved === "boolean" || typeof checks.widgetsPreserved === "string" ? checks.widgetsPreserved : false,
        colSpansPreserved: typeof checks.colSpansPreserved === "boolean" || typeof checks.colSpansPreserved === "string" ? checks.colSpansPreserved : false,
        sourceAtExpectedPosition: typeof checks.sourceAtExpectedPosition === "boolean" || typeof checks.sourceAtExpectedPosition === "string" ? checks.sourceAtExpectedPosition : false,
        noOpJustified: checks.noOpJustified === true || checks.noOpJustified === false ? checks.noOpJustified : null,
      },
      engineCorrect: s.engineCorrect === true,
      confidence: clampConfidence(s.confidence),
      reasoning: typeof s.reasoning === "string" ? s.reasoning : "",
      proposal: Array.isArray(s.proposal) ? (s.proposal as (string | null)[][]) : null,
    };
  });
}
```

Replace `aggregate` body:

```typescript
function aggregate(perStep: PerStepResult[]): Omit<EvaluationResult, "perStep"> {
  if (perStep.length === 0) {
    return { confidence: 0, reasoning: "", suspiciousSteps: [], proposedLayouts: {} };
  }
  const min = perStep.reduce((m, s) => Math.min(m, s.confidence), 100);
  const mean = perStep.reduce((sum, s) => sum + s.confidence, 0) / perStep.length;
  const confidence = Math.round(0.7 * min + 0.3 * mean);
  const suspiciousSteps = perStep
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => !s.engineCorrect || s.confidence < 70)
    .map(({ i }) => i);
  const proposedLayouts: Record<number, (string | null)[][]> = {};
  perStep.forEach((s, i) => { if (s.proposal !== null) proposedLayouts[i] = s.proposal; });
  const reasoning = perStep
    .map((s, i) => `Step ${i} [${s.ruleApplied}, conf=${s.confidence}]: ${s.reasoning}`)
    .join("\n");
  return { confidence, reasoning, suspiciousSteps, proposedLayouts };
}
```

- [ ] **Step 3: Update existing parser tests**

The existing tests in `__tests__/llm-provider.test.ts` use the old `intent`/`prediction`/`differences`/`invariants` shape. Update them to the new shape:

Replace test 1 body with:

```typescript
    const response = JSON.stringify({
      perStep: [
        {
          ruleApplied: "swap",
          checks: { widgetsPreserved: true, colSpansPreserved: true, sourceAtExpectedPosition: true, noOpJustified: null },
          engineCorrect: true,
          confidence: 95,
          reasoning: "swap a,b matches rule",
          proposal: null,
        },
        {
          ruleApplied: "dragToColumn",
          checks: { widgetsPreserved: true, colSpansPreserved: true, sourceAtExpectedPosition: false, noOpJustified: null },
          engineCorrect: false,
          confidence: 30,
          reasoning: "c not at col 1",
          proposal: [["a", "c"]],
        },
      ],
    });
    const result = parseEvaluationResponse(response);
    expect(result.perStep).toHaveLength(2);
    expect(result.perStep[0].confidence).toBe(95);
    expect(result.perStep[1].proposal).toEqual([["a", "c"]]);
    // weighted: 0.7*30 + 0.3*((95+30)/2) = 21 + 18.75 = 39.75 → 40
    expect(result.confidence).toBe(40);
    expect(result.suspiciousSteps).toEqual([1]);
```

Apply analogous shape updates to the remaining tests in the file (each test must use the new keys or it will fail parsing).

- [ ] **Step 4: Run tests**

Run: `npx vitest run e2e/randomized/__tests__/llm-provider.test.ts`
Expected: All PASS.

- [ ] **Step 5: (Optional) Commit**

```bash
git add e2e/randomized/prompt-builder.ts e2e/randomized/llm-provider.ts e2e/randomized/__tests__/llm-provider.test.ts
git commit -m "feat(eval): switch LLM to property-check format with weighted aggregation"
```

---

## Task 12: Two-stage triage + deep-dive

**Files:**
- Modify: `e2e/randomized/llm-provider.ts`
- Modify: `e2e/randomized/llm-evaluator.ts`
- Modify: `e2e/randomized/prompt-builder.ts`

- [ ] **Step 1: Add triage method to provider**

In `llm-provider.ts`, add this interface and extend `LLMProvider`:

```typescript
export interface TriageResult {
  answer: "yes" | "no" | "unsure";
  rule: string | null;
  rationale: string;
}

export interface LLMProvider {
  evaluate(prompt: string): Promise<EvaluationResult>;
  triage(prompt: string): Promise<TriageResult>;
}
```

Add helper:

```typescript
export function parseTriageResponse(text: string): TriageResult {
  const stripped = text.replace(/```(?:json)?\s*/g, "").replace(/```\s*$/g, "");
  const m = stripped.match(/\{[\s\S]*\}/);
  if (!m) return { answer: "unsure", rule: null, rationale: text.slice(0, 200) };
  try {
    const obj = JSON.parse(m[0]) as { answer?: string; rule?: string | null; rationale?: string };
    const answer = obj.answer === "yes" || obj.answer === "no" || obj.answer === "unsure" ? obj.answer : "unsure";
    return {
      answer,
      rule: typeof obj.rule === "string" ? obj.rule : null,
      rationale: typeof obj.rationale === "string" ? obj.rationale : "",
    };
  } catch {
    return { answer: "unsure", rule: null, rationale: text.slice(0, 200) };
  }
}
```

Add `triage` to `GeminiProvider` class:

```typescript
  async triage(prompt: string): Promise<TriageResult> {
    const text = await withRetry(async () => {
      const model = this.client.getGenerativeModel({
        model: this.model,
        generationConfig: { responseMimeType: "application/json", maxOutputTokens: 200 },
      });
      const result = await model.generateContent(prompt);
      return result.response.text();
    });
    return parseTriageResponse(text);
  }
```

- [ ] **Step 2: Add `buildTriagePrompt` in `prompt-builder.ts`**

Add to `prompt-builder.ts`:

```typescript
export function buildTriagePrompt(
  scenario: PersistedScenario,
  approvedScenarios: PersistedScenario[],
): string {
  const rules = loadRules();
  const handWritten = selectExamples(scenario, 3);
  const approved = selectApprovedExamples(scenario, approvedScenarios, 1);

  const sections: string[] = [];
  sections.push(rules);
  if (handWritten.length > 0) {
    sections.push("## Verified Examples\n");
    for (const ex of handWritten) sections.push(formatExample(ex) + "\n");
  }
  if (approved.length > 0) {
    sections.push("## Approved Random Scenarios\n");
    for (const s of approved) sections.push(formatScenarioExample(s) + "\n");
  }
  sections.push("## Scenario\n");
  sections.push(formatScenarioExample(scenario));
  sections.push(`
## Triage

Is the engine result obviously correct given the rules and the verified examples? Look at each step's engine result and decide.

Respond with raw JSON only:
{
  "answer": "yes" | "no" | "unsure",
  "rule": "<rule name>" | null,
  "rationale": "<one short sentence>"
}

- "yes": every step matches a verified pattern; no rule violations.
- "no": at least one step clearly violates a rule.
- "unsure": rule applies but you can't tell if engine got it right.
`);
  return sections.join("\n");
}
```

- [ ] **Step 3: Wire two-stage in evaluator**

In `llm-evaluator.ts`, import `buildTriagePrompt` and `LlmTriageResult`:

```typescript
import { buildPrompt, buildTriagePrompt } from "./prompt-builder";
import type { LlmTriageResult } from "./scenario-generator";
```

Replace the body of the LLM Pass 2 loop (currently "for (let i = 0; i < llmCandidates.length; i++)") with:

```typescript
    for (let i = 0; i < llmCandidates.length; i++) {
      const scenario = llmCandidates[i];
      try {
        const triagePrompt = buildTriagePrompt(scenario, approved);
        const triage = await provider.triage(triagePrompt);

        scenario.llmTriage = scenario.steps.map((_, idx) => idx === 0 ? {
          answer: triage.answer,
          rule: triage.rule,
          rationale: triage.rationale,
        } as LlmTriageResult : null);

        if (triage.answer === "yes") {
          scenario.confidence = 90;
          scenario.aiReasoning = `Triage: yes — ${triage.rationale}`;
          scenario.suspiciousSteps = [];
          scenario.perStep = undefined;
          llmEvaluated++;
          console.log(`  [${i + 1}/${llmCandidates.length}] ${scenario.name}: triage=yes (cheap path)`);
          writeEvalTmp(scenario);
          if (i < llmCandidates.length - 1) await new Promise(r => setTimeout(r, 3000));
          continue;
        }

        const prompt = buildPrompt(scenario, approved);
        const result = await provider.evaluate(prompt);

        const realProposals: Record<number, (string | null)[][]> = {};
        for (const [stepIdx, proposed] of Object.entries(result.proposedLayouts)) {
          const idx = Number(stepIdx);
          const step = scenario.steps[idx];
          if (!step) continue;
          if (JSON.stringify(proposed) === JSON.stringify(step.expected)) continue;
          realProposals[idx] = proposed;
        }
        scenario.confidence = result.confidence;
        scenario.aiReasoning = `Triage: ${triage.answer} — ${triage.rationale}\n${result.reasoning}`;
        scenario.suspiciousSteps = result.suspiciousSteps;
        scenario.perStep = result.perStep;
        for (const [stepIdx, proposed] of Object.entries(realProposals)) {
          scenario.steps[Number(stepIdx)].aiProposed = proposed;
        }
        llmEvaluated++;
        console.log(`  [${i + 1}/${llmCandidates.length}] ${scenario.name}: triage=${triage.answer} → confidence=${result.confidence}`);
        writeEvalTmp(scenario);
      } catch (err) {
        console.error(`  [${i + 1}/${llmCandidates.length}] ${scenario.name}: LLM error — ${err}`);
        scenario.confidence = null;
        scenario.aiReasoning = `LLM evaluation failed: ${err}`;
        scenario.suspiciousSteps = [];
        scenario.perStep = undefined;
      }
      if (i < llmCandidates.length - 1) await new Promise(r => setTimeout(r, 3000));
    }
```

- [ ] **Step 4: Smoke test**

Run: `npm run test:e2e:evaluate` (with `GEMINI_API_KEY` set, on a small suite — at most 5 ambiguous scenarios)
Expected: log shows "triage=yes" for clearly-correct scenarios. No crashes.

- [ ] **Step 5: (Optional) Commit**

```bash
git add e2e/randomized/llm-provider.ts e2e/randomized/prompt-builder.ts e2e/randomized/llm-evaluator.ts
git commit -m "feat(eval): two-stage LLM — triage then deep-dive"
```

---

# Phase 3 — Calibration & polish

## Task 13: Control-test calibration

**Files:**
- Create: `e2e/randomized/control-tests.ts`
- Modify: `e2e/randomized/evaluate.ts`

- [ ] **Step 1: Build the control set**

Create `e2e/randomized/control-tests.ts`:

```typescript
import { getParsedExamples, type ParsedExample } from "./test-parser";
import { checkScenarioWithOracle } from "./oracle-checker";
import { notationToGrid } from "./grid-format";
import type { PersistedScenario, GeneratedWidget } from "./scenario-generator";

const PER_ACTION_LIMIT = 4;

function deriveWidgets(layout: string[], maxColumns: number): GeneratedWidget[] {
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
  const all = getParsedExamples();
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
    const widgets = deriveWidgets(ex.layout, ex.maxColumns);
    const initialGrid = notationToGrid(ex.layout, ex.maxColumns);
    return {
      seed: -1 - i,
      name: `control-${ex.group}-${ex.name}`,
      maxColumns: ex.maxColumns,
      layout: ex.layout,
      widgets,
      hash: `control-${i}`,
      steps: [{ action: ex.action as PersistedScenario["steps"][number]["action"], expected: ex.expected }],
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
```

- [ ] **Step 2: Wire into `evaluate.ts`**

Read `e2e/randomized/evaluate.ts` first, then modify it. Replace its body with:

```typescript
import { evaluateScenarios } from "./llm-evaluator";
import { runOracleControl } from "./control-tests";

async function main() {
  const ignoreControl = process.argv.includes("--ignore-control-failures");
  const control = runOracleControl();
  console.log(`Control: oracle correct on ${control.oraclePassed}/${control.total} hand-written tests.`);
  if (control.oracleFailed.length > 0) {
    console.log("Control failures:");
    for (const f of control.oracleFailed) console.log(`  - ${f.name}: ${f.reason}`);
    if (!ignoreControl) {
      console.error("Aborting eval — oracle is unreliable. Re-run with --ignore-control-failures to override.");
      process.exit(1);
    }
  }
  await evaluateScenarios();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
```

(If the existing file shape differs significantly — e.g. it does not have a `main()` wrapper — keep its structure but inject the `runOracleControl()` call before `evaluateScenarios()`.)

- [ ] **Step 3: Run evaluate**

Run: `GEMINI_API_KEY="" npm run test:e2e:evaluate`
Expected: control banner appears, oracle resolves >0 control cases. No crashes.

- [ ] **Step 4: (Optional) Commit**

```bash
git add e2e/randomized/control-tests.ts e2e/randomized/evaluate.ts
git commit -m "feat(eval): add control-test calibration over hand-written tests"
```

---

## Task 14: Feedback → rules compiler (offline tool)

**Files:**
- Create: `e2e/randomized/compile-feedback.ts`

- [ ] **Step 1: Implement compiler**

Create `e2e/randomized/compile-feedback.ts`:

```typescript
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createProvider } from "./llm-provider";

const DIR = dirname(fileURLToPath(import.meta.url));
const FEEDBACK_PATH = join(DIR, "feedback-log.json");
const ADDITIONS_PATH = join(DIR, "rules-additions.md");

interface FeedbackEntry {
  humanComment: string | null;
  scenarioSummary: { layout: string[]; maxColumns: number; actionDo: string };
}

async function main() {
  if (!existsSync(FEEDBACK_PATH)) {
    console.log("No feedback to compile.");
    return;
  }
  const entries: FeedbackEntry[] = JSON.parse(readFileSync(FEEDBACK_PATH, "utf-8"));
  const withComments = entries.filter(e => typeof e.humanComment === "string" && e.humanComment.trim().length > 0);
  if (withComments.length === 0) {
    console.log("No feedback comments.");
    return;
  }
  const provider = createProvider();
  const lines: string[] = ["# Rule Additions (compiled from human feedback)\n"];
  for (const e of withComments) {
    const prompt = `Convert this human-written drag-behavior correction into ONE clear rule sentence (<=25 words). Cite the action type. Action: ${e.scenarioSummary.actionDo}. Comment: "${e.humanComment}". Respond with raw JSON: {"rule": "<sentence>"}.`;
    const triage = await provider.triage(prompt);
    const rule = triage.rationale || triage.rule || e.humanComment;
    lines.push(`- (${e.scenarioSummary.actionDo}) ${rule}`);
  }
  writeFileSync(ADDITIONS_PATH, lines.join("\n") + "\n");
  console.log(`Wrote ${withComments.length} compiled rules to ${ADDITIONS_PATH}. Review and merge into rules.md manually.`);
}

main().catch(err => { console.error(err); process.exit(1); });
```

- [ ] **Step 2: Add an npm script**

Read `package.json`. Add to the `"scripts"` block:

```json
"compile-feedback": "tsx e2e/randomized/compile-feedback.ts"
```

(Use `node --loader tsx/esm` or whatever the existing scripts use — see `npm run test:e2e:evaluate` script for the exact runner pattern; mirror it.)

- [ ] **Step 3: Manual run when ready**

Run only when `GEMINI_API_KEY` set: `npm run compile-feedback`
Expected: writes `rules-additions.md`. User reviews and edits `rules.md` manually.

- [ ] **Step 4: (Optional) Commit**

```bash
git add e2e/randomized/compile-feedback.ts package.json
git commit -m "feat(eval): add offline feedback→rules compiler"
```

---

## Task 15: Pluggable stronger model for residual cases

**Files:**
- Modify: `e2e/randomized/llm-provider.ts`

- [ ] **Step 1: Add Anthropic provider stub**

In `llm-provider.ts`, after `GeminiProvider`, add:

```typescript
export class AnthropicProvider implements LLMProvider {
  private apiKey: string;
  private model: string;

  constructor(apiKey?: string, model?: string) {
    const key = apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!key) throw new Error("ANTHROPIC_API_KEY is required");
    this.apiKey = key;
    this.model = model ?? process.env.LLM_MODEL ?? "claude-sonnet-4-6";
  }

  private async call(prompt: string, maxTokens: number): Promise<string> {
    return await withRetry(async () => {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: maxTokens,
          messages: [{ role: "user", content: prompt }],
        }),
      });
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`Anthropic ${res.status}: ${body}`);
      }
      const json = await res.json() as { content: { type: string; text: string }[] };
      return json.content.map(c => c.text).join("");
    });
  }

  async evaluate(prompt: string): Promise<EvaluationResult> {
    const text = await this.call(prompt, 4096);
    return parseEvaluationResponse(text);
  }

  async triage(prompt: string): Promise<TriageResult> {
    const text = await this.call(prompt, 300);
    return parseTriageResponse(text);
  }
}
```

- [ ] **Step 2: Update `createProvider` to switch on env**

Replace `createProvider`:

```typescript
export function createProvider(): LLMProvider {
  const which = (process.env.LLM_PROVIDER ?? "gemini").toLowerCase();
  if (which === "anthropic" || which === "claude") return new AnthropicProvider();
  return new GeminiProvider();
}
```

- [ ] **Step 3: Verify existing tests still pass**

Run: `npx vitest run e2e/randomized/__tests__/`
Expected: All PASS.

- [ ] **Step 4: (Optional) Commit**

```bash
git add e2e/randomized/llm-provider.ts
git commit -m "feat(eval): add Anthropic provider as alternative residual model"
```

---

## Task 16: Review UI updates

**Files:**
- Modify: `e2e/randomized/review.html`

- [ ] **Step 1: Render oracle verdict and triage answer**

In `review.html`, find the rendering function that builds the AI panel for each scenario. Add a block before the existing AI reasoning section that shows:

```html
${s.oracleResult ? `
  <div class="oracle-row" style="padding: 12px 18px; border-top: 1px solid #1a1a1a; background: #0a0a0a;">
    <strong style="color: #888;">Oracle:</strong>
    ${s.oracleResult.map((r, i) => `
      <div style="margin-top: 4px; font-family: monospace; font-size: 12px;">
        <span style="color: ${r.verdict === 'match' || r.verdict === 'noop-correct' ? '#22c55e' : r.verdict === 'ambiguous' ? '#888' : '#ef4444'};">
          step ${i}: ${r.verdict}
        </span>
        — ${r.reason}
        ${r.diff && r.diff.length ? `<br><span style="color: #ef4444;">diff: ${r.diff.slice(0, 3).join('; ')}</span>` : ''}
      </div>
    `).join('')}
  </div>
` : ''}

${s.llmTriage && s.llmTriage[0] ? `
  <div class="triage-row" style="padding: 12px 18px; border-top: 1px solid #1a1a1a;">
    <strong style="color: #888;">Triage:</strong>
    <span style="color: ${s.llmTriage[0].answer === 'yes' ? '#22c55e' : s.llmTriage[0].answer === 'no' ? '#ef4444' : '#888'};">${s.llmTriage[0].answer}</span>
    — ${s.llmTriage[0].rationale}
  </div>
` : ''}
```

(Place this where you currently render `s.aiReasoning` — likely just before that block. Locate the exact insertion point by searching for `aiReasoning` in the file.)

- [ ] **Step 2: Visual smoke test**

Run: `npm run review` (or whatever launches the review server) and open the URL.
Expected: scenarios with oracle verdicts show colored verdict pills; ambiguous ones still show full LLM panel.

- [ ] **Step 3: (Optional) Commit**

```bash
git add e2e/randomized/review.html
git commit -m "feat(eval): show oracle verdict and triage answer in review UI"
```

---

# Validation gate (after each phase)

After Phase 1, Phase 2, and Phase 3, run all four validation steps in parallel (per CLAUDE.md):

- [ ] `npm run test`
- [ ] `npm run lint`
- [ ] `npm run typecheck:lib`
- [ ] Re-evaluate the existing suite: `GEMINI_API_KEY="" npm run test:e2e:evaluate` first to verify Pass-1+Pass-2 produce sane verdicts; then a small LLM run on ambiguous-only.

Compare before/after:
- LLM call count (Phase 1 should drop ~70%)
- Confidence distribution (mean should rise; near-zero false-flag mass should shrink)
- Cross-check the 5 known disagreements (rand-207, 217, 224, 228, 232) — they should now resolve cleanly via oracle (rand-217 = autoResize, rand-224 = noop, rand-232 = noop, rand-207 = dragToEmptyCell deterministic) or via triage=yes.
