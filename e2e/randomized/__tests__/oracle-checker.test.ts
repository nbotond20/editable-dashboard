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
        { action: { do: "swap", source: "a", target: "b" }, expected: [["b", "a"]] },
        { action: { do: "swap", source: "b", target: "a" }, expected: [["a", "b"]] },
      ],
    });
    const result = checkScenarioWithOracle(s);
    expect(result).toHaveLength(2);
    expect(result[0].verdict).toBe("match");
    expect(result[1].verdict).toBe("match");
  });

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
});
