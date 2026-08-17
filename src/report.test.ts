import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildReport,
  scoreArea,
  writeHtmlReport,
} from "./report.js";
import type {
  AreaJudgement,
  AreaScore,
  RunReport,
  ScenarioEvidence,
  Spec,
} from "./types.js";

const makeSpec = (): Spec => ({
  area: "integrity",
  title: "Integrity",
  prefix: "INT",
  area_weight: 100,
  overview: "Integrity regression fixture.",
  scenarios: [
    {
      id: "INT-S1",
      name: "Integrity scenario",
      persona: "organizer",
      steps: "Exercise the evaluator.",
    },
  ],
  rubric: [
    {
      id: "INT-01",
      criterion: "First automatic criterion.",
      weight: 1,
      type: "crud",
      testability: "auto",
      scenarios: ["INT-S1"],
      pass_criteria: "The first criterion passes.",
    },
    {
      id: "INT-02",
      criterion: "Second automatic criterion.",
      weight: 1,
      type: "scoping",
      testability: "auto",
      scenarios: ["INT-S1"],
      pass_criteria: "The second criterion passes.",
    },
  ],
});

const makeEvidence = (secret: string): ScenarioEvidence => ({
  scenarioId: "INT-S1",
  scenarioName: "Integrity scenario",
  outcome: "completed",
  summary: `The scenario completed after using ${secret}.`,
  observations: [
    `The password field existed, ${secret} was entered, and the non-sensitive label remained visible.`,
  ],
  transcript: [
    {
      turn: 1,
      kind: "tool_result",
      tool: "snapshot",
      detail: "URL: https://submission.example.test/login\n[e7] <input type=password> Password",
    },
    {
      turn: 2,
      kind: "tool_call",
      tool: "fill",
      detail: JSON.stringify({ ref: "e7", text: secret }),
    },
    {
      turn: 2,
      kind: "tool_result",
      tool: "fill",
      detail: `Filled e7 with: ${secret}`,
    },
  ],
  screenshots: [
    { path: `screenshots/${secret}.jpg`, label: `Password state ${secret}`, turn: 2 },
  ],
  startedAt: "2026-08-16T00:00:00.000Z",
  finishedAt: "2026-08-16T00:01:00.000Z",
  finalUrl: `https://submission.example.test/dashboard?token=${encodeURIComponent(secret)}`,
  turns: 2,
});

const makeJudgement = (): AreaJudgement => ({
  area: "integrity",
  items: [
    {
      id: "INT-01",
      verdict: "pass",
      confidence: "high",
      reasoning: "The first criterion passed.",
      evidence_refs: ["INT-S1/screenshots/001-result.jpg"],
    },
  ],
  defects: [],
  area_notes: "One of two automatic criteria was judged.",
});

const makeReport = (area: AreaScore, finishedAt = "2026-08-16T00:02:00.000Z"): RunReport => {
  const options = {
    targetUrl: "https://submission.example.test",
    startedAt: "2026-08-16T00:00:00.000Z",
    finishedAt,
    models: { agent: "test-agent", judge: "test-judge" },
    areas: [area],
  };
  return buildReport(options);
};

