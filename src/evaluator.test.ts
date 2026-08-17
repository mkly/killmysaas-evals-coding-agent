import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareRunDir } from "./artifacts.js";
import {
  assertPinnedEvaluatorTree,
  currentEvaluatorFingerprint,
  pinEvaluatorTree,
} from "./evaluator.js";

const mode = (filePath: string): number => fs.statSync(filePath).mode & 0o777;

test("custom in-repository run directories do not fingerprint their own manifest", () => {
  // Given
  const runDir = fs.mkdtempSync(path.join(process.cwd(), ".sbek-custom-run-"));

  try {
    // When
    const pinned = pinEvaluatorTree(runDir);
    const verified = assertPinnedEvaluatorTree(runDir, "score");

    // Then
    assert.equal(verified.treeHash, pinned.treeHash);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("non-git fallback fingerprints change when evaluator files change", () => {
  // Given
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-fallback-fingerprint-"));
  fs.mkdirSync(path.join(root, "src"));
  const evaluatorFile = path.join(root, "src", "evaluator.ts");
  fs.writeFileSync(evaluatorFile, "export const value = 'one';\n");
  const before = currentEvaluatorFingerprint(root);

  try {
    // When
    fs.writeFileSync(evaluatorFile, "export const value = 'two';\n");
    const after = currentEvaluatorFingerprint(root);

    // Then
    assert.equal(before.sha, null);
    assert.equal(after.sha, null);
    assert.notEqual(after.treeHash, before.treeHash);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("non-run directories are rejected without chmodding their contents", () => {
  // Given
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-non-run-"));
  const unrelated = path.join(dir, "unrelated.txt");
  fs.writeFileSync(unrelated, "keep\n", { mode: 0o644 });
  fs.chmodSync(dir, 0o755);

  try {
    // When / Then
    assert.throws(() => prepareRunDir(dir), /Refusing non-run directory/);
    assert.equal(mode(dir), 0o755);
    assert.equal(mode(unrelated), 0o644);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unpinned runs fail closed", () => {
  // Given
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-unpinned-run-"));

  try {
    // When / Then
    assert.throws(
      () => assertPinnedEvaluatorTree(runDir, "rescore"),
      /is not pinned to an evaluator tree/i,
    );
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("manifest metadata cannot spoof the current evaluator revision", () => {
  // Given
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-manifest-provenance-"));
  const original = {
    sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    dirty: false,
    treeHash: "same-tree",
  };
  const current = {
    sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    dirty: true,
    treeHash: "same-tree",
  };
  pinEvaluatorTree(runDir, original);
  const manifestPath = path.join(runDir, "manifest.json");
  const tampered = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  tampered.schemaVersion = 99;
  fs.writeFileSync(manifestPath, JSON.stringify(tampered, null, 2));

  try {
    // When
    const pinned = pinEvaluatorTree(runDir, current);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

    // Then
    assert.deepEqual(pinned, current);
    assert.deepEqual(manifest.evaluator, current);
    assert.equal(manifest.schemaVersion, 2);
    assert.throws(
      () => assertPinnedEvaluatorTree(runDir, "rescore", original),
      /evaluator drift/i,
    );
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
