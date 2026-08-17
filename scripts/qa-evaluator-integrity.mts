import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright";

const repoRoot = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-evaluator-integrity-qa-"));
const runDir = path.join(tempRoot, "run");
const configPath = path.join(tempRoot, "evalconfig.json");
const screenshotDir = path.join(repoRoot, "evidence", "qa", "evaluator-integrity");
const secret = "qa only/password-42";

const server = http.createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Evaluator Integrity QA</title></head>
  <body>
    <main>
      <h1>Evaluator Integrity QA</h1>
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password">
      <button type="button">Continue</button>
    </main>
  </body>
</html>`);
});

const environment: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined) environment[key] = value;
}

function runCli(args: readonly string[]): string {
  const result = spawnSync("pnpm", ["run", "sbek", "--", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: environment,
  });
  if (result.status !== 0) {
    throw new Error(
      `CLI failed: pnpm run sbek -- ${args.join(" ")}\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result.stdout;
}

function toolText(result: unknown): string {
  if (typeof result !== "object" || result === null || !("content" in result)) {
    throw new Error("MCP tool result did not contain content");
  }
  const content = result.content;
  if (!Array.isArray(content)) throw new Error("MCP tool content was not an array");
  return content
    .flatMap((item) => {
      if (
        typeof item === "object" &&
        item !== null &&
        "type" in item &&
        item.type === "text" &&
        "text" in item &&
        typeof item.text === "string"
      ) {
        return [item.text];
      }
      return [];
    })
    .join("\n");
}

function fileMode(filePath: string): number {
  return fs.statSync(filePath).mode & 0o777;
}

function assertPrivateTree(rootPath: string): void {
  const stat = fs.lstatSync(rootPath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    assert.equal(fileMode(rootPath), 0o700, `${rootPath} must be mode 0700`);
    for (const child of fs.readdirSync(rootPath)) {
      assertPrivateTree(path.join(rootPath, child));
    }
    return;
  }
  assert.equal(fileMode(rootPath), 0o600, `${rootPath} must be mode 0600`);
}

await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});

const address = server.address();
if (address === null || typeof address === "string") {
  throw new Error("QA HTTP server did not expose a TCP address");
}
const targetUrl = `http://127.0.0.1:${address.port}`;
fs.writeFileSync(
  configPath,
  JSON.stringify({
    url: targetUrl,
    areas: ["ai-agenda"],
    scenarios: ["AIA-S1"],
    headless: true,
  }),
  { mode: 0o600 },
);

