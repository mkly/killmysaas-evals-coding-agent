import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mode = (targetPath: string): number => fs.statSync(targetPath).mode & 0o777;

test("auth capture rejects a symlinked auth-state directory", () => {
  // Given
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-auth-parent-"));
  const outside = path.join(tempRoot, "outside");
  fs.mkdirSync(outside, { mode: 0o755 });
  fs.chmodSync(outside, 0o755);
  fs.symlinkSync(outside, path.join(tempRoot, ".auth"));
  const preload = path.join(tempRoot, "mock-playwright.cjs");
  fs.writeFileSync(
    preload,
    `const Module = require("node:module");
const load = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === "playwright") {
    return { chromium: { launch: async () => { throw new Error("browser launch should not run"); } } };
  }
  return load.call(this, request, parent, isMain);
};`,
  );

  try {
    // When
    const result = spawnSync(
      process.execPath,
      ["--require", preload, path.join(repoRoot, "scripts/capture-all-auth.cjs")],
      { cwd: tempRoot, encoding: "utf8" },
    );

    // Then
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Refusing auth-state directory symlink/);
    assert.equal(mode(outside), 0o755);
    assert.deepEqual(fs.readdirSync(outside), []);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("JavaScript webhook startup rejects a symlinked log", () => {
  // Given
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-webhook-link-"));
  const outside = path.join(tempRoot, "outside.json");
  const link = path.join(tempRoot, "magic-links.json");
  fs.writeFileSync(outside, "[]", { mode: 0o644 });
  fs.chmodSync(outside, 0o644);
  fs.symlinkSync(outside, link);

  try {
    // When
    const result = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts/webhook-listener.js")],
      {
        encoding: "utf8",
        env: { ...process.env, SBEK_WEBHOOK_LOG_FILE: link },
      },
    );

    // Then
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Refusing webhook log symlink/);
    assert.equal(mode(outside), 0o644);
    assert.equal(fs.readFileSync(outside, "utf8"), "[]");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
