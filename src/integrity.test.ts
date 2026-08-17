import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { hardenArtifactTree, writeOwnerOnlyFile } from "./artifacts.js";
import {
  authStatePath,
  prepareAuthDirectory,
  requireAuthPersona,
} from "./auth.js";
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

test("config and artifact paths reject symlink ancestors", () => {
  // Given
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-path-ancestor-"));
  const outside = path.join(tempRoot, "outside");
  const link = path.join(tempRoot, "linked");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, link);
  const configPath = path.join(outside, "evalconfig.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({ url: "https://submission.example.test" }),
    { mode: 0o644 },
  );

  try {
    // When / Then
    assert.throws(
      () =>
        loadConfig({
          command: "score",
          flags: { config: path.join(link, "evalconfig.json") },
        }),
      /symbolic link component/i,
    );
    assert.equal(mode(configPath), 0o644);
    assert.throws(
      () => writeOwnerOnlyFile(path.join(link, "artifact.json"), "{}"),
      /symbolic link component/i,
    );
    assert.equal(fs.existsSync(path.join(outside, "artifact.json")), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("persona filenames use the documented safe allowlist", () => {
  assert.equal(requireAuthPersona("organizer"), "organizer");
  assert.equal(requireAuthPersona("speaker2"), "speaker2");
  assert.throws(() => requireAuthPersona("../organizer"), /unsafe persona/i);
  assert.throws(() => requireAuthPersona("scheduler"), /unknown persona/i);
  assert.match(
    authStatePath("reviewer", "https://submission.example.test"),
    /submission\.example\.test\.reviewer\.json$/,
  );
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
      /Refusing (?:to write evaluator artifacts through|symbolic link component)/,
    );
    assert.equal(fs.readFileSync(outside, "utf8"), "do not overwrite\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy artifact hardening is recursive and symlink-safe", () => {
  // Given
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-tree-hardening-"));
  const runDir = path.join(tempRoot, "run");
  const nestedDir = path.join(runDir, "SAFE-S1", "screenshots");
  const artifact = path.join(nestedDir, "proof.jpg");
  fs.mkdirSync(nestedDir, { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(runDir, "manifest.json"), "{}", { mode: 0o644 });
  fs.writeFileSync(artifact, "proof", { mode: 0o644 });
  fs.chmodSync(runDir, 0o755);
  fs.chmodSync(path.join(runDir, "SAFE-S1"), 0o755);
  fs.chmodSync(nestedDir, 0o755);

  try {
    // When
    hardenArtifactTree(runDir);

    // Then
    assert.equal(mode(runDir), 0o700);
    assert.equal(mode(path.join(runDir, "SAFE-S1")), 0o700);
    assert.equal(mode(nestedDir), 0o700);
    assert.equal(mode(path.join(runDir, "manifest.json")), 0o600);
    assert.equal(mode(artifact), 0o600);

    const outside = path.join(tempRoot, "outside.txt");
    fs.writeFileSync(outside, "outside", { mode: 0o644 });
    fs.symlinkSync(outside, path.join(nestedDir, "unsafe-link"));
    fs.chmodSync(runDir, 0o755);
    fs.chmodSync(artifact, 0o644);
    assert.throws(() => hardenArtifactTree(runDir), /symbolic link/i);
    assert.equal(mode(runDir), 0o755);
    assert.equal(mode(artifact), 0o644);
    assert.equal(mode(outside), 0o644);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("judge brief verifies evaluator provenance before touching evidence", () => {
  // Given
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-judge-provenance-"));
  const runDir = path.join(tempRoot, "run");
  const scenarioDir = path.join(runDir, "CFP-S1");
  fs.mkdirSync(scenarioDir, { recursive: true });
  const configPath = path.join(tempRoot, "evalconfig.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({ url: "https://submission.example.test" }),
    { mode: 0o600 },
  );
  fs.writeFileSync(
    path.join(runDir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 2,
      evaluator: {
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        dirty: false,
        treeHash: "stale-tree",
      },
    }),
    { mode: 0o600 },
  );
  const evidenceFile = path.join(scenarioDir, "evidence.json");
  const persisted = JSON.stringify({
    scenarioId: "CFP-S1",
    scenarioName: "Submit a proposal",
    outcome: "completed",
    summary: "legacy-marker",
    observations: [],
    transcript: [],
    screenshots: [],
    startedAt: "2026-08-16T00:00:00.000Z",
    finishedAt: "2026-08-16T00:01:00.000Z",
    turns: 1,
  });
  fs.writeFileSync(evidenceFile, persisted, { mode: 0o644 });
  fs.chmodSync(evidenceFile, 0o644);

  try {
    // When
    const result = spawnSync(
      "pnpm",
      [
        "--silent",
        "exec",
        "tsx",
        "src/cli.ts",
        "judge-brief",
        "--area",
        "call-for-papers",
        "--run",
        runDir,
        "--config",
        configPath,
      ],
      { cwd: process.cwd(), encoding: "utf8" },
    );

    // Then
    assert.equal(result.status, 1);
    assert.match(`${result.stdout}\n${result.stderr}`, /evaluator drift/i);
    assert.equal(fs.readFileSync(evidenceFile, "utf8"), persisted);
    assert.equal(mode(evidenceFile), 0o644);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
