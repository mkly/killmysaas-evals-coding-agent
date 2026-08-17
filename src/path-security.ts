import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function isContained(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(rootPath, candidatePath);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function defaultTrustedRoot(targetPath: string): string {
  const absolute = path.resolve(targetPath);
  const temporaryRoot = path.resolve(os.tmpdir());
  return isContained(temporaryRoot, absolute) || temporaryRoot === absolute
    ? temporaryRoot
    : path.parse(absolute).root;
}

export function assertNoSymlinkComponents(
  targetPath: string,
  trustedRoot = defaultTrustedRoot(targetPath),
): void {
  const absoluteTarget = path.resolve(targetPath);
  const absoluteRoot = path.resolve(trustedRoot);
  if (
    absoluteTarget !== absoluteRoot &&
    !isContained(absoluteRoot, absoluteTarget)
  ) {
    throw new Error(`Path escapes trusted root: ${targetPath}`);
  }
  let current = absoluteRoot;
  for (const component of path
    .relative(absoluteRoot, absoluteTarget)
    .split(path.sep)
    .filter(Boolean)) {
    current = path.join(current, component);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link component: ${current}`);
    }
  }
}

export function resolveContainedRunFile(
  runDir: string,
  reference: string,
  label: string,
): { readonly absolutePath: string; readonly relativePath: string } {
  if (path.isAbsolute(reference)) {
    throw new Error(`${label} "${reference}" must be relative`);
  }
  if (reference.includes("\\")) {
    throw new Error(`${label} "${reference}" must use forward slashes`);
  }
  const absoluteRoot = path.resolve(runDir);
  assertNoSymlinkComponents(absoluteRoot);
  const candidate = path.resolve(absoluteRoot, reference);
  if (!isContained(absoluteRoot, candidate)) {
    throw new Error(`${label} "${reference}" escapes the run directory`);
  }
  assertNoSymlinkComponents(candidate, absoluteRoot);
  if (!fs.existsSync(candidate)) {
    throw new Error(`${label} "${reference}" does not exist`);
  }
  const realRoot = fs.realpathSync(absoluteRoot);
  const realCandidate = fs.realpathSync(candidate);
  if (!isContained(realRoot, realCandidate)) {
    throw new Error(`${label} "${reference}" resolves outside the run directory`);
  }
  if (!fs.statSync(realCandidate).isFile()) {
    throw new Error(`${label} "${reference}" is not a file`);
  }
  return {
    absolutePath: realCandidate,
    relativePath: path.relative(absoluteRoot, candidate).split(path.sep).join("/"),
  };
}
