import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { writeOwnerOnlyFile } from "./artifacts.js";
import { loadConfig } from "./config.js";
import { pinEvaluatorTree } from "./evaluator.js";
import { sensitiveConfigValues } from "./redaction.js";
import { buildReport } from "./report.js";
import {
  sanitizeLegacyRun,
  snapshotRunSemantics,
} from "./sanitize.js";

const RETAINED_RUN_ID = "2026-08-16T14-15-59";

function retainedArtifacts(): { runDir: string; configPath: string } | null {
  const repositoryRoot = path.resolve(process.cwd(), "..", "..");
  const candidates = [
    process.env.SBEK_RETAINED_RUN,
    path.join(process.cwd(), "runs", RETAINED_RUN_ID),
    path.join(repositoryRoot, "runs", RETAINED_RUN_ID),
  ].filter((candidate): candidate is string => Boolean(candidate));
  const runDir = candidates.find((candidate) =>
    fs.existsSync(path.join(candidate, "manifest.json")),
  );
  const configCandidates = [
    process.env.SBEK_RETAINED_CONFIG,
    path.join(process.cwd(), "evalconfig.json"),
    path.join(repositoryRoot, "evalconfig.json"),
  ].filter((candidate): candidate is string => Boolean(candidate));
  const configPath = configCandidates.find((candidate) => fs.existsSync(candidate));
  return runDir && configPath ? { runDir, configPath } : null;
}

function treeSnapshot(
  rootDir: string,
  includeModes: boolean,
): Record<string, string> {
  const snapshot: Record<string, string> = {};
  const visit = (absolute: string, relative: string): void => {
    const stat = fs.lstatSync(absolute);
    const mode = includeModes ? `:${stat.mode & 0o777}` : "";
    if (stat.isSymbolicLink()) {
      snapshot[relative] = `link:${fs.readlinkSync(absolute)}${mode}`;
      return;
    }
    if (stat.isDirectory()) {
      snapshot[relative] = `dir${mode}`;
      for (const child of fs.readdirSync(absolute).sort()) {
        visit(path.join(absolute, child), relative ? `${relative}/${child}` : child);
      }
      return;
    }
    const digest = createHash("sha256").update(fs.readFileSync(absolute)).digest("hex");
    snapshot[relative] = `file:${digest}${mode}`;
  };
  visit(rootDir, "");
  return snapshot;
}

function assertPrivateTree(rootDir: string): void {
  const visit = (absolute: string): void => {
    const stat = fs.lstatSync(absolute);
    assert.equal(stat.isSymbolicLink(), false);
    assert.equal(stat.mode & 0o777, stat.isDirectory() ? 0o700 : 0o600);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(absolute)) {
        visit(path.join(absolute, child));
      }
    }
  };
  visit(rootDir);
}

function assertSecretsAbsent(rootDir: string, sensitiveValues: readonly string[]): void {
  const encoded = sensitiveValues.flatMap((value) => [
    Buffer.from(value),
    Buffer.from(encodeURI(value)),
    Buffer.from(encodeURIComponent(value)),
  ]);
  const visit = (absolute: string): void => {
    const stat = fs.lstatSync(absolute);
    assert.equal(stat.isSymbolicLink(), false);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(absolute)) visit(path.join(absolute, child));
      return;
    }
    const content = fs.readFileSync(absolute);
    for (const value of encoded) {
      assert.equal(content.includes(value), false);
    }
  };
  visit(rootDir);
}

const retained = retainedArtifacts();