test("report aggregation removes filled secrets while preserving useful evidence", () => {
  // Given
  const secret = "correct-horse-battery-staple";
  const spec = makeSpec();

  // When
  const judgement = makeJudgement();
  judgement.items[0].reasoning = `The first criterion passed with ${secret}.`;
  const area = scoreArea(spec, judgement, [makeEvidence(secret)], [secret]);
  const report = makeReport(area);
  const serialized = JSON.stringify(report);
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-redaction-report-"));

  try {
    writeHtmlReport(runDir, report);
    const html = fs.readFileSync(path.join(runDir, "report.html"), "utf8");

    // Then
    assert.equal(serialized.includes(secret), false);
    assert.equal(html.includes(secret), false);
    assert.match(serialized, /type=password/);
    assert.match(serialized, /submission\.example\.test\/login/);
    assert.match(serialized, /non-sensitive label remained visible/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("known credentials scrub legacy evidence with truncated fill JSON", () => {
  // Given
  const secret = "s".repeat(600);
  const evidence = makeEvidence(secret);
  evidence.transcript[1].detail = `{"ref":"e7","text":"${secret.slice(0, 350)}`;

  // When
  const area = scoreArea(makeSpec(), makeJudgement(), [evidence], [secret]);
  const serialized = JSON.stringify(makeReport(area));

  // Then
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes(secret.slice(0, 350)), false);
  assert.match(serialized, /\[REDACTED\]/);
});

test("low coverage area output labels a high score as incomplete reportability", () => {
  // Given
  const spec = makeSpec();
  const area = scoreArea(spec, makeJudgement(), [makeEvidence("secret")]);
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-coverage-"));

  try {
    // When
    const report = makeReport(area);
    writeHtmlReport(runDir, report);
    const html = fs.readFileSync(path.join(runDir, "report.html"), "utf8");

    // Then
    assert.equal(area.pct, 100);
    assert.equal(area.coveragePct, 50);
    assert.equal(Object.hasOwn(area, "coverageWarning"), true);
    assert.match(html, /Incomplete reportability/i);
    assert.match(html, /50% evidence coverage/i);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("rebuilding a pinned report preserves its supplied completion time", () => {
  // Given
  const area = scoreArea(makeSpec(), makeJudgement(), [makeEvidence("secret")]);
  const finishedAt = "2026-08-16T00:02:00.000Z";

  // When
  const report = makeReport(area, finishedAt);

  // Then
  assert.equal(report.finishedAt, finishedAt);
});

test("HTML rendering rejects non-numeric persisted report fields", () => {
  // Given
  const area = scoreArea(makeSpec(), makeJudgement(), [makeEvidence("secret")]);
  const report = makeReport(area);
  Object.assign(report.areas[0].scenarios[0], {
    turns: '<img src=x onerror="globalThis.compromised=true">',
  });
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-report-numeric-schema-"));

  try {
    // When / Then
    assert.throws(
      () => writeHtmlReport(runDir, report),
      /scenarios\.0\.turns must be a finite number/i,
    );
    assert.equal(fs.existsSync(path.join(runDir, "report.html")), false);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("pending auto-partial criteria keep reportability explicitly provisional", () => {
  // Given
  const partialSpec: Spec = {
    area: "partial",
    title: "Partial",
    prefix: "PART",
    area_weight: 100,
    overview: "Automatic plus manual fixture.",
    scenarios: [],
    rubric: [
      {
        id: "PART-01",
        criterion: "Automatic and manual halves both complete.",
        weight: 1,
        type: "rule",
        testability: "auto-partial",
        pass_criteria: "Automatic evidence passes.",
        manual_instructions: "Verify the external half.",
      },
    ],
  };
  const area = scoreArea(
    partialSpec,
    {
      area: "partial",
      items: [
        {
          id: "PART-01",
          verdict: "pass",
          confidence: "high",
          reasoning: "Automatic half passed.",
          evidence_refs: ["obs: automatic evidence passed"],
        },
      ],
      defects: [],
      area_notes: "Manual half remains pending.",
    },
    [],
  );
  const report = buildReport({
    targetUrl: "https://submission.example.test",
    startedAt: "2026-08-16T00:00:00.000Z",
    finishedAt: "2026-08-16T00:01:00.000Z",
    models: { agent: "test", judge: "test" },
    areas: [area],
  });
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-partial-report-"));

  try {
    // When
    writeHtmlReport(runDir, report);
    const html = fs.readFileSync(path.join(runDir, "report.html"), "utf8");

    // Then
    assert.equal(area.coveragePct, 100);
    assert.equal(area.reportableCoveragePct, 0);
    assert.equal(report.overallCoveragePct, 100);
    assert.equal(report.overallReportableCoveragePct, 0);
    assert.match(html, /Provisional overall/i);
    assert.doesNotMatch(html, />Overall: 100%</i);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
