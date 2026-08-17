import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { writeOwnerOnlyFile } from "./artifacts.js";
import { prepareAuthDirectory } from "./auth.js";
import { loadConfig, newRunDir } from "./config.js";
import { buildReport, scoreArea, writeManualChecklist } from "./report.js";
import type { AreaJudgement, ScenarioEvidence, Spec } from "./types.js";

const mode = (filePath: string): number => fs.statSync(filePath).mode & 0o777;

const spec: Spec = {
  area: "permissions",
  title: "Permissions",
  prefix: "PERM",
  area_weight: 100,
  overview: "Permission regression fixture.",
  scenarios: [],
  rubric: [
    {
      id: "PERM-01",
      criterion: "Manual verification exists.",
      weight: 1,
      type: "side-effect",
      testability: "manual",
      pass_criteria: "The artifact is verified.",
      manual_instructions: "Capture an artifact.",
    },
  ],
};

const judgement: AreaJudgement = {
  area: spec.area,
  items: [],
  defects: [],
  area_notes: "Permission fixture.",
};

const evidence: ScenarioEvidence[] = [];

test("credential config is owner-only after loading", () => {
  // Given
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-config-mode-"));
  const configPath = path.join(dir, "evalconfig.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      url: "https://submission.example.test",
      credentials: { organizer: { email: "owner@example.test", password: "secret" } },
    }),
    { mode: 0o666 },
  );
  fs.chmodSync(configPath, 0o666);

  try {
    // When
    loadConfig({ command: "plan", flags: { config: configPath } });

    // Then
    assert.equal(mode(configPath), 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("submission URLs reject active non-http schemes", () => {
  // Given
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-config-url-"));
  const configPath = path.join(dir, "evalconfig.json");
  fs.writeFileSync(configPath, JSON.stringify({ url: "javascript:alert(1)" }), {
    mode: 0o600,
  });

  try {
    // When / Then
    assert.throws(
      () => loadConfig({ command: "plan", flags: { config: configPath } }),
      /Unsupported submission URL protocol: javascript:/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("production auth rejects a symlinked auth-state parent", () => {
  // Given
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-auth-dir-"));
  const outside = path.join(tempRoot, "outside");
  const authLink = path.join(tempRoot, ".auth");
  fs.mkdirSync(outside, { mode: 0o755 });
  fs.chmodSync(outside, 0o755);
  fs.symlinkSync(outside, authLink);

  try {
    // When / Then
    assert.throws(
      () => prepareAuthDirectory(authLink),
      /Refusing auth-state directory symlink/i,
    );
    assert.equal(mode(outside), 0o755);
    assert.deepEqual(fs.readdirSync(outside), []);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("generated run directories and manual artifacts are owner-only", () => {
  // Given
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-run-mode-"));
  const previousUmask = process.umask(0);

  try {
    // When
    const runDir = newRunDir(path.join(tempRoot, "runs"));
    const area = scoreArea(spec, judgement, evidence);
    const report = buildReport({
      targetUrl: "https://submission.example.test",
      startedAt: "2026-08-16T00:00:00.000Z",
      finishedAt: "2026-08-16T00:01:00.000Z",
      models: { agent: "test-agent", judge: "test-judge" },
      areas: [area],
    });
    writeManualChecklist(runDir, [spec], report);

    // Then
    assert.equal(mode(runDir), 0o700);
    assert.equal(mode(path.join(runDir, "manual-checklist.md")), 0o600);
    assert.equal(mode(path.join(runDir, "manual-results.json")), 0o600);
  } finally {
    process.umask(previousUmask);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("evaluator drift is recorded and blocks rescore", async () => {
  // Given
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-evaluator-drift-"));
  const evaluator = await import("./evaluator.js");
  evaluator.pinEvaluatorTree(runDir, {
    sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    dirty: false,
    treeHash: "tree-a",
  });

  try {
    // When / Then
    assert.throws(
      () =>
        evaluator.assertPinnedEvaluatorTree(
          runDir,
          "rescore",
          {
            sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            dirty: false,
            treeHash: "tree-b",
          },
        ),
      /evaluator drift/i,
    );
    const driftPath = path.join(runDir, "evaluator-drift.json");
    assert.equal(fs.existsSync(driftPath), true);
    assert.equal(mode(driftPath), 0o600);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("owner-only artifact writes reject symbolic-link targets", () => {
  // Given
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-artifact-symlink-"));
  const outside = path.join(dir, "outside.txt");
  const link = path.join(dir, "artifact-link.txt");
  fs.writeFileSync(outside, "do not overwrite\n");
  fs.symlinkSync(outside, link);

  try {
    // When / Then
    assert.throws(
      () => writeOwnerOnlyFile(link, "replacement\n"),
      /Refusing to write evaluator artifacts through symbolic link/,
    );
    assert.equal(fs.readFileSync(outside, "utf8"), "do not overwrite\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
