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
  const { evaluated, invariantFailed, llmEvaluated } = await evaluateScenarios();
  console.log(`\nSummary: ${evaluated} evaluated, ${invariantFailed} invariant failures, ${llmEvaluated} LLM evaluations.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
