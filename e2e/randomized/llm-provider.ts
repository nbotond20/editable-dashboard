import { GoogleGenerativeAI } from "@google/generative-ai";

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

export interface EvaluationResult {
  perStep: PerStepResult[];
  confidence: number;
  reasoning: string;
  suspiciousSteps: number[];
  proposedLayouts: Record<number, (string | null)[][]>;
}

export interface TriageResult {
  answer: "yes" | "no" | "unsure";
  rule: string | null;
  rationale: string;
}

export interface LLMProvider {
  evaluate(prompt: string): Promise<EvaluationResult>;
  triage(prompt: string): Promise<TriageResult>;
}

function clampConfidence(n: unknown): number {
  const num = Number(n);
  if (!isFinite(num)) return 0;
  return Math.max(0, Math.min(100, num));
}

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

export function parseEvaluationResponse(text: string): EvaluationResult {
  const stripped = text.replace(/```(?:json)?\s*/g, "").replace(/```\s*$/g, "");
  const jsonMatch = stripped.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return {
      perStep: [],
      confidence: 0,
      reasoning: "Failed to parse LLM response: " + text,
      suspiciousSteps: [],
      proposedLayouts: {},
    };
  }

  try {
    const parsed = JSON.parse(jsonMatch[0]);
    const perStep = parsePerStep(parsed.perStep);
    const aggregated = aggregate(perStep);
    return { perStep, ...aggregated };
  } catch {
    return {
      perStep: [],
      confidence: 0,
      reasoning: "Failed to parse LLM JSON: " + text,
      suspiciousSteps: [],
      proposedLayouts: {},
    };
  }
}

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

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 3, baseDelayMs = 2000): Promise<T> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const isRetryable = message.includes("503") || message.includes("429") || message.includes("overloaded");
      if (!isRetryable || attempt === maxRetries) throw err;
      const delay = baseDelayMs * Math.pow(2, attempt);
      console.log(`    Retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries})...`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw new Error("Unreachable");
}

export class GeminiProvider implements LLMProvider {
  private client: GoogleGenerativeAI;
  private model: string;

  constructor(apiKey?: string, model?: string) {
    const key = apiKey ?? process.env.GEMINI_API_KEY;
    if (!key) throw new Error("GEMINI_API_KEY is required");
    this.client = new GoogleGenerativeAI(key);
    this.model = model ?? process.env.LLM_MODEL ?? "gemini-2.5-flash";
  }

  async evaluate(prompt: string): Promise<EvaluationResult> {
    const text = await withRetry(async () => {
      const model = this.client.getGenerativeModel({
        model: this.model,
        generationConfig: { responseMimeType: "application/json" },
      });
      const result = await model.generateContent(prompt);
      return result.response.text();
    });

    return parseEvaluationResponse(text);
  }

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
}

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

export function createProvider(): LLMProvider {
  const which = (process.env.LLM_PROVIDER ?? "gemini").toLowerCase();
  if (which === "anthropic" || which === "claude") return new AnthropicProvider();
  return new GeminiProvider();
}
