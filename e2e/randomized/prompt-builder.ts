import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getParsedExamples, type ParsedExample } from "./test-parser";
import type { PersistedScenario, Grid } from "./scenario-generator";
import { gridToNotation } from "./grid-format";

const DIR = dirname(fileURLToPath(import.meta.url));
const RULES_PATH = join(DIR, "rules.md");

function loadRules(): string {
  return readFileSync(RULES_PATH, "utf-8");
}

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

function selectApprovedExamples(
  scenario: PersistedScenario,
  approvedScenarios: PersistedScenario[],
  maxCount: number,
): PersistedScenario[] {
  const actionTypes = new Set<string>(scenario.steps.map(s => s.action.do));

  const scored = approvedScenarios.map(s => {
    let score = 0;
    if (s.maxColumns === scenario.maxColumns) score += 10;
    for (const step of s.steps) {
      if (actionTypes.has(step.action.do)) score += 3;
    }
    return { scenario: s, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxCount).map(s => s.scenario);
}

function formatGrid(grid: Grid): string {
  const lines = gridToNotation(grid);
  return lines.length === 0 ? "(empty)" : lines.join("\n");
}

function formatExample(ex: ParsedExample): string {
  return [
    `Layout (${ex.maxColumns} columns): ${ex.layout.join(" / ")}`,
    `Action: ${JSON.stringify(ex.action)}`,
    `Expected:`,
    formatGrid(ex.expected),
  ].join("\n");
}

function formatScenarioExample(s: PersistedScenario): string {
  const lines = [`Layout (${s.maxColumns} columns): ${s.layout.join(" / ")}`];
  lines.push(`Initial:\n${formatGrid(s.initialGrid)}`);
  for (let i = 0; i < s.steps.length; i++) {
    lines.push(`Step ${i}: ${JSON.stringify(s.steps[i].action)}`);
    lines.push(`Result:\n${formatGrid(s.steps[i].expected)}`);
  }
  return lines.join("\n");
}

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

export function buildPrompt(
  scenario: PersistedScenario,
  approvedScenarios: PersistedScenario[],
): string {
  const rules = loadRules();
  const handWritten = selectExamples(scenario, 5);
  const approved = selectApprovedExamples(scenario, approvedScenarios, 2);

  const sections: string[] = [];

  sections.push(rules);

  if (handWritten.length > 0) {
    sections.push("## Verified Examples (gold standard, from hand-written tests)\n");
    for (const ex of handWritten) {
      sections.push(formatExample(ex) + "\n");
    }
  }

  if (approved.length > 0) {
    sections.push("## Approved Random Scenarios\n");
    for (const s of approved) {
      sections.push(formatScenarioExample(s) + "\n");
    }
  }

  sections.push("## Scenario to Evaluate\n");
  sections.push(formatScenarioExample(scenario));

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
