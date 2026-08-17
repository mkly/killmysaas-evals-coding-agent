import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pinEvaluatorTree } from "./evaluator.js";
import { loadSpecs } from "./specs.js";
import {
  buildReport,
  finalizeReport,
  scoreArea,
  writeManualChecklist,
} from "./report.js";
import type { Spec } from "./types.js";

const finishedAt = "2026-08-16T00:02:00.000Z";

const autoPartialSpec = (): Spec => ({
  area: "manual-integrity",
  title: "Manual integrity",
  prefix: "MAN",
  area_weight: 100,
  overview: "Manual replacement regression fixture.",
  scenarios: [],
  rubric: [
    {
      id: "MAN-01",
      criterion: "Automatic evidence plus manual proof.",
      weight: 3,
      type: "handoff",
      testability: "auto-partial",
      scenarios: [],
      pass_criteria: "Both halves pass.",
      manual_instructions: "Capture the external proof.",
    },
  ],
});

const reportFor = (spec: Spec) => {
  const area = scoreArea(
    spec,
    {
      area: spec.area,
      items: [
        {
          id: spec.rubric[0].id,
          verdict: "pass",
          confidence: "high",
          reasoning: "The automatic half passed.",
          evidence_refs: ["automatic"],
        },
      ],
      defects: [],
      area_notes: "Manual fixture.",
    },
    [],
  );
  return buildReport({
    targetUrl: "https://submission.example.test",
    startedAt: "2026-08-16T00:00:00.000Z",
    finishedAt,
    models: { agent: "test-agent", judge: "test-judge" },
    areas: [area],
  });
};

