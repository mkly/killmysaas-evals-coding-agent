import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildReport, scoreArea, writeHtmlReport } from "./report.js";
import type { Spec } from "./types.js";

test("coverage presentation changes do not alter weighted scoring arithmetic", () => {
  // Given
  const spec: Spec = {
    area: "arithmetic",
    title: "Arithmetic",
    prefix: "MATH",
    area_weight: 25,
    overview: "Scoring compatibility fixture.",
    scenarios: [],
    rubric: [
      {
        id: "MATH-01",
        criterion: "Pass criterion.",
        weight: 3,
        type: "crud",
        testability: "auto",
        scenarios: [],
        pass_criteria: "Passes.",
      },
      {
        id: "MATH-02",
        criterion: "Partial criterion.",
        weight: 2,
        type: "rule",
        testability: "auto",
        scenarios: [],
        pass_criteria: "Partially passes.",
      },
      {
        id: "MATH-03",
        criterion: "Unjudged criterion.",
        weight: 1,
        type: "scoping",
        testability: "auto",
        scenarios: [],
        pass_criteria: "Cannot be judged.",
      },
    ],
  };

  // When
  const area = scoreArea(
    spec,
    {
      area: spec.area,
      items: [
        {
          id: "MATH-01",
          verdict: "pass",
          confidence: "high",
          reasoning: "Passed.",
          evidence_refs: [],
        },
        {
          id: "MATH-02",
          verdict: "partial",
          confidence: "high",
          reasoning: "Partially passed.",
          evidence_refs: [],
        },
        {
          id: "MATH-03",
          verdict: "cannot_judge",
          confidence: "high",
          reasoning: "No evidence.",
          evidence_refs: [],
        },
      ],
      defects: [],
      area_notes: "Arithmetic fixture.",
    },
    [],
  );
  const report = buildReport({
    targetUrl: "https://submission.example.test",
    startedAt: "2026-08-16T00:00:00.000Z",
    finishedAt: "2026-08-16T00:01:00.000Z",
    models: { agent: "test-agent", judge: "test-judge" },
    areas: [area],
  });

  // Then
  assert.equal(area.earned, 4);
  assert.equal(area.judgeable, 5);
  assert.equal(area.totalWeight, 6);
  assert.equal(area.pct, 80);
  assert.equal(area.coveragePct, 83.3);
  assert.equal(area.areaWeight, 25);
  assert.equal(report.overallPct, 80);
  assert.equal(report.overallCoveragePct, 83.3);
});

test("reportable partial coverage remains visibly provisional", () => {
  // Given
  const spec: Spec = {
    area: "provisional",
    title: "Provisional",
    prefix: "PROV",
    area_weight: 100,
    overview: "Presentation threshold fixture.",
    scenarios: [],
    rubric: [
      {
        id: "PROV-01",
        criterion: "Judged criterion.",
        weight: 3,
        type: "crud",
        testability: "auto",
        scenarios: [],
        pass_criteria: "Passes.",
      },
      {
        id: "PROV-02",
        criterion: "Unjudged criterion.",
        weight: 2,
        type: "rule",
        testability: "auto",
        scenarios: [],
        pass_criteria: "Cannot be judged.",
      },
    ],
  };
  const area = scoreArea(
    spec,
    {
      area: spec.area,
      items: [
        {
          id: "PROV-01",
          verdict: "pass",
          confidence: "high",
          reasoning: "Passed.",
          evidence_refs: [],
        },
      ],
      defects: [],
      area_notes: "Threshold fixture.",
    },
    [],
  );
  const report = buildReport({
    targetUrl: "https://submission.example.test",
    startedAt: "2026-08-16T00:00:00.000Z",
    finishedAt: "2026-08-16T00:01:00.000Z",
    models: { agent: "test-agent", judge: "test-judge" },
    areas: [area],
  });
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-provisional-score-"));

  try {
    // When
    writeHtmlReport(runDir, report);
    const html = fs.readFileSync(path.join(runDir, "report.html"), "utf8");

    // Then
    assert.equal(report.scoreWithheld, false);
    assert.equal(report.overallPct, 100);
    assert.equal(report.overallCoveragePct, 60);
    assert.match(report.coverageWarning ?? "", /Incomplete evidence: 60%/);
    assert.match(html, /Provisional overall: 100%/);
    assert.match(html, /60% of rubric weight judged/);
    assert.match(html, /unjudged rubric weight is not evidence of capability/i);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
