import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const OWNER_ONLY_FILE_MODE = 0o600;
export const OWNER_ONLY_DIR_MODE = 0o700;

function rejectSymbolicLink(targetPath: string): void {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error(`Refusing to write evaluator artifacts through symbolic link: ${targetPath}`);
  }
}

function rejectArtifactTreeSymlinks(rootPath: string): void {
  for (const child of fs.readdirSync(rootPath)) {
    const childPath = path.join(rootPath, child);
    const stat = fs.lstatSync(childPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link inside evaluator artifact tree: ${childPath}`);
    }
    if (stat.isDirectory()) rejectArtifactTreeSymlinks(childPath);
  }
}

export function ensureOwnerOnlyDir(dirPath: string): void {
  rejectSymbolicLink(dirPath);
  fs.mkdirSync(dirPath, { recursive: true, mode: OWNER_ONLY_DIR_MODE });
  fs.chmodSync(dirPath, OWNER_ONLY_DIR_MODE);
}

export function prepareRunDir(runDir: string): void {
  rejectSymbolicLink(runDir);
  const stat = fs.statSync(runDir, { throwIfNoEntry: false });
  if (!stat) {
    ensureOwnerOnlyDir(runDir);
    return;
  }
  if (!stat.isDirectory()) throw new Error(`Run path is not a directory: ${runDir}`);
  const entries = fs.readdirSync(runDir);
  const hasScenarioEvidence = entries.some((entry) => {
    if (!/^[A-Z][A-Z0-9-]*-S\d+$/.test(entry)) return false;
    const scenarioDir = path.join(runDir, entry);
    return (
      fs.lstatSync(scenarioDir, { throwIfNoEntry: false })?.isDirectory() === true &&
      fs.existsSync(path.join(scenarioDir, "evidence.json"))
    );
  });
  const hasReportBundle =
    entries.includes("report.json") &&
    entries.some((entry) =>
      ["report.html", "manual-checklist.md", "manual-results.json", "judgements"].includes(
        entry,
      ),
    );
  const looksLikeRun =
    entries.length === 0 ||
    entries.includes("manifest.json") ||
    hasReportBundle ||
    hasScenarioEvidence;
  if (!looksLikeRun) {
    throw new Error(
      `Refusing non-run directory: ${runDir}. Use a new or empty directory, or an existing sbek run.`,
    );
  }
  rejectArtifactTreeSymlinks(runDir);
  fs.chmodSync(runDir, OWNER_ONLY_DIR_MODE);
}

export function enforceOwnerOnlyFile(filePath: string): void {
  fs.chmodSync(filePath, OWNER_ONLY_FILE_MODE);
}

export function writeOwnerOnlyFile(
  filePath: string,
  data: string | NodeJS.ArrayBufferView,
): void {
  rejectSymbolicLink(filePath);
  const fd = fs.openSync(
    filePath,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      (fs.constants.O_NOFOLLOW ?? 0),
    OWNER_ONLY_FILE_MODE,
  );
  try {
    fs.fchmodSync(fd, OWNER_ONLY_FILE_MODE);
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

export function replaceOwnerOnlyFileSync(
  filePath: string,
  data: string | NodeJS.ArrayBufferView,
): void {
  rejectSymbolicLink(filePath);
  const parent = path.dirname(filePath);
  if (parent !== ".") ensureOwnerOnlyDir(parent);
  const temporaryPath = path.join(parent, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  try {
    writeOwnerOnlyFile(temporaryPath, data);
    fs.renameSync(temporaryPath, filePath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

export async function replaceOwnerOnlyFile(
  filePath: string,
  writer: (temporaryPath: string) => Promise<void>,
): Promise<void> {
  rejectSymbolicLink(filePath);
  const parent = path.dirname(filePath);
  if (parent !== ".") ensureOwnerOnlyDir(parent);
  const temporaryPath = path.join(parent, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  writeOwnerOnlyFile(temporaryPath, "");
  try {
    await writer(temporaryPath);
    enforceOwnerOnlyFile(temporaryPath);
    fs.renameSync(temporaryPath, filePath);
    enforceOwnerOnlyFile(filePath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

export function openOwnerOnlyWriteStream(filePath: string): fs.WriteStream {
  const parent = path.dirname(filePath);
  if (parent !== ".") ensureOwnerOnlyDir(parent);
  rejectSymbolicLink(filePath);
  const fd = fs.openSync(
    filePath,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      (fs.constants.O_NOFOLLOW ?? 0),
    OWNER_ONLY_FILE_MODE,
  );
  fs.fchmodSync(fd, OWNER_ONLY_FILE_MODE);
  return fs.createWriteStream(filePath, { fd, autoClose: true });
}
