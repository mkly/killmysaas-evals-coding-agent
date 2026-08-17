import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  inspectArtifactTree,
  resolveContainedRunFile,
  writeOwnerOnlyFile,
} from "./artifacts.js";
import {
  sanitizeScenarioEvidenceFile,
  writeAreaJudgement,
} from "./evidence.js";
import { JudgementSchema } from "./judgement.js";
import {
  redactJsonValue,
  redactKnownValues,
  sensitiveValueVariants,
} from "./redaction.js";
import { sanitizeManualResultsFile } from "./report.js";
import { stableJson } from "./run-semantics.js";

const TEXT_EXTENSIONS = new Set([".html", ".log", ".md", ".txt"]);
const MUTABLE_EXTENSIONS = new Set([".html", ".json", ".log", ".md", ".txt"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function fileHashes(rootDir: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const file of inspectArtifactTree(rootDir).files) {
    const relative = path.relative(rootDir, file).split(path.sep).join("/");
    hashes[relative] = digest(fs.readFileSync(file));
  }
  return hashes;
}

export function treeDigest(
  hashes: Readonly<Record<string, string>>,
): string {
  return digest(stableJson(hashes));
}

export function copyPrivateTree(source: string, destination: string): void {
  if (fs.existsSync(destination)) {
    throw new Error(`Backup or staging path already exists: ${destination}`);
  }
  fs.mkdirSync(destination, { mode: 0o700 });
  fs.chmodSync(destination, 0o700);
  for (const child of fs.readdirSync(source)) {
    fs.cpSync(path.join(source, child), path.join(destination, child), {
      recursive: true,
      preserveTimestamps: true,
    });
  }
}

function sanitizeJsonFiles(
  runDir: string,
  sensitiveValues: readonly string[],
): void {
  for (const file of inspectArtifactTree(runDir).files) {
    if (path.extname(file).toLowerCase() !== ".json") continue;
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    const redacted = redactJsonValue(parsed, sensitiveValues);
    if (stableJson(parsed) !== stableJson(redacted)) {
      writeOwnerOnlyFile(file, JSON.stringify(redacted, null, 2));
    }
  }
}

function sanitizeJudgements(
  runDir: string,
  sensitiveValues: readonly string[],
  pathMigrations: ReadonlyMap<string, string>,
): void {
  const judgementDir = path.join(runDir, "judgements");
  if (!fs.existsSync(judgementDir)) return;
  for (const file of fs.readdirSync(judgementDir).sort()) {
    if (!file.endsWith(".json")) continue;
    const area = path.basename(file, ".json");
    const judgementPath = path.join(judgementDir, file);
    const parsed = JudgementSchema.safeParse(
      JSON.parse(fs.readFileSync(judgementPath, "utf8")),
    );
    if (!parsed.success) {
      throw new Error(
        `${judgementPath} does not match the judgement schema:\n${parsed.error.issues
          .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
          .join("\n")}`,
      );
    }
    writeAreaJudgement(
      runDir,
      {
        area,
        ...parsed.data,
        items: parsed.data.items.map((item) => ({
          ...item,
          evidence_refs: item.evidence_refs.map((reference) => {
            const normalized = reference.replace(/^\.\//, "");
            return pathMigrations.get(normalized) ?? reference;
          }),
        })),
      },
      sensitiveValues,
    );
  }
}

function sanitizeScenarioEvidenceFiles(
  runDir: string,
  sensitiveValues: readonly string[],
): ReadonlyMap<string, string> {
  const migrations = new Map<string, string>();
  for (const file of inspectArtifactTree(runDir).files) {
    if (path.basename(file) !== "evidence.json") continue;
    for (const migration of sanitizeScenarioEvidenceFile(
      runDir,
      file,
      sensitiveValues,
    )) {
      migrations.set(migration.from, migration.to);
    }
  }
  return migrations;
}

function sanitizeTextFiles(
  runDir: string,
  sensitiveValues: readonly string[],
): void {
  for (const file of inspectArtifactTree(runDir).files) {
    if (!TEXT_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
    const content = fs.readFileSync(file, "utf8");
    const redacted = redactKnownValues(content, sensitiveValues);
    if (redacted !== content) writeOwnerOnlyFile(file, redacted);
  }
}

function validateScenarioScreenshots(runDir: string): void {
  for (const file of inspectArtifactTree(runDir).files) {
    if (path.basename(file) !== "evidence.json") continue;
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      !isRecord(parsed) ||
      typeof parsed.scenarioId !== "string" ||
      !Array.isArray(parsed.screenshots)
    ) {
      throw new Error(`Invalid scenario evidence structure: ${file}`);
    }
    for (const screenshot of parsed.screenshots) {
      if (!isRecord(screenshot) || typeof screenshot.path !== "string") {
        throw new Error(`Invalid screenshot evidence path: ${file}`);
      }
      resolveContainedRunFile(
        path.join(runDir, parsed.scenarioId),
        screenshot.path,
        `Scenario ${parsed.scenarioId} screenshot`,
      );
    }
  }
}

export function sanitizeRunFiles(
  runDir: string,
  sensitiveValues: readonly string[],
): void {
  const pathMigrations = sanitizeScenarioEvidenceFiles(
    runDir,
    sensitiveValues,
  );
  sanitizeJudgements(runDir, sensitiveValues, pathMigrations);
  sanitizeManualResultsFile(runDir, sensitiveValues);
  sanitizeJsonFiles(runDir, sensitiveValues);
  sanitizeTextFiles(runDir, sensitiveValues);
  validateScenarioScreenshots(runDir);
}

export function assertNoSensitiveData(
  runDir: string,
  sensitiveValues: readonly string[],
): void {
  const variants = sensitiveValues.flatMap((value) =>
    sensitiveValueVariants(value).map((variant) => Buffer.from(variant)),
  );
  const rawValues = sensitiveValues.map((value) => Buffer.from(value));
  const inventory = inspectArtifactTree(runDir);
  for (const entry of [...inventory.directories, ...inventory.files]) {
    const relative = path.relative(runDir, entry);
    if (sensitiveValues.some((value) => relative.includes(value))) {
      throw new Error("Sensitive value remains in an artifact path");
    }
  }
  for (const file of inventory.files) {
    const content = fs.readFileSync(file);
    const extension = path.extname(file).toLowerCase();
    const candidates = MUTABLE_EXTENSIONS.has(extension) ? variants : rawValues;
    if (candidates.some((variant) => content.includes(variant))) {
      throw new Error(
        `Sensitive value remains after sanitation: ${path.relative(runDir, file)}`,
      );
    }
  }
}

export function assertExpectedChanges(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): number {
  const beforePaths = new Set(Object.keys(before));
  const afterPaths = new Set(Object.keys(after));
  const removed = [...beforePaths].filter((entry) => !afterPaths.has(entry));
  const added = [...afterPaths].filter((entry) => !beforePaths.has(entry));
  const removedDigests = removed.map((entry) => before[entry]).sort();
  const addedDigests = added.map((entry) => after[entry]).sort();
  if (stableJson(removedDigests) !== stableJson(addedDigests)) {
    throw new Error("Unexpected artifact path mutation during sanitation");
  }
  let changed = removed.length;
  for (const [relative, beforeDigest] of Object.entries(before)) {
    if (!afterPaths.has(relative)) continue;
    if (after[relative] === beforeDigest) continue;
    if (!MUTABLE_EXTENSIONS.has(path.extname(relative).toLowerCase())) {
      throw new Error(`Unexpected binary artifact mutation: ${relative}`);
    }
    changed += 1;
  }
  return changed;
}
