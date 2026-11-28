import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { checkInvariants } from "./invariant-checker";
import { buildPrompt, buildTriagePrompt } from "./prompt-builder";
import { createProvider } from "./llm-provider";
import { loadSuite, type LlmTriageResult, type OracleStepResult, type PersistedScenario, type SuiteFile } from "./scenario-generator";
import { checkScenarioWithOracle } from "./oracle-checker";

const DIR = dirname(fileURLToPath(import.meta.url));
const SUITE_PATH = join(DIR, "suite", "scenarios.json");
const EVAL_TMP_DIR = join(DIR, "suite", ".eval-tmp");

function writeEvalTmp(scenario: PersistedScenario): void {
  if (!existsSync(EVAL_TMP_DIR)) mkdirSync(EVAL_TMP_DIR, { recursive: true });
  writeFileSync(join(EVAL_TMP_DIR, `${scenario.hash}.json`), JSON.stringify(scenario));
}

function mergeEvalTmp(suite: SuiteFile): number {
  if (!existsSync(EVAL_TMP_DIR)) return 0;
  const files = readdirSync(EVAL_TMP_DIR).filter(f => f.endsWith(".json"));
  let merged = 0;
  for (const file of files) {
    try {
      const scenario: PersistedScenario = JSON.parse(readFileSync(join(EVAL_TMP_DIR, file), "utf-8"));
      if (suite.scenarios[scenario.hash]) {
        suite.scenarios[scenario.hash] = scenario;
        merged++;
      }
    } catch {
      // Skip corrupted temp files
    }
  }
  return merged;
}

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

export async function evaluateScenarios(options?: {
  suitePath?: string;
  skipLlm?: boolean;
}): Promise<{ evaluated: number; invariantFailed: number; llmEvaluated: number }> {
  const path = options?.suitePath ?? SUITE_PATH;
  if (!existsSync(path)) {
    console.log("No scenarios.json found.");
    return { evaluated: 0, invariantFailed: 0, llmEvaluated: 0 };
  }

  const suite: SuiteFile = loadSuite(readFileSync(path, "utf-8"));

  // Merge any leftover temp files from a previous aborted run
  const recovered = mergeEvalTmp(suite);
  if (recovered > 0) {
    console.log(`Recovered ${recovered} scenario(s) from previous aborted run.`);
  }

  const allScenarios = Object.values(suite.scenarios);
  const approved = allScenarios.filter(s => s.status === "pass");
  const toEvaluate = allScenarios.filter(s =>
    s.status === "unverified" && (s.invariantResult === null || s.confidence === null)
  );

  if (toEvaluate.length === 0) {
    console.log("No unverified scenarios to evaluate.");
    if (recovered > 0) {
      writeFileSync(path, JSON.stringify(suite, null, 2) + "\n");
      rmSync(EVAL_TMP_DIR, { recursive: true, force: true });
    }
    return { evaluated: 0, invariantFailed: 0, llmEvaluated: 0 };
  }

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

  // Pass 2: LLM evaluation
  const hasApiKey = !!process.env.GEMINI_API_KEY;
  if (!options?.skipLlm && llmCandidates.length > 0 && hasApiKey) {
    console.log(`Pass 2: LLM evaluation for ${llmCandidates.length} scenarios...`);
    const provider = createProvider();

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
  } else if (llmCandidates.length > 0 && !hasApiKey) {
    console.log("  Skipping LLM evaluation (GEMINI_API_KEY not set).");
  }

  // Final merge of any temp files (own run + any that weren't yet merged)
  mergeEvalTmp(suite);
  writeFileSync(path, JSON.stringify(suite, null, 2) + "\n");
  rmSync(EVAL_TMP_DIR, { recursive: true, force: true });
  console.log(`Done. Evaluated ${toEvaluate.length} scenarios (${invariantFailed} invariant fail, ${oracleDecided} oracle, ${llmEvaluated} LLM).`);

  return { evaluated: toEvaluate.length, invariantFailed, llmEvaluated };
}
