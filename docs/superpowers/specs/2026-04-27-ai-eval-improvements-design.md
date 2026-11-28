# AI Evaluation Improvements — Design

Improve the AI-assisted validator for randomized drag scenarios in `e2e/randomized/`. Current eval produces noisy, low-quality verdicts; many low-confidence flags are LLM hallucinations on correct engine output.

## Problem

`evaluate.ts` runs a two-pass pipeline (invariants + LLM). The LLM pass is unreliable:

- Hallucinated colSpan/identity changes (rand-217, rand-228, rand-209)
- Bad bin-pack arithmetic in self-predictions (rand-207, rand-228)
- Unrecognized no-op cases (rand-204, rand-224)
- Self-contradicting reasoning (rand-228 — "fail" with evidence that disproves itself)
- Format confusion (`null` vs `"."`, JSON vs ASCII)
- One bad step nukes scenario confidence (`min()` aggregation)

Of 5 sampled human-disagreement cases, **engine was correct in all 5**. The AI invented violations.

Architectural waste:

- `oracle.ts` (symbolic solver, deterministic for swap / autoResize / dragToEmpty + no-op detection elsewhere) is **never imported by the eval pipeline**.
- Three competing grid formats coexist in one prompt (`rules.md` ASCII art, `formatExample()` pipe-notation, `formatScenarioExample()` JSON-ish).
- Few-shot retrieval scores by `maxColumns` + action-type only — ignores layout shape.
- Single Gemini Flash call, no escalation, no self-consistency, no calibration.
- "Past Mistakes" block is appended free-text the model ignores.

## Goals

1. Drive ~70% of scenarios to a deterministic verdict that does not touch an LLM.
2. Cut LLM false-flag rate substantially on the residual ambiguous set.
3. Make eval quality measurable (control tests).

## Non-goals

- Replacing the human review UI.
- Generating new scenarios — generation stays as-is.
- Touching the engine itself.

## Architecture

Insert a deterministic Oracle pass between invariant check and LLM. Restructure prompt + retrieval for the cases that still need LLM.

```
   ┌─────────┐     ┌─────────────┐     ┌──────────┐     ┌─────────┐
   │Scenario │────▶│ Invariants  │────▶│  Oracle  │────▶│  LLM    │
   │ recorded│     │ (Pass 1)    │     │ (Pass 2) │     │(Pass 3) │
   └─────────┘     └─────────────┘     └──────────┘     └─────────┘
                         │                  │                │
                         ▼                  ▼                ▼
                    structural          ~70% verdicts    only ambiguous
                    failures            decided here     reach LLM
```

Each pass produces a verdict + confidence. Pipeline short-circuits on first definite verdict (`pass` or `fail`).

## Components

### 1. Oracle pass (Pass 2 — new)

`oracle-checker.ts` — wraps `oracle.ts:solveAction`. For each step:

| Oracle | Engine vs oracle/before | Verdict | LLM? |
|---|---|---|---|
| `deterministic` | engine == oracle.expected | confidence 100, oracleVerdict="match" | skip |
| `deterministic` | engine != oracle.expected | confidence 0, oracleVerdict="bug", attach diff | skip |
| `noop` | engine == before | confidence 100, oracleVerdict="noop-correct" | skip |
| `noop` | engine != before | confidence 0, oracleVerdict="noop-violated" | skip |
| `ambiguous` | — | no verdict | hand to LLM |

PersistedScenario gains `oracleResult: { kind, verdict, reason } | null`.

`oracle.ts` is extended to reduce the `ambiguous` surface for `dragToColumn` / `dragToColumnAt` / `dragToEmptyCell` where the result is structurally forced. Detail in implementation plan.

### 2. Grid format unification

One canonical format everywhere: the test-file notation used in `drag-test-cases.spec.ts` (`"A A B"`, `"C D D"`, `"x"` for empty). Replaces:

- ASCII art in `rules.md`
- pipe-notation in `formatExample()`
- JSON in `formatScenarioExample()` and the `Predict` step output

`grid-format.ts` provides `gridToNotation(grid)` and `notationToGrid(notation, maxColumns)`. LLM input/output contracts both use notation strings. Parser in `llm-provider.ts` converts back to `Grid`.

### 3. Layout-aware retrieval

`prompt-builder.ts:selectExamples` rescored:

| Signal | Weight |
|---|---|
| Exact `layout[]` match | 100 |
| Same action `do` | 30 |
| Same source colSpan | 15 |
| Same target/ref colSpan (if present) | 10 |
| Same `maxColumns` | 10 |
| Same widget count | 5 |

Top-5 hand-written + top-2 approved random shown. Each example labelled with the matched signals so the LLM sees why it's relevant.

### 4. Property-check prompt format

Replace "predict the grid then diff" with checkable properties (LLMs reliably judge but not simulate):

