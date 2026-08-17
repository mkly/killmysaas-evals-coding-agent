import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mode = (targetPath: string): number => fs.statSync(targetPath).mode & 0o777;

function waitForOutput(
  child: ChildProcessWithoutNullStreams,
  pattern: RegExp,
): Promise<{ readonly match: RegExpMatchArray; readonly output: string }> {
  return new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(
      () => reject(new Error(`Timed out waiting for ${pattern}`)),
      10_000,
    );
    const onData = (chunk: Buffer): void => {
      output += chunk.toString("utf8");
      const match = output.match(pattern);
      if (!match) return;
      clearTimeout(timeout);
      child.stdout.off("data", onData);
      child.stderr.off("data", onData);
      resolve({ match, output });
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
  });
}

function postWebhook(port: number, payload: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (response) => {
        response.resume();
        response.on("end", resolve);
      },
    );
    request.on("error", reject);
    request.end(payload);
  });
}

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

test("webhook helpers store but never print live magic links", async () => {
  const scripts = ["webhook-listener.js", "webhook-listener.cjs"];
  const liveLink =
    "https://submission.example.test/magic?token=live-magic-link-material";

  for (const script of scripts) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-webhook-log-"));
    const logPath = path.join(tempRoot, "magic-links.json");
    const child = spawn(process.execPath, [path.join(repoRoot, "scripts", script)], {
      env: {
        ...process.env,
        SBEK_WEBHOOK_LOG_FILE: logPath,
        SBEK_WEBHOOK_PORT: "0",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    try {
      const running = await waitForOutput(
        child,
        /Running on http:\/\/localhost:(\d+)/,
      );
      const port = Number(running.match[1]);
      const savedPromise = waitForOutput(child, /Saved one magic link/);
      await postWebhook(
        port,
        JSON.stringify({
          to: "speaker@example.test",
          email_data: {
            html: `<a href="${liveLink}">Sign in</a>`,
          },
        }),
      );
      const saved = await savedPromise;

      assert.equal(`${running.output}${saved.output}`.includes(liveLink), false);
      assert.equal(
        `${running.output}${saved.output}`.includes("live-magic-link-material"),
        false,
      );
      assert.equal(fs.readFileSync(logPath, "utf8").includes(liveLink), true);
    } finally {
      child.kill("SIGTERM");
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
});

test("capture helper never prints magic links or final bearer URLs", () => {
  // Given
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-capture-output-"));
  const linkToken = "live-capture-bearer-material";
  const logs = [
    "organizer",
    "speaker",
    "speaker2",
    "reviewer",
  ].map((persona) => ({
    to: `sbek-${persona}@example.com`,
    link: `https://submission.example.test/magic?token=${linkToken}-${persona}`,
  }));
  const logPath = path.join(tempRoot, "magic-links.json");
  fs.writeFileSync(logPath, JSON.stringify(logs));
  const preload = path.join(tempRoot, "mock-capture.cjs");
  fs.writeFileSync(
    preload,
    `
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === "playwright") {
    return {
      chromium: {
        launch: async () => ({
          newContext: async () => ({
            newPage: async () => ({
              goto: async () => {},
              waitForTimeout: async () => {},
            }),
            storageState: async ({ path }) => fs.writeFileSync(path, "{}"),
            close: async () => {},
          }),
          close: async () => {},
        }),
      },
    };
  }
  if (request === "http") {
    return {
      request: (_options, callback) => {
        const request = new EventEmitter();
        request.write = () => {};
        request.end = () => queueMicrotask(() => {
          const response = new EventEmitter();
          callback(response);
          response.emit("data", "{}");
          response.emit("end");
        });
        return request;
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};`,
  );

  try {
    // When
    const result = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "capture-all-auth.cjs")],
      {
        cwd: tempRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_OPTIONS: `--require=${preload}`,
          SBEK_CAPTURE_WAIT_MS: "0",
          SBEK_WEBHOOK_LOG_FILE: logPath,
        },
      },
    );

    // Then
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.includes(linkToken), false);
    assert.equal(result.stdout.includes("/magic?token="), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
