import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  hardenArtifactTree,
  inspectArtifactTree,
  prepareRunDir,
  writeOwnerOnlyFile,
} from "./artifacts.js";
import type { EvaluatorFingerprint } from "./types.js";

const MANIFEST_FILE = "manifest.json";
const DRIFT_FILE = "evaluator-drift.json";
const PROVENANCE_PATHS = [
  "--",
  ".",
  ":(exclude)runs/**",
  ":(exclude).sbek-current-run",
  ":(exclude).auth/**",
  ":(exclude).gjc/**",
  ":(exclude).omo/**",
  ":(exclude)evidence/qa/**",
  ":(exclude).DS_Store",
] as const;
const FALLBACK_PATHS = [
  "src",
  "specs",
  "scripts",
  ".agents/skills",
  "package.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
  "AGENTS.md",
] as const;

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

function hashFile(
  hash: ReturnType<typeof createHash>,
  root: string,
  relativePath: string,
  excludedRoots: readonly string[],
): void {
  const absolutePath = path.join(root, relativePath);
  if (
    excludedRoots.some((excludedRoot) => {
      const relative = path.relative(excludedRoot, absolutePath);
      return (
        relative === "" ||
        (relative !== ".." &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative))
      );
    })
  ) {
    return;
  }
  const stat = fs.lstatSync(absolutePath);
  if (stat.isDirectory()) {
    for (const child of fs.readdirSync(absolutePath).sort()) {
      hashFile(hash, root, path.join(relativePath, child), excludedRoots);
    }
    return;
  }
  const kind = stat.isSymbolicLink() ? "link" : stat.mode & 0o111 ? "exec" : "file";
  const content = stat.isSymbolicLink()
    ? Buffer.from(fs.readlinkSync(absolutePath))
    : fs.readFileSync(absolutePath);
  hash.update(relativePath.split(path.sep).join("/"));
  hash.update("\0");
  hash.update(kind);
  hash.update("\0");
  hash.update(createHash("sha256").update(content).digest("hex"));
  hash.update("\0");
}

function fallbackFingerprint(
  root: string,
  excludedPaths: readonly string[],
): EvaluatorFingerprint {
  const hash = createHash("sha256");
  hash.update("sbek-evaluator-tree-fallback-v1\0");
  const excludedRoots = excludedPaths.map((excludedPath) => path.resolve(excludedPath));
  for (const relativePath of FALLBACK_PATHS) {
    if (fs.existsSync(path.join(root, relativePath))) {
      hashFile(hash, root, relativePath, excludedRoots);
    }
  }
  return { sha: null, dirty: true, treeHash: hash.digest("hex") };
}

