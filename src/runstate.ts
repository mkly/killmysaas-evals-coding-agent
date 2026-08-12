/**
 * The "current run" pointer.
 *
 * In the harness path, browsing and judging happen in separate agent sessions —
 * often separate processes — so there is nothing in memory to carry the run
 * directory between them. This file on disk is that continuity: `sbek plan`
 * writes it, the MCP server appends evidence into it, and `sbek judge-brief` /
 * `sbek score` read it so no one has to paste a timestamp around.
 *
 * With several lanes browsing at once that single pointer becomes a race — two
 * lanes starting before either has written it would mint two run directories
 * and split the evidence in half. SBEK_RUN_DIR pins the answer per process, so
 * a lane never consults the shared pointer at all.
 */
import fs from "node:fs";
import path from "node:path";

export const CURRENT_RUN_FILE = ".sbek-current-run";

/** Per-process pin, set by the orchestrator on each lane's MCP server. */
export function pinnedRunDir(): string | null {
  const dir = process.env.SBEK_RUN_DIR?.trim();
  return dir ? dir : null;
}

export function readCurrentRun(): string | null {
  const pinned = pinnedRunDir();
  if (pinned) return fs.existsSync(pinned) ? pinned : null;
  try {
    const dir = fs.readFileSync(CURRENT_RUN_FILE, "utf8").trim();
    return dir && fs.existsSync(dir) ? dir : null;
  } catch {
    return null;
  }
}

export function writeCurrentRun(runDir: string): void {
  fs.writeFileSync(CURRENT_RUN_FILE, runDir + "\n");
}

/** The run to operate on: an explicit --run flag, else the current run. */
export function resolveRunDir(flag?: string): string {
  const dir = flag || readCurrentRun();
  if (!dir) {
    throw new Error(
      `No run directory. Pass --run <dir>, or start one with: pnpm run sbek -- plan`,
    );
  }
  if (!fs.existsSync(dir)) throw new Error(`Run directory not found: ${dir}`);
  return dir;
}

// ---------------------------------------------------------------------------
// Scenario claims
// ---------------------------------------------------------------------------
//
// Lanes are independent processes that cannot see each other's memory, so the
// only place they can agree on who is browsing what is the filesystem. A claim
// is an exclusive-create file: whoever wins the O_EXCL race owns the scenario,
// and the loser is told who holds it rather than quietly running it twice into
// the same evidence directory.

export interface Claim {
  scenarioId: string;
  lane: string;
  pid: number;
  startedAt: string;
}

const claimsDir = (runDir: string) => path.join(runDir, ".claims");
const claimPath = (runDir: string, scenarioId: string) =>
  path.join(claimsDir(runDir), `${scenarioId}.json`);

export function readClaim(runDir: string, scenarioId: string): Claim | null {
  try {
    return JSON.parse(fs.readFileSync(claimPath(runDir, scenarioId), "utf8")) as Claim;
  } catch {
    return null;
  }
}

/** True when the claim's owning process is gone — a lane that crashed mid-scenario. */
export function claimIsStale(claim: Claim): boolean {
  try {
    process.kill(claim.pid, 0); // signal 0 tests existence without delivering
    return false;
  } catch {
    return true;
  }
}

export function releaseClaim(runDir: string, scenarioId: string): void {
  try {
    fs.rmSync(claimPath(runDir, scenarioId), { force: true });
  } catch {
    /* releasing is best-effort — a stale claim is recoverable, a crash here is not */
  }
}

/**
 * Take exclusive ownership of a scenario. Returns the conflicting claim when
 * another live lane already holds it; a claim whose process has died is taken
 * over automatically, so one crashed lane cannot wedge the rest of the run.
 */
export function claimScenario(
  runDir: string,
  scenarioId: string,
  lane: string,
): { ok: true; claim: Claim } | { ok: false; held: Claim } {
  fs.mkdirSync(claimsDir(runDir), { recursive: true });
  const mine: Claim = { scenarioId, lane, pid: process.pid, startedAt: new Date().toISOString() };
  const file = claimPath(runDir, scenarioId);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify(mine, null, 2), { flag: "wx" });
      return { ok: true, claim: mine };
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      const held = readClaim(runDir, scenarioId);
      // An unreadable claim file is a half-written one from a lane that died
      // mid-write; treat it exactly like a stale claim.
      if (held && !claimIsStale(held)) return { ok: false, held };
      releaseClaim(runDir, scenarioId);
    }
  }
  // Lost the retry to another lane that took over the same stale claim.
  const held = readClaim(runDir, scenarioId);
  return held ? { ok: false, held } : { ok: true, claim: mine };
}

/** Every live claim in the run, for status reporting. */
export function listClaims(runDir: string): Claim[] {
  try {
    return fs
      .readdirSync(claimsDir(runDir))
      .filter((f) => f.endsWith(".json"))
      .map((f) => readClaim(runDir, f.replace(/\.json$/, "")))
      .filter((c): c is Claim => c !== null);
  } catch {
    return [];
  }
}