```jsonc
{
  "perStep": [{
    "ruleApplied": "swap | autoResize | dragToColumn | dragToColumnAt | dragToEmpty | dragToEmptyCell | noop",
    "checks": {
      "widgetsPreserved": true,
      "colSpansPreserved": true | "<exception: autoResize on a,b>",
      "sourceAtExpectedPosition": true,
      "noOpJustified": true | null
    },
    "engineCorrect": true | false,
    "confidence": 0-100,
    "reasoning": "<one short sentence citing rule>"
  }]
}
```

No grid prediction. No proposal field unless `engineCorrect=false`. Bounded reasoning: model must cite a rule by name in one sentence.

### 5. Two-stage LLM (residual cases)

Stage A — triage (~200 tokens):

> Given rule R and verified example E, is the engine result obviously correct? Answer YES + rule, NO + which check fails, or UNSURE.

Stage B — only if A returns NO/UNSURE: full property-check format above.

Implemented as two `provider.evaluate()` calls. Stage B prompt includes Stage A's tentative answer.

### 6. Confidence aggregation

`min()` → weighted: `0.7 × min + 0.3 × mean`. Per-step confidence still surfaced in UI; scenario-level confidence less brittle.

### 7. Control test calibration

`control-tests.ts` — pulls 20 scenarios from `drag-test-cases.spec.ts` (stratified by action type), runs them through Pass 2 + Pass 3 as if they were random scenarios. Expected: oracle confidence 100 on all; LLM (where invoked) confidence ≥ 85.

`evaluate.ts` runs the control set first. If any control fails, prints a banner + exits non-zero unless `--ignore-control-failures`.

### 8. Feedback → rules compiler (one-time + opt-in)

`compile-feedback.ts` — offline script. Reads `feedback-log.json`, asks LLM (one-shot) to convert each `humanComment` into a one-sentence rule clarification. Outputs to `rules-additions.md` for manual review and merge into `rules.md`. Removes the noisy "Past Mistakes" prompt section.

### 9. Stronger model for residuals

After Phase 1 reduces volume, switch the residual-set provider to Gemini 2.5 Pro (or Claude Sonnet — pluggable via existing `LLMProvider` abstraction). Keep Flash as fallback.

## Data flow

```
PersistedScenario {
  // existing fields...
  invariantResult: pass | fail
  oracleResult: { kind, verdict, reason } | null   // NEW
  llmTriage:    { stage: A, verdict, rule } | null // NEW (only when LLM ran)
  perStep:      PerStepResult[]                    // existing, restructured
  confidence:   number                             // weighted aggregation
}
```

`review.html` extended:

- Shows oracle verdict prominently when present (skips AI panel entirely).
- For LLM-evaluated cases, shows triage answer + per-step rule cited + property checks.
- New banner: "Eval reliability: control tests passed N/M".

## Phasing

Phase 1 (most leverage, ~1 day):
- Component 1 (oracle pass)
- Component 2 (grid format unification)
- Component 3 (layout-aware retrieval)
- Drop "Past Mistakes" block

Phase 2 (~1 day):
- Component 4 (property-check format)
- Component 5 (two-stage LLM)
- Component 6 (confidence aggregation)

Phase 3 (~half day):
- Component 7 (control tests + reliability banner)
- Component 8 (feedback → rules)
- Component 9 (stronger residual model)

Each phase is independently shippable and improves quality measurably.

## Testing

- Unit tests for `oracle-checker.ts` covering each verdict branch (deterministic-match, deterministic-mismatch, noop-correct, noop-violated, ambiguous).
- Unit tests for grid format round-trip (`gridToNotation` ∘ `notationToGrid` == identity).
- Unit tests for retrieval scoring on synthetic example sets.
- Re-run `evaluate.ts` against the existing `suite/scenarios.json` after each phase. Compare:
  - Pre/post LLM call count
  - Pre/post false-flag count (cross-checked against the 5 known disagreements)
  - Pre/post per-step confidence distribution

## Risks

- Oracle correctness: extending `oracle.ts` deterministic paths risks declaring an engine result "buggy" when the engine made a legitimate heuristic choice. Mitigation: be conservative — only mark `deterministic` when the rule unambiguously dictates one outcome. When in doubt, return `ambiguous`.
- Grid format change touches `rules.md`, both formatters, `parseEvaluationResponse`, and review UI. Mitigation: ship behind a flag for one run, diff results before removing legacy.
- Control-test failure could block legitimate runs. Mitigation: warn-only by default, with `--strict` to enforce.

## Open questions

- Should oracle bugs auto-set `status: "bug"`, or stay `unverified` for human confirmation?
- Property-check format: include `prediction` as optional debug field, or fully remove?
- Stronger model: Gemini 2.5 Pro or Claude Sonnet 4.6 — pick based on cost or quality benchmark?