function runExclusions(root: string, excludedPaths: readonly string[]): string[] {
  const patterns: string[] = [];
  for (const excludedPath of excludedPaths) {
    const relative = path.relative(root, path.resolve(excludedPath));
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`)) continue;
    const posix = relative.split(path.sep).join("/");
    patterns.push(`:(exclude)${posix}`, `:(exclude)${posix}/**`);
  }
  return patterns;
}

export function currentEvaluatorFingerprint(
  root = process.cwd(),
  excludedPaths: readonly string[] = [],
): EvaluatorFingerprint {
  const hash = createHash("sha256");
  hash.update("sbek-evaluator-tree-v1\0");
  try {
    const pathspec = [...PROVENANCE_PATHS, ...runExclusions(root, excludedPaths)];
    const sha = git(["rev-parse", "HEAD"], root) || null;
    const dirty =
      git(["status", "--porcelain=v1", "--untracked-files=all", ...pathspec], root).length >
      0;
    const files = git(
      ["ls-files", "-co", "--exclude-standard", "-z", ...pathspec],
      root,
    )
      .split("\0")
      .filter(Boolean)
      .sort();
    for (const relativePath of files) {
      const absolutePath = path.join(root, relativePath);
      hash.update(relativePath);
      hash.update("\0");
      if (!fs.existsSync(absolutePath)) {
        hash.update("deleted\0");
        continue;
      }
      const stat = fs.lstatSync(absolutePath);
      const kind = stat.isSymbolicLink() ? "link" : stat.mode & 0o111 ? "exec" : "file";
      const content = stat.isSymbolicLink()
        ? Buffer.from(fs.readlinkSync(absolutePath))
        : fs.readFileSync(absolutePath);
      hash.update(kind);
      hash.update("\0");
      hash.update(createHash("sha256").update(content).digest("hex"));
      hash.update("\0");
    }
    return { sha, dirty, treeHash: hash.digest("hex") };
  } catch {
    return fallbackFingerprint(root, excludedPaths);
  }
}

function isFingerprint(value: unknown): value is EvaluatorFingerprint {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return (
    "sha" in value &&
    (typeof value.sha === "string" || value.sha === null) &&
    "dirty" in value &&
    typeof value.dirty === "boolean" &&
    "treeHash" in value &&
    typeof value.treeHash === "string"
  );
}

function readManifest(runDir: string): Record<string, unknown> {
  const manifestPath = path.join(runDir, MANIFEST_FILE);
  if (!fs.existsSync(manifestPath)) return {};
  const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${manifestPath} must contain a JSON object`);
  }
  return { ...parsed };
}

export function readPinnedEvaluator(runDir: string): EvaluatorFingerprint {
  inspectArtifactTree(runDir);
  const manifest = readManifest(runDir);
  if (!isFingerprint(manifest.evaluator)) {
    throw new Error(`Run ${runDir} is not pinned to an evaluator tree.`);
  }
  return manifest.evaluator;
}

export function pinEvaluatorTree(
  runDir: string,
  fingerprint?: EvaluatorFingerprint,
): EvaluatorFingerprint {
  prepareRunDir(runDir);
  const current = fingerprint ?? currentEvaluatorFingerprint(process.cwd(), [runDir]);
  const manifest = readManifest(runDir);
  const existing = isFingerprint(manifest.evaluator) ? manifest.evaluator : null;
  if (existing && existing.treeHash !== current.treeHash) {
    throw new Error(
      `Run is already pinned to evaluator tree ${existing.treeHash}, not ${current.treeHash}`,
    );
  }
  writeOwnerOnlyFile(
    path.join(runDir, MANIFEST_FILE),
    JSON.stringify(
      {
        ...manifest,
        schemaVersion: 2,
        createdAt:
          typeof manifest.createdAt === "string" ? manifest.createdAt : new Date().toISOString(),
        evaluator: current,
      },
      null,
      2,
    ),
  );
  return current;
}

export function assertPinnedEvaluatorTree(
  runDir: string,
  operation: "score" | "rescore" | "finalize" | "resume" | "judge-brief",
  current?: EvaluatorFingerprint,
  options: { readonly harden?: boolean } = {},
): EvaluatorFingerprint {
  inspectArtifactTree(runDir);
  const manifest = readManifest(runDir);
  if (!isFingerprint(manifest.evaluator)) {
    throw new Error(
      `Run ${runDir} is not pinned to an evaluator tree. Run sbek plan --run ${runDir} before ${operation}.`,
    );
  }
  const observed = current ?? currentEvaluatorFingerprint(process.cwd(), [runDir]);
  const expected = manifest.evaluator;
  if (
    expected.treeHash === observed.treeHash &&
    expected.sha === observed.sha &&
    expected.dirty === observed.dirty
  ) {
    if (options.harden !== false) hardenArtifactTree(runDir);
    return expected;
  }

  const driftPath = path.join(runDir, DRIFT_FILE);
  writeOwnerOnlyFile(
    driftPath,
    JSON.stringify(
      {
        detectedAt: new Date().toISOString(),
        operation,
        expected,
        current: observed,
      },
      null,
      2,
    ),
  );
  throw new Error(
    `Evaluator drift detected during ${operation}: this run is pinned to ` +
      `${expected.sha ?? "non-git"} (${expected.dirty ? "dirty" : "clean"}) tree ${expected.treeHash}, ` +
      `but the current evaluator is ${observed.sha ?? "non-git"} (${observed.dirty ? "dirty" : "clean"}) ` +
      `tree ${observed.treeHash}. Drift record: ${driftPath}`,
  );
}