let client: Client | null = null;
try {
  runCli([
    "plan",
    "--config",
    configPath,
    "--url",
    targetUrl,
    "--areas",
    "ai-agenda",
    "--scenarios",
    "AIA-S1",
    "--run",
    runDir,
  ]);

  const transport = new StdioClientTransport({
    command: "pnpm",
    args: ["--silent", "exec", "tsx", "src/mcp.ts"],
    cwd: repoRoot,
    env: { ...environment, SBEK_CONFIG: configPath },
    stderr: "inherit",
  });
  client = new Client({ name: "evaluator-integrity-qa", version: "1.0.0" });
  await client.connect(transport);

  const started = await client.callTool({
    name: "start_scenario",
    arguments: { scenario_id: "AIA-S1", run_dir: runDir },
  });
  assert.match(toolText(started), /SCENARIO AIA-S1:/);

  await client.callTool({ name: "navigate", arguments: { url: targetUrl } });
  const snapshot = await client.callTool({ name: "snapshot", arguments: {} });
  const snapshotText = toolText(snapshot);
  const passwordRef = snapshotText.match(/\[(e\d+)\].*type=password/i)?.[1];
  assert.ok(passwordRef, `Password input missing from snapshot:\n${snapshotText}`);

  const fill = await client.callTool({
    name: "fill",
    arguments: { ref: passwordRef, text: secret },
  });
  assert.match(toolText(fill), /Filled/);
  const refusedScreenshot = await client.callTool({
    name: "screenshot",
    arguments: { label: "qa-password-filled", full_page: false },
  });
  assert.match(toolText(refusedScreenshot), /credential-bearing page state/i);
  await client.callTool({
    name: "observe",
    arguments: { note: `Observed the synthetic password marker ${secret}.` },
  });
  await client.callTool({
    name: "navigate",
    arguments: {
      url: `${targetUrl}/invite/${encodeURIComponent(secret)}#access_token=${encodeURIComponent(secret)}&state=useful`,
    },
  });
  await client.callTool({
    name: "done",
    arguments: {
      outcome: "completed",
      summary: `Password entry completed for QA with ${secret}.`,
    },
  });
  await client.close();
  client = null;

  const legacyRunDir = path.join(tempRoot, "legacy-run");
  const legacyBackupDir = path.join(tempRoot, "legacy-backup");
  fs.cpSync(runDir, legacyRunDir, { recursive: true });
  const legacyManifestPath = path.join(legacyRunDir, "manifest.json");
  const legacyManifest = JSON.parse(fs.readFileSync(legacyManifestPath, "utf8"));
  Object.assign(legacyManifest, {
    evaluator: {
      sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      dirty: false,
      treeHash: "qa-stale-evaluator-tree",
    },
  });
  fs.writeFileSync(legacyManifestPath, JSON.stringify(legacyManifest, null, 2));
  runCli([
    "sanitize",
    "--config",
    configPath,
    "--run",
    legacyRunDir,
    "--backup",
    legacyBackupDir,
  ]);
  const sanitationReceipt = JSON.parse(
    fs.readFileSync(path.join(legacyRunDir, "sanitation-receipt.json"), "utf8"),
  );
  const sanitizedLegacyEvidence = fs.readFileSync(
    path.join(legacyRunDir, "AIA-S1", "evidence.json"),
    "utf8",
  );
  assert.equal(sanitationReceipt.repinned, false);
  assert.equal(
    sanitationReceipt.sourceEvaluator.treeHash,
    "qa-stale-evaluator-tree",
  );
  assert.equal(sanitizedLegacyEvidence.includes(secret), false);
  assertPrivateTree(legacyRunDir);
  assertPrivateTree(legacyBackupDir);

  runCli(["score", "--config", configPath, "--run", runDir, "--areas", "ai-agenda"]);
  const reportPath = path.join(runDir, "report.json");
  const reportBeforeRescore = fs.readFileSync(reportPath, "utf8");
  const evidenceText = fs.readFileSync(path.join(runDir, "AIA-S1", "evidence.json"), "utf8");
  const reportHtml = fs.readFileSync(path.join(runDir, "report.html"), "utf8");
  if (evidenceText.includes(secret)) {
    const safeLines = evidenceText
      .split("\n")
      .filter((line) => line.includes(secret))
      .map((line) => line.split(secret).join("<SECRET>"));
    throw new Error(`Secret remained in evidence fields:\n${safeLines.join("\n")}`);
  }
  assert.equal(evidenceText.includes(secret), false);
  assert.equal(evidenceText.includes(encodeURIComponent(secret)), false);
  assert.equal(reportBeforeRescore.includes(secret), false);
  assert.equal(reportBeforeRescore.includes(encodeURIComponent(secret)), false);
  assert.equal(reportHtml.includes(secret), false);
  assert.equal(reportHtml.includes(encodeURIComponent(secret)), false);
  assert.match(evidenceText, /\[REDACTED\]/);
  assert.match(evidenceText, /state=useful/);
  assert.match(evidenceText, /qa-password-filled/);
  assert.match(reportBeforeRescore, /"coverageWarning": "Incomplete reportability:/);
  assert.match(reportHtml, /Incomplete reportability/);
  assert.match(reportHtml, /Manual verification incomplete/);
  assert.match(
    fs.readFileSync(path.join(runDir, "manual-checklist.md"), "utf8"),
    /replaces the whole criterion/i,
  );

  runCli(["rescore", "--run", runDir]);
  assert.equal(fs.readFileSync(reportPath, "utf8"), reportBeforeRescore);
  assertPrivateTree(runDir);
  assert.equal(fileMode(configPath), 0o600);

  fs.mkdirSync(screenshotDir, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const reportUrl = pathToFileURL(path.join(runDir, "report.html")).href;
  const reportScreenshots: string[] = [];
  for (const width of [375, 768, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    await page.goto(reportUrl);
    const widths = await page.evaluate(() => ({
      viewport: window.innerWidth,
      content: document.documentElement.scrollWidth,
    }));
    assert.ok(
      widths.content <= widths.viewport,
      `Report overflowed at ${width}px: content width ${widths.content}px`,
    );
    const screenshot = path.join(screenshotDir, `report-low-coverage-${width}.png`);
    await page.screenshot({ path: screenshot, fullPage: true });
    reportScreenshots.push(path.relative(repoRoot, screenshot));
    await page.close();
  }
  await browser.close();

  console.log(
    JSON.stringify(
      {
      secretAbsentFromEvidenceAndReports: true,
      legacySanitizeNoRepin: true,
      deterministicRescore: true,
        privateRunTree: true,
        coverageWarningVisible: true,
        screenshots: reportScreenshots,
      },
      null,
      2,
    ),
  );
} finally {
  if (client) await client.close();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
