import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BrowserSession } from "./browser.js";

const secret = "synthetic browser/password";
const bearer = "Bearer synthetic-live-token-material";

test("screenshots refuse credential-visible page states", async () => {
  // Given
  const server = http.createServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    const route = new URL(request.url ?? "/", "http://localhost").pathname;
    if (route === "/text") {
      response.end(`<body>Echoed credential: ${secret}</body>`);
      return;
    }
    if (route === "/input") {
      response.end(`<body><input value="${secret}"></body>`);
      return;
    }
    if (route === "/login") {
      response.end("<body><input type=password></body>");
      return;
    }
    if (route === "/dialog") {
      response.end(`<body>safe<script>alert(${JSON.stringify(bearer)})</script></body>`);
      return;
    }
    if (route === "/error") {
      response.end(
        `<body>safe<script>queueMicrotask(() => { throw new Error(${JSON.stringify(bearer)}); })</script></body>`,
      );
      return;
    }
    response.end("<body>safe report</body>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), "sbek-shot-safe-"));
  const browser = new BrowserSession(
    evidenceDir,
    true,
    origin,
    undefined,
    [secret],
  );

  try {
    await browser.start();
    await browser.navigate(`${origin}/`);
    await browser.screenshot("safe", false);

    for (const route of [
      "/text",
      "/input",
      "/login",
      `/safe?access_token=${encodeURIComponent(secret)}`,
    ]) {
      await browser.navigate(`${origin}${route}`);
      await assert.rejects(
        () =>
          browser.screenshot(
            `unsafe-${route.replace(/\W+/g, "-")}`,
            false,
          ),
        /credential-bearing page state/i,
      );
    }

    await browser.navigate(`${origin}/dialog`);
    assert.equal((await browser.snapshot()).includes(bearer), false);
    await browser.navigate(`${origin}/error`);
    assert.equal((await browser.snapshot()).includes(bearer), false);

    const screenshotFiles = fs
      .readdirSync(path.join(evidenceDir, "screenshots"))
      .filter((file) => file.endsWith(".jpg"));
    assert.deepEqual(screenshotFiles, ["001-safe.jpg"]);
  } finally {
    await browser.stop();
    server.close();
    fs.rmSync(evidenceDir, { recursive: true, force: true });
  }
});