test(
  "exact retained run sanitizes on a disposable copy without semantic drift",
  { skip: retained ? false : "retained run/config unavailable", timeout: 120_000 },
  () => {
    assert.ok(retained);
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-retained-sanitize-"));
    const runDir = path.join(tempRoot, "run");
    const backupDir = path.join(tempRoot, "backup");
    const config = loadConfig({
      command: "sanitize",
      flags: { config: retained.configPath },
    });
    const sensitiveValues = sensitiveConfigValues(config);
    const originalBefore = treeSnapshot(retained.runDir, true);
    fs.cpSync(retained.runDir, runDir, { recursive: true });
    const backupExpected = treeSnapshot(runDir, false);
    const manifestBefore = JSON.parse(
      fs.readFileSync(path.join(runDir, "manifest.json"), "utf8"),
    );
    const semanticsBefore = snapshotRunSemantics(runDir);

    try {
      const receipt = sanitizeLegacyRun({
        runDir,
        backupDir,
        sensitiveValues,
      });

      assert.deepEqual(snapshotRunSemantics(runDir), semanticsBefore);
      const manifestAfter = JSON.parse(
        fs.readFileSync(path.join(runDir, "manifest.json"), "utf8"),
      );
      assert.deepEqual(manifestAfter.evaluator, manifestBefore.evaluator);
      assert.deepEqual(treeSnapshot(backupDir, false), backupExpected);
      assert.deepEqual(treeSnapshot(retained.runDir, true), originalBefore);
      assert.equal(receipt.semanticDigestBefore, receipt.semanticDigestAfter);
      assert.equal(receipt.backupPath, backupDir);
      assert.equal(receipt.repinned, false);
      assert.ok(receipt.redactedFileCount > 0);
      assertPrivateTree(runDir);
      assertPrivateTree(backupDir);
      assertSecretsAbsent(runDir, sensitiveValues);
      assert.equal(
        fs.existsSync(path.join(runDir, "sanitation-receipt.json")),
        true,
      );
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test("sanitation migrates encoded screenshot filenames and judgement refs", () => {
  // Given
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-sanitize-path-"));
  const runDir = path.join(tempRoot, "run");
  const backupDir = path.join(tempRoot, "backup");
  const secretValue = "a b/c";
  const encodedName = "a+b%2fc.jpg";
  fs.mkdirSync(runDir);
  pinEvaluatorTree(runDir);
  const scenarioDir = path.join(runDir, "PATH-S1");
  const screenshotDir = path.join(scenarioDir, "screenshots");
  fs.mkdirSync(screenshotDir, { recursive: true });
  fs.writeFileSync(path.join(screenshotDir, encodedName), "image bytes");
  writeOwnerOnlyFile(
    path.join(scenarioDir, "evidence.json"),
    JSON.stringify({
      scenarioId: "PATH-S1",
      scenarioName: "Encoded path",
      outcome: "completed",
      summary: "Captured encoded path.",
      observations: [],
      transcript: [],
      screenshots: [
        { path: `screenshots/${encodedName}`, label: "proof", turn: 1 },
      ],
      startedAt: "2026-08-16T00:00:00.000Z",
      finishedAt: "2026-08-16T00:01:00.000Z",
      turns: 1,
    }),
  );
  fs.mkdirSync(path.join(runDir, "judgements"));
  writeOwnerOnlyFile(
    path.join(runDir, "judgements", "path.json"),
    JSON.stringify({
      items: [
        {
          id: "PATH-01",
          verdict: "pass",
          confidence: "high",
          reasoning: "Encoded screenshot proves the criterion.",
          evidence_refs: [`PATH-S1/screenshots/${encodedName}`],
        },
      ],
      defects: [],
      area_notes: "Encoded path fixture.",
    }),
  );
  writeOwnerOnlyFile(
    path.join(runDir, "report.json"),
    JSON.stringify(
      buildReport({
        targetUrl: "https://submission.example.test",
        startedAt: "2026-08-16T00:00:00.000Z",
        finishedAt: "2026-08-16T00:01:00.000Z",
        models: { agent: "test", judge: "test" },
        areas: [],
      }),
    ),
  );
  writeOwnerOnlyFile(path.join(runDir, "manual-results.json"), "{}");

  try {
    // When
    sanitizeLegacyRun({
      runDir,
      backupDir,
      sensitiveValues: [secretValue],
    });

    // Then
    const evidence = JSON.parse(
      fs.readFileSync(path.join(runDir, "PATH-S1", "evidence.json"), "utf8"),
    );
    const judgement = JSON.parse(
      fs.readFileSync(path.join(runDir, "judgements", "path.json"), "utf8"),
    );
    const migrated = `PATH-S1/${evidence.screenshots[0].path}`;
    assert.equal(migrated.includes(encodedName), false);
    assert.equal(judgement.items[0].evidence_refs[0], migrated);
    assert.equal(fs.existsSync(path.join(runDir, migrated)), true);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test(
  "legacy sanitation rejects symlinks before mutating the disposable run",
  { skip: retained ? false : "retained run/config unavailable", timeout: 120_000 },
  () => {
    assert.ok(retained);
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-retained-symlink-"));
    const runDir = path.join(tempRoot, "run");
    const backupDir = path.join(tempRoot, "backup");
    fs.cpSync(retained.runDir, runDir, { recursive: true });
    const outside = path.join(tempRoot, "outside.txt");
    fs.writeFileSync(outside, "outside");
    fs.symlinkSync(outside, path.join(runDir, "unsafe-link"));
    const before = treeSnapshot(runDir, true);
    const config = loadConfig({
      command: "sanitize",
      flags: { config: retained.configPath },
    });

    try {
      assert.throws(
        () =>
          sanitizeLegacyRun({
            runDir,
            backupDir,
            sensitiveValues: sensitiveConfigValues(config),
          }),
        /symbolic link/i,
      );
      assert.deepEqual(treeSnapshot(runDir, true), before);
      assert.equal(fs.existsSync(backupDir), false);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);