test("manual checklist states whole-criterion replacement and separates ABS-07 checks", () => {
  // Given
  const spec = loadSpecs().find((candidate) => candidate.area === "abstract-management");
  assert.ok(spec);
  const evidence = spec.scenarios.map((scenario) => ({
    scenarioId: scenario.id,
    scenarioName: scenario.name,
    outcome: "blocked" as const,
    summary: "Not run in the checklist fixture.",
    observations: [],
    transcript: [],
    screenshots: [],
    startedAt: "2026-08-16T00:00:00.000Z",
    finishedAt: "2026-08-16T00:00:00.000Z",
    turns: 0,
  }));
  const area = scoreArea(
    spec,
    { area: spec.area, items: [], defects: [], area_notes: "Checklist fixture." },
    evidence,
  );
  const report = buildReport({
    targetUrl: "https://submission.example.test",
    startedAt: "2026-08-16T00:00:00.000Z",
    finishedAt,
    models: { agent: "test-agent", judge: "test-judge" },
    areas: [area],
  });
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-checklist-"));

  try {
    // When
    writeManualChecklist(runDir, [spec], report);
    const checklist = fs.readFileSync(path.join(runDir, "manual-checklist.md"), "utf8");

    // Then
    assert.ok(spec.rubric.find((rubric) => rubric.id === "ABS-07")?.manual_instructions);
    assert.equal(
      spec.supplemental_manual_checks?.[0]?.id,
      "ABS-CROSS-REVIEWER-ISOLATION",
    );
    assert.match(checklist, /ABS-07/);
    assert.match(checklist, /ABS-CROSS-REVIEWER-ISOLATION/);
    const template = JSON.parse(
      fs.readFileSync(path.join(runDir, "manual-results.json"), "utf8"),
    );
    assert.deepEqual(template["ABS-07"].evidence_refs, []);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("manual evidence paths must remain inside the run and exist", () => {
  // Given
  const spec = autoPartialSpec();
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-manual-evidence-"));
  pinEvaluatorTree(runDir);
  fs.writeFileSync(path.join(runDir, "report.json"), JSON.stringify(reportFor(spec), null, 2));
  fs.writeFileSync(
    path.join(runDir, "manual-results.json"),
    JSON.stringify({
      "MAN-01": {
        verdict: "pass",
        notes: "Verified outside the browser.",
        evidence_refs: ["manual/missing-proof.txt"],
      },
    }),
  );

  try {
    // When / Then
    assert.throws(
      () => finalizeReport(runDir, [spec]),
      /manual\/missing-proof\.txt.*does not exist/i,
    );
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("manual verdict replaces the full criterion and retains artifact references", () => {
  // Given
  const spec = autoPartialSpec();
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-manual-replacement-"));
  pinEvaluatorTree(runDir);
  const proofDir = path.join(runDir, "manual");
  fs.mkdirSync(proofDir);
  fs.writeFileSync(path.join(proofDir, "manual-secret-proof.txt"), "verified\n");
  fs.writeFileSync(path.join(runDir, "report.json"), JSON.stringify(reportFor(spec), null, 2));
  fs.writeFileSync(
    path.join(runDir, "manual-results.json"),
    JSON.stringify({
      "MAN-01": {
        verdict: "pass",
        notes: "The external half passed with manual-secret.",
        evidence_refs: ["manual/manual-secret-proof.txt"],
      },
    }),
  );

  try {
    // When
    const finalized = finalizeReport(runDir, [spec], ["manual-secret"]);

    // Then
    assert.equal(finalized.areas[0].pct, 100);
    assert.equal(finalized.areas[0].items[0].verdict, "pass");
    const evidenceRef = finalized.areas[0].items[0].evidence_refs[0];
    assert.match(evidenceRef, /^manual-evidence\/man-01-\d{3}\.txt$/);
    assert.equal(fs.existsSync(path.join(runDir, evidenceRef)), true);
    assert.equal(JSON.stringify(finalized).includes("manual-secret"), false);
    assert.equal(
      fs.readFileSync(path.join(runDir, "manual-results.json"), "utf8")
        .includes("manual-secret"),
      false,
    );
    assert.equal(finalized.manualPending, 0);
    assert.equal(finalized.manualVerificationComplete, true);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("duplicate manual references share one migrated private artifact", () => {
  // Given
  const spec = autoPartialSpec();
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-manual-duplicate-"));
  pinEvaluatorTree(runDir);
  const proofDir = path.join(runDir, "manual");
  fs.mkdirSync(proofDir);
  const source = path.join(proofDir, "duplicate-secret-proof.txt");
  fs.writeFileSync(source, "verified\n");
  fs.writeFileSync(path.join(runDir, "report.json"), JSON.stringify(reportFor(spec), null, 2));
  fs.writeFileSync(
    path.join(runDir, "manual-results.json"),
    JSON.stringify({
      "MAN-01": {
        verdict: "pass",
        notes: "Shared artifact.",
        evidence_refs: [
          "manual/duplicate-secret-proof.txt",
          "manual/duplicate-secret-proof.txt",
        ],
      },
    }),
  );

  try {
    // When
    const finalized = finalizeReport(runDir, [spec], ["duplicate-secret"]);
    const refs = finalized.areas[0].items[0].evidence_refs;

    // Then
    assert.equal(refs.length, 2);
    assert.equal(refs[0], refs[1]);
    assert.equal(fs.existsSync(path.join(runDir, refs[0])), true);
    assert.equal(fs.existsSync(source), false);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("unknown manual entries are ignored before evidence planning", () => {
  // Given
  const spec = autoPartialSpec();
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-manual-atomic-"));
  pinEvaluatorTree(runDir);
  const proofDir = path.join(runDir, "manual");
  fs.mkdirSync(proofDir);
  const source = path.join(proofDir, "atomic-secret-proof.txt");
  fs.writeFileSync(source, "verified\n");
  fs.writeFileSync(path.join(runDir, "report.json"), JSON.stringify(reportFor(spec), null, 2));
  const manualPath = path.join(runDir, "manual-results.json");
  const originalManual = JSON.stringify({
    "MAN-01": {
      verdict: "pass",
      notes: "Valid first entry.",
      evidence_refs: ["manual/atomic-secret-proof.txt"],
    },
    "UNKNOWN-02": {
      verdict: "pass",
      notes: "Invalid later entry.",
      evidence_refs: ["manual/missing-proof.txt"],
    },
  });
  fs.writeFileSync(manualPath, originalManual);

  try {
    // When / Then
    const finalized = finalizeReport(runDir, [spec], ["atomic-secret"]);
    assert.equal(finalized.manualPending, 0);
    assert.equal(fs.existsSync(source), false);
    assert.equal(
      fs.readFileSync(manualPath, "utf8").includes("UNKNOWN-02"),
      false,
    );
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("valid pending evidence failures leave the entire source run unchanged", () => {
  // Given
  const spec = autoPartialSpec();
  spec.rubric.push({
    id: "MAN-02",
    criterion: "Second manual criterion.",
    weight: 1,
    type: "side-effect",
    testability: "manual",
    pass_criteria: "Second proof exists.",
    manual_instructions: "Attach second proof.",
  });
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-manual-valid-fail-"));
  pinEvaluatorTree(runDir);
  const proofDir = path.join(runDir, "manual");
  fs.mkdirSync(proofDir);
  const source = path.join(proofDir, "atomic-secret-proof.txt");
  fs.writeFileSync(source, "verified\n");
  const reportPath = path.join(runDir, "report.json");
  fs.writeFileSync(reportPath, JSON.stringify(reportFor(spec), null, 2));
  const manualPath = path.join(runDir, "manual-results.json");
  const originalManual = JSON.stringify({
    "MAN-01": {
      verdict: "pass",
      notes: "Valid first entry.",
      evidence_refs: ["manual/atomic-secret-proof.txt"],
    },
    "MAN-02": {
      verdict: "pass",
      notes: "Missing second proof.",
      evidence_refs: ["manual/missing-proof.txt"],
    },
  });
  fs.writeFileSync(manualPath, originalManual);
  const originalReport = fs.readFileSync(reportPath, "utf8");

  try {
    // When / Then
    assert.throws(
      () => finalizeReport(runDir, [spec], ["atomic-secret"]),
      /MAN-02 evidence path "manual\/missing-proof\.txt" does not exist/i,
    );
    assert.equal(fs.existsSync(source), true);
    assert.equal(fs.existsSync(path.join(runDir, "manual-evidence")), false);
    assert.equal(fs.readFileSync(manualPath, "utf8"), originalManual);
    assert.equal(fs.readFileSync(reportPath, "utf8"), originalReport);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("late report failure rolls back staged evidence and manual results", () => {
  // Given
  const spec = autoPartialSpec();
  spec.scenarios.push({
    id: "MAN-S1",
    name: "Late failure fixture",
    persona: "organizer",
    steps: "Load persisted evidence.",
  });
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-finalize-rollback-"));
  pinEvaluatorTree(runDir);
  const proofDir = path.join(runDir, "manual");
  fs.mkdirSync(proofDir);
  const source = path.join(proofDir, "rollback-secret-proof.txt");
  fs.writeFileSync(source, "verified\n");
  const report = reportFor(spec);
  const scenarioDir = path.join(runDir, "MAN-S1");
  fs.mkdirSync(scenarioDir);
  const evidencePath = path.join(scenarioDir, "evidence.json");
  const originalEvidence = JSON.stringify({
    scenarioId: "MAN-S1",
    scenarioName: "Injected late failure",
    outcome: "completed",
    summary: "Late validation fixture.",
    observations: [],
    transcript: [],
    screenshots: [],
    startedAt: "2026-08-16T00:00:00.000Z",
    finishedAt: "2026-08-16T00:01:00.000Z",
    turns: '<img src=x onerror="globalThis.compromised=true">',
  });
  fs.writeFileSync(evidencePath, originalEvidence);
  const reportPath = path.join(runDir, "report.json");
  const originalReport = JSON.stringify(report, null, 2);
  fs.writeFileSync(reportPath, originalReport);
  const manualPath = path.join(runDir, "manual-results.json");
  const originalManual = JSON.stringify({
    "MAN-01": {
      verdict: "pass",
      notes: "Valid proof before late failure.",
      evidence_refs: ["manual/rollback-secret-proof.txt"],
    },
  });
  fs.writeFileSync(manualPath, originalManual);

  try {
    // When / Then
    assert.throws(
      () => finalizeReport(runDir, [spec], ["rollback-secret"]),
      /turns must be a finite number/i,
    );
    assert.equal(fs.existsSync(source), true);
    assert.equal(fs.existsSync(path.join(runDir, "manual-evidence")), false);
    assert.equal(fs.readFileSync(manualPath, "utf8"), originalManual);
    assert.equal(fs.readFileSync(reportPath, "utf8"), originalReport);
    assert.equal(fs.readFileSync(evidencePath, "utf8"), originalEvidence);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("manual evidence symlinks cannot escape the run directory", () => {
  // Given
  const spec = autoPartialSpec();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-manual-symlink-"));
  const runDir = path.join(tempRoot, "run");
  fs.mkdirSync(runDir);
  pinEvaluatorTree(runDir);
  fs.writeFileSync(path.join(tempRoot, "outside-proof.txt"), "outside\n");
  fs.symlinkSync(path.join(tempRoot, "outside-proof.txt"), path.join(runDir, "proof-link.txt"));
  fs.writeFileSync(path.join(runDir, "report.json"), JSON.stringify(reportFor(spec), null, 2));
  fs.writeFileSync(
    path.join(runDir, "manual-results.json"),
    JSON.stringify({
      "MAN-01": {
        verdict: "pass",
        notes: "Attempted symlink escape.",
        evidence_refs: ["proof-link.txt"],
      },
    }),
  );

  try {
    // When / Then
    assert.throws(
      () => finalizeReport(runDir, [spec]),
      /(?:symbolic link.*proof-link\.txt|proof-link\.txt.*resolves outside the run directory)/i,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("invalid manual results are preserved instead of regenerated", () => {
  // Given
  const spec = autoPartialSpec();
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-manual-preserve-"));
  const invalid = JSON.stringify({
    "MAN-01": {
      verdict: "pass",
      notes: "Keep this operator entry.",
      evidence_refs: [],
      unexpected: true,
    },
  });
  fs.writeFileSync(path.join(runDir, "manual-results.json"), invalid);

  try {
    // When / Then
    assert.throws(
      () => writeManualChecklist(runDir, [spec], reportFor(spec)),
      /does not match the manual results schema and was preserved/i,
    );
    assert.equal(fs.readFileSync(path.join(runDir, "manual-results.json"), "utf8"), invalid);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
