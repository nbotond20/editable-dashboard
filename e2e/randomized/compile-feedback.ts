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
