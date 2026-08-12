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
  claimIsStale,
  claimJudge,
  readJudgeClaim,
  releaseJudgeClaim,
  recordJudgeDispatch,
  judgeDispatchCount,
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


// --- judge claims -----------------------------------------------------------
// A judge is dispatched and the dispatcher exits, so pid-liveness would mark
// every judge claim stale the instant it was taken -- which is exactly the
// duplicate-dispatch bug. These cover the TTL rule that replaces it.

const JR = path.join(os.tmpdir(), "sbek-judge-claim-smoke");
fs.rmSync(JR, { recursive: true, force: true });
fs.mkdirSync(JR, { recursive: true });

const j1 = claimJudge(JR, "call-for-papers", "judge-plan-1");
check("first judge-plan claims an unjudged area", j1.ok);

const j2 = claimJudge(JR, "call-for-papers", "judge-plan-2");
check("a second judge-plan is refused while one is in flight", !j2.ok);

check(
  "an in-flight judge claim does NOT read stale (the pid rule would say it does)",
  !claimIsStale(readJudgeClaim(JR, "call-for-papers")!),
);

const j3 = claimJudge(JR, "ai-agenda", "judge-plan-1");
check("a different area is unaffected", j3.ok);

// A judge that died: claim older than its TTL.
fs.writeFileSync(
  path.join(JR, ".claims", "judge-public-widgets.json"),
  JSON.stringify({
    scenarioId: "judge-public-widgets",
    lane: "dead-judge",
    pid: process.pid, // still alive -- only the TTL may retake this
    startedAt: new Date(Date.now() - 90 * 60_000).toISOString(),
    expiry: "ttl",
    ttlMinutes: 40,
  }),
);
const j4 = claimJudge(JR, "public-widgets", "judge-plan-3");
check("a judge claim past its TTL is retaken", j4.ok);

releaseJudgeClaim(JR, "call-for-papers");
const j5 = claimJudge(JR, "call-for-papers", "judge-plan-4");
check("a released judge claim can be retaken", j5.ok);

recordJudgeDispatch(JR, "content-management", "judge-plan-1");
recordJudgeDispatch(JR, "content-management", "judge-plan-2");
check("duplicate dispatches are recorded, not silent", judgeDispatchCount(JR, "content-management") === 2);

console.log(bugs === 0 ? "\nAll claim invariants hold." : `\n${bugs} FAILURE(S)`);
process.exit(bugs === 0 ? 0 : 1);
