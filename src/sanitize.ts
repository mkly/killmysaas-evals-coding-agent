import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  hardenArtifactTree,
  inspectArtifactTree,
  writeOwnerOnlyFile,
} from "./artifacts.js";
import {
  currentEvaluatorFingerprint,
  readPinnedEvaluator,
} from "./evaluator.js";
import {
  assertExpectedChanges,
  assertNoSensitiveData,
  copyPrivateTree,
  digest,
  fileHashes,
  sanitizeRunFiles,
  treeDigest,
} from "./sanitize-files.js";
import {
  snapshotRunSemantics,
  stableJson,
  type RunSemanticSnapshot,
} from "./run-semantics.js";
import type { EvaluatorFingerprint } from "./types.js";

export { snapshotRunSemantics } from "./run-semantics.js";

export interface SanitizeLegacyRunOptions {
  readonly runDir: string;
  readonly backupDir?: string;
  readonly sensitiveValues: readonly string[];
}

export interface SanitationReceipt {
  readonly schemaVersion: 1;
  readonly operation: "sanitize";
  readonly sanitizedAt: string;
  readonly runPath: string;
  readonly backupPath: string;
  readonly repinned: false;
  readonly sourceEvaluator: EvaluatorFingerprint;
  readonly currentEvaluator: EvaluatorFingerprint;
  readonly sourceTreeDigest: string;
  readonly backupTreeDigest: string;
  readonly sanitizedTreeDigest: string;
  readonly semanticDigestBefore: string;
  readonly semanticDigestAfter: string;
  readonly scannedFileCount: number;
  readonly redactedFileCount: number;
  readonly hardenedDirectoryCount: number;
  readonly hardenedFileCount: number;
}

function semanticDigest(snapshot: RunSemanticSnapshot): string {
  return digest(stableJson(snapshot));
}

function backupOutsideRun(runDir: string, backupDir: string): void {
  const relative = path.relative(runDir, backupDir);
  if (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  ) {
    throw new Error("Backup directory must be outside the run directory");
  }
}

function installStagingRun(
  runDir: string,
  stagingDir: string,
  transactionDir: string,
): void {
  const originalHold = path.join(transactionDir, "original");
  fs.renameSync(runDir, originalHold);
  try {
    fs.renameSync(stagingDir, runDir);
  } catch (error) {
    fs.renameSync(originalHold, runDir);
    throw error;
  }
  try {
    hardenArtifactTree(originalHold);
    fs.rmSync(originalHold, { recursive: true, force: true });
  } catch (error) {
    const failedInstall = path.join(transactionDir, "failed-sanitized");
    fs.renameSync(runDir, failedInstall);
    fs.renameSync(originalHold, runDir);
    fs.rmSync(failedInstall, { recursive: true, force: true });
    throw error;
  }
  fs.rmSync(transactionDir, { recursive: true, force: true });
}

export function sanitizeLegacyRun(
  options: SanitizeLegacyRunOptions,
): SanitationReceipt {
  const runDir = path.resolve(options.runDir);
  inspectArtifactTree(runDir);
  const sourceEvaluator = readPinnedEvaluator(runDir);
  const currentEvaluator = currentEvaluatorFingerprint(process.cwd(), [runDir]);
  const beforeHashes = fileHashes(runDir);
  const beforeSemanticDigest = semanticDigest(snapshotRunSemantics(runDir));
  const backupDir = path.resolve(
    options.backupDir ??
      `${runDir}.sanitize-backup-${new Date().toISOString().replace(/[:.]/g, "-")}`,
  );
  backupOutsideRun(runDir, backupDir);
  const transactionDir = path.join(
    path.dirname(runDir),
    `.sanitize-${randomUUID()}`,
  );
  const stagingDir = path.join(transactionDir, "staging");

  copyPrivateTree(runDir, backupDir);
  hardenArtifactTree(backupDir);
  const backupHashes = fileHashes(backupDir);
  if (treeDigest(backupHashes) !== treeDigest(beforeHashes)) {
    throw new Error("Backup verification failed before sanitation");
  }

  fs.mkdirSync(transactionDir, { mode: 0o700 });
  fs.chmodSync(transactionDir, 0o700);
  try {
    copyPrivateTree(runDir, stagingDir);
    sanitizeRunFiles(stagingDir, options.sensitiveValues);
    const hardened = hardenArtifactTree(stagingDir);
    assertNoSensitiveData(stagingDir, options.sensitiveValues);
    const afterSemanticDigest = semanticDigest(snapshotRunSemantics(stagingDir));
    if (beforeSemanticDigest !== afterSemanticDigest) {
      throw new Error("Sanitation changed score or judgement semantics");
    }
    if (
      stableJson(readPinnedEvaluator(stagingDir)) !== stableJson(sourceEvaluator)
    ) {
      throw new Error("Sanitation changed pinned evaluator provenance");
    }
    const afterHashes = fileHashes(stagingDir);
    const redactedFileCount = assertExpectedChanges(beforeHashes, afterHashes);
    const receipt: SanitationReceipt = {
      schemaVersion: 1,
      operation: "sanitize",
      sanitizedAt: new Date().toISOString(),
      runPath: runDir,
      backupPath: backupDir,
      repinned: false,
      sourceEvaluator,
      currentEvaluator,
      sourceTreeDigest: treeDigest(beforeHashes),
      backupTreeDigest: treeDigest(backupHashes),
      sanitizedTreeDigest: treeDigest(afterHashes),
      semanticDigestBefore: beforeSemanticDigest,
      semanticDigestAfter: afterSemanticDigest,
      scannedFileCount: Object.keys(beforeHashes).length,
      redactedFileCount,
      hardenedDirectoryCount: hardened.directories,
      hardenedFileCount: hardened.files,
    };
    writeOwnerOnlyFile(
      path.join(stagingDir, "sanitation-receipt.json"),
      JSON.stringify(receipt, null, 2),
    );
    hardenArtifactTree(stagingDir);
    installStagingRun(runDir, stagingDir, transactionDir);
    return receipt;
  } catch (error) {
    fs.rmSync(transactionDir, { recursive: true, force: true });
    throw error;
  }
}
