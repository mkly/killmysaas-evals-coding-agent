import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureOwnerOnlyDir, writeOwnerOnlyFile } from "./artifacts.js";
import { pinEvaluatorTree } from "./evaluator.js";
import { buildReport, scoreArea } from "./report.js";
import { loadSpecs } from "./specs.js";
import type { RunReport } from "./types.js";

test("rescore restores ABS-14 from the persisted judgement correction", () => {
  // Given
  const spec = loadSpecs().find((candidate) => candidate.area === "abstract-management");
  assert.ok(spec);
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-abs14-rescore-"));
  pinEvaluatorTree(runDir);
  const area = scoreArea(
    spec,
    { area: spec.area, items: [], defects: [], area_notes: "Legacy report fixture." },
    [],
  );
  const report = buildReport({
    targetUrl: "https://submission.example.test",
    startedAt: "2026-08-16T00:00:00.000Z",
    finishedAt: "2026-08-16T00:01:00.000Z",
    models: { agent: "test-agent", judge: "test-judge" },
    areas: [area],
  });
  const legacyReport = {
    ...report,
    areas: report.areas.map((candidate) => ({
      ...candidate,
      items:
        candidate.area === spec.area
          ? [
              {
                id: "ABS-14",
                verdict: "not_applicable",
                confidence: "high",
                reasoning: "Legacy operator override.",
                evidence_refs: ["manual"],
              },
            ]
          : candidate.items,
    })),
  };
  writeOwnerOnlyFile(path.join(runDir, "report.json"), JSON.stringify(legacyReport, null, 2));
  const judgementDir = path.join(runDir, "judgements");
  ensureOwnerOnlyDir(judgementDir);
  const screenshotPath = path.join(
    runDir,
    "ABS-S3",
    "screenshots",
    "004-result.jpg",
  );
  fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
  fs.writeFileSync(screenshotPath, "persisted evidence");
  writeOwnerOnlyFile(
    path.join(judgementDir, "abstract-management.json"),
    JSON.stringify({
      items: [
        {
          id: "ABS-14",
          verdict: "fail",
          confidence: "high",
          reasoning: "Operator correction from persisted run judgement.",
          evidence_refs: ["ABS-S3/screenshots/004-result.jpg"],
        },
      ],
      defects: [],
      area_notes: "Corrected after evidence review.",
    }),
  );
  const configPath = path.join(runDir, "evalconfig.json");
  writeOwnerOnlyFile(
    configPath,
    JSON.stringify({ url: "https://submission.example.test" }),
  );

  try {
    // When
    const result = spawnSync(
      "pnpm",
      [
        "run",
        "sbek",
        "--",
        "rescore",
        "--run",
        runDir,
        "--config",
        configPath,
      ],
      { cwd: process.cwd(), encoding: "utf8" },
    );

    // Then
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const rescored: RunReport = JSON.parse(
      fs.readFileSync(path.join(runDir, "report.json"), "utf8"),
    );
    const corrected = rescored.areas[0].items.find((item) => item.id === "ABS-14");
    assert.equal(corrected?.verdict, "fail");
    assert.match(corrected?.reasoning ?? "", /Operator correction from persisted run judgement/);
    assert.equal(JSON.stringify(rescored).includes("not_applicable"), false);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
