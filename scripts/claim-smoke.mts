/**
 * Claim smoke test — the invariant lanes depend on.
 *
 * Two lanes are separate processes with no shared memory, so the claim file is
 * the only thing standing between them and browsing the same scenario into the
 * same evidence directory. It has to be exclusive, and it has to survive a lane
 * dying while holding one. Runs offline in a temp directory: no browser, no
 * network, no API key.
 *
 *   pnpm run smoke:claims
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claimScenario,
  listClaims,
  readClaim,
  releaseClaim,
} from "../src/runstate.js";

const RUN = path.join(os.tmpdir(), "sbek-claim-smoke");
fs.rmSync(RUN, { recursive: true, force: true });
fs.mkdirSync(RUN, { recursive: true });

let bugs = 0;
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) bugs++;
  console.log(`${ok ? "  ok  " : " BUG  "} ${label}${detail ? "  — " + detail : ""}`);
};

const a = claimScenario(RUN, "CFP-S1", "lane-1");
check("first lane claims a free scenario", a.ok);

const b = claimScenario(RUN, "CFP-S1", "lane-2");
check("second live lane is refused", !b.ok, b.ok ? "" : `held by ${b.held.lane}`);

const c = claimScenario(RUN, "ABS-S1", "lane-2");
check("a different scenario is unaffected", c.ok);
check("both claims are listed", listClaims(RUN).length === 2, listClaims(RUN).map((x) => `${x.scenarioId}=${x.lane}`).join(" "));

releaseClaim(RUN, "CFP-S1");
const d = claimScenario(RUN, "CFP-S1", "lane-3");
check("released scenario can be re-claimed", d.ok);

// A lane that died mid-scenario: pid 999999 does not exist.
fs.writeFileSync(
  `${RUN}/.claims/EMB-S1.json`,
  JSON.stringify({ scenarioId: "EMB-S1", lane: "dead-lane", pid: 999999, startedAt: "x" }),
);
const e = claimScenario(RUN, "EMB-S1", "lane-4");
check("stale claim from a dead lane is taken over", e.ok, e.ok ? `now ${readClaim(RUN, "EMB-S1")!.lane}` : "");

// Half-written claim from a lane that died mid-write.
fs.writeFileSync(`${RUN}/.claims/AIA-S1.json`, "{ not json");
const f = claimScenario(RUN, "AIA-S1", "lane-5");
check("corrupt claim file recovers rather than crashing", f.ok);

console.log(bugs === 0 ? "\nAll claim invariants hold." : `\n${bugs} FAILURE(S)`);
process.exit(bugs === 0 ? 0 : 1);
