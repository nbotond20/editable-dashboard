import { describe, it, expect } from "vitest";
import { parseEvaluationResponse } from "../llm-provider";

describe("parseEvaluationResponse", () => {
  it("parses a valid perStep response and derives aggregated fields", () => {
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
    expect(result.proposedLayouts).toEqual({ 1: [["a", "c"]] });
    expect(result.reasoning).toContain("swap");
    expect(result.reasoning).toContain("dragToColumn");
  });

  it("treats null proposals as 'no proposal'", () => {
    const response = JSON.stringify({
      perStep: [
        {
          ruleApplied: "noop",
          checks: { widgetsPreserved: true, colSpansPreserved: true, sourceAtExpectedPosition: true, noOpJustified: true },
          engineCorrect: true,
          confidence: 50,
          reasoning: "no-op clause applies",
          proposal: null,
        },
      ],
    });

    const result = parseEvaluationResponse(response);

    expect(result.suspiciousSteps).toEqual([0]);
    expect(result.proposedLayouts).toEqual({});
  });

  it("handles markdown-fenced JSON", () => {
    const response = "```json\n" + JSON.stringify({
      perStep: [{
        ruleApplied: "swap",
        checks: { widgetsPreserved: true, colSpansPreserved: true, sourceAtExpectedPosition: true, noOpJustified: null },
        engineCorrect: true,
        confidence: 80,
        reasoning: "x",
        proposal: null,
      }],
    }) + "\n```";

    const result = parseEvaluationResponse(response);
    expect(result.confidence).toBe(80);
  });

  it("returns safe defaults on malformed JSON", () => {
    const result = parseEvaluationResponse("not json at all");

    expect(result.perStep).toEqual([]);
    expect(result.confidence).toBe(0);
    expect(result.suspiciousSteps).toEqual([]);
    expect(result.proposedLayouts).toEqual({});
    expect(result.reasoning).toContain("Failed to parse");
  });

  it("clamps per-step confidence to 0-100", () => {
    const response = JSON.stringify({
      perStep: [
        {
          ruleApplied: "swap",
          checks: { widgetsPreserved: true, colSpansPreserved: true, sourceAtExpectedPosition: true, noOpJustified: null },
          engineCorrect: true,
          confidence: 150,
          reasoning: "x",
          proposal: null,
        },
        {
          ruleApplied: "swap",
          checks: { widgetsPreserved: true, colSpansPreserved: true, sourceAtExpectedPosition: true, noOpJustified: null },
          engineCorrect: true,
          confidence: -10,
          reasoning: "y",
          proposal: null,
        },
      ],
    });

    const result = parseEvaluationResponse(response);
    expect(result.perStep[0].confidence).toBe(100);
    expect(result.perStep[1].confidence).toBe(0);
    // weighted: 0.7*0 + 0.3*((100+0)/2) = 0 + 15 = 15
    expect(result.confidence).toBe(15);
  });
});
