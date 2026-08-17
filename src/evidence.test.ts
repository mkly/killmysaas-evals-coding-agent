import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  loadAreaEvidence,
  resolveScreenshotPath,
  selectScreenshots,
  writeAreaJudgement,
} from "./evidence.js";
import type { ScenarioEvidence, Spec } from "./types.js";

const evidenceWith = (screenshotPath: string): ScenarioEvidence => ({
  scenarioId: "SAFE-S1",
  scenarioName: "Screenshot containment",
  outcome: "completed",
  summary: "Screenshot fixture.",
  observations: [],
  transcript: [],
  screenshots: [{ path: screenshotPath, label: "proof", turn: 1 }],
  startedAt: "2026-08-16T00:00:00.000Z",
  finishedAt: "2026-08-16T00:01:00.000Z",
  turns: 1,
});

test("screenshot selection rejects traversal and symlink escape", () => {
  // Given
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-screenshot-path-"));
  const runDir = path.join(tempRoot, "run");
  const screenshotDir = path.join(runDir, "SAFE-S1", "screenshots");
  fs.mkdirSync(screenshotDir, { recursive: true });
  const outside = path.join(tempRoot, "outside.jpg");
  fs.writeFileSync(outside, "outside");
  fs.symlinkSync(outside, path.join(screenshotDir, "link.jpg"));
  fs.writeFileSync(path.join(screenshotDir, "inside.jpg"), "inside");

  try {
    // When / Then
    assert.equal(resolveScreenshotPath(runDir, "SAFE-S1", "../../outside.jpg"), null);
    assert.equal(resolveScreenshotPath(runDir, "SAFE-S1", "screenshots/link.jpg"), null);
    assert.equal(selectScreenshots([evidenceWith("../../outside.jpg")], runDir).length, 0);
    assert.equal(
      selectScreenshots([evidenceWith("screenshots/link.jpg")], runDir).length,
      0,
    );
    const selected = selectScreenshots(
      [evidenceWith("screenshots/inside.jpg")],
      runDir,
    );
    assert.equal(selected.length, 1);
    assert.equal(selected[0].label, "SAFE-S1/screenshots/inside.jpg");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("loading legacy evidence rewrites known secrets out of the run bundle", () => {
  // Given
  const secret = "a b/c";
  const encodedSecret = "a+b%2fc";
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-legacy-evidence-"));
  const scenarioDir = path.join(runDir, "SAFE-S1");
  fs.mkdirSync(scenarioDir);
  const screenshotDir = path.join(scenarioDir, "screenshots");
  fs.mkdirSync(screenshotDir);
  const legacyScreenshot = path.join(screenshotDir, `${encodedSecret}.jpg`);
  fs.writeFileSync(legacyScreenshot, "legacy screenshot");
  const evidence = evidenceWith(`screenshots/${encodedSecret}.jpg`);
  evidence.summary = `Legacy summary repeated ${secret}.`;
  evidence.transcript = [
    {
      turn: 1,
      kind: "tool_call",
      tool: "fill",
      detail: `{"ref":"e1","text":"${secret}"}`,
    },
  ];
  const evidencePath = path.join(scenarioDir, "evidence.json");
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), { mode: 0o644 });
  const spec: Spec = {
    area: "safe",
    title: "Safe",
    prefix: "SAFE",
    area_weight: 100,
    overview: "Legacy evidence fixture.",
    scenarios: [
      {
        id: "SAFE-S1",
        name: "Screenshot containment",
        persona: "organizer",
        steps: "Load the evidence.",
      },
    ],
    rubric: [],
  };

  try {
    // When
    const loaded = loadAreaEvidence(runDir, spec, [secret]);
    const persisted = fs.readFileSync(evidencePath, "utf8");

    // Then
    assert.equal(JSON.stringify(loaded).includes(secret), false);
    assert.equal(JSON.stringify(loaded).includes(encodedSecret), false);
    assert.equal(persisted.includes(secret), false);
    assert.match(persisted, /\[REDACTED\]/);
    assert.equal(fs.statSync(evidencePath).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(legacyScreenshot), false);
    assert.match(loaded[0].screenshots[0].path, /^screenshots\/redacted-sensitive-\d{3}\.jpg$/);
    assert.equal(
      fs.existsSync(path.join(scenarioDir, loaded[0].screenshots[0].path)),
      true,
    );
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("API-area judgements persist owner-only without known secrets", () => {
  // Given
  const secret = "judge-secret-marker";
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-api-judgement-"));
  const screenshot = path.join(runDir, "INT-S1", "screenshots", "proof.jpg");
  fs.mkdirSync(path.dirname(screenshot), { recursive: true });
  fs.writeFileSync(screenshot, "proof");

  try {
    // When
    const judgement = writeAreaJudgement(
      runDir,
      {
        area: "integrity",
        items: [
          {
            id: "INT-01",
            verdict: "pass",
            confidence: "high",
            reasoning: `Passed after using ${secret}.`,
            evidence_refs: [
              "./INT-S1/screenshots/proof.jpg",
              "obs: the persisted proof was visible",
              "turn 4",
            ],
          },
        ],
        defects: [],
        area_notes: "Persist this API judgement.",
      },
      [secret],
    );
    const file = path.join(runDir, "judgements", "integrity.json");
    const persisted = fs.readFileSync(file, "utf8");

    // Then
    assert.equal(JSON.stringify(judgement).includes(secret), false);
    assert.equal(persisted.includes(secret), false);
    assert.deepEqual(judgement.items[0].evidence_refs, [
      "INT-S1/screenshots/proof.jpg",
      "obs: the persisted proof was visible",
      "turn 4",
    ]);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("automatic evidence references reject unsafe or missing artifacts", () => {
  // Given
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-judgement-ref-"));
  const runDir = path.join(tempRoot, "run");
  const screenshotDir = path.join(runDir, "SAFE-S1", "screenshots");
  fs.mkdirSync(screenshotDir, { recursive: true });
  const outside = path.join(tempRoot, "outside.jpg");
  fs.writeFileSync(outside, "outside");
  fs.symlinkSync(outside, path.join(screenshotDir, "link.jpg"));
  const unsafeRefs = [
    outside,
    "../outside.jpg",
    "SAFE-S1/screenshots/missing.jpg",
    "SAFE-S1/screenshots/link.jpg",
  ];

  try {
    for (const evidenceRef of unsafeRefs) {
      assert.throws(
        () =>
          writeAreaJudgement(runDir, {
            area: "safe",
            items: [
              {
                id: "SAFE-01",
                verdict: "pass",
                confidence: "high",
                reasoning: "Unsafe reference fixture.",
                evidence_refs: [evidenceRef],
              },
            ],
            defects: [],
            area_notes: "Unsafe reference fixture.",
          }),
        /evidence reference/i,
      );
    }
    assert.equal(
      fs.existsSync(path.join(runDir, "judgements", "safe.json")),
      false,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
