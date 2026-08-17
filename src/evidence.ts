/**
 * Reading and rendering evidence bundles from a run directory.
 *
 * The run directory is the interface between browsing and judging:
 *
 *   runs/<stamp>/<scenarioId>/evidence.json
 *   runs/<stamp>/<scenarioId>/screenshots/001-label.jpg
 *   runs/<stamp>/judgements/<area>.json
 *
 * Both judge paths read from here — the API judge (src/judge.ts) and the
 * harness judge (`sbek judge-brief`) — so they see the same evidence, selected
 * the same way.
 */
import fs from "node:fs";
import path from "node:path";
import {
  enforceOwnerOnlyFile,
  ensureOwnerOnlyDir,
  resolveContainedRunFile,
  writeOwnerOnlyFile,
} from "./artifacts.js";
import { JudgementSchema } from "./judgement.js";
import {
  redactAreaJudgement,
  redactScenarioEvidenceWithValues,
} from "./redaction.js";
import type { AreaJudgement, ScenarioEvidence, Spec } from "./types.js";

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "… (truncated)" : s);

export function evidencePath(runDir: string, scenarioId: string): string {
  return path.join(runDir, scenarioId, "evidence.json");
}

export function judgementPath(runDir: string, area: string): string {
  return path.join(runDir, "judgements", `${area}.json`);
}

export function normalizeAutomaticEvidenceReference(
  runDir: string,
  area: string,
  reference: string,
): string {
  const normalized = reference.trim();
  if (/^obs:\s+\S/.test(normalized)) return normalized;
  if (/^turn [1-9]\d*$/.test(normalized)) return normalized;
  try {
    const resolved = resolveContainedRunFile(
      runDir,
      normalized,
      `Judgement ${area} evidence reference`,
    );
    return resolved.relativePath;
  } catch (error) {
    throw new Error(
      `Judgement ${area} evidence reference "${normalized}" is invalid: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function normalizeAreaJudgementEvidenceRefs(
  runDir: string,
  judgement: AreaJudgement,
): AreaJudgement {
  return {
    ...judgement,
    items: judgement.items.map((item) => ({
      ...item,
      evidence_refs: item.evidence_refs.map((reference) =>
        normalizeAutomaticEvidenceReference(runDir, judgement.area, reference),
      ),
    })),
  };
}

export function writeAreaJudgement(
  runDir: string,
  judgement: AreaJudgement,
  sensitiveValues: Iterable<string> = [],
): AreaJudgement {
  const redacted = normalizeAreaJudgementEvidenceRefs(
    runDir,
    redactAreaJudgement(judgement, sensitiveValues),
  );
  const file = judgementPath(runDir, judgement.area);
  ensureOwnerOnlyDir(path.dirname(file));
  writeOwnerOnlyFile(
    file,
    JSON.stringify(
      {
        items: redacted.items,
        defects: redacted.defects,
        area_notes: redacted.area_notes,
      },
      null,
      2,
    ),
  );
  return redacted;
}

export function parseAreaJudgementFile(
  runDir: string,
  area: string,
  sensitiveValues: Iterable<string> = [],
): AreaJudgement {
  const file = judgementPath(runDir, area);
  const parsed = JudgementSchema.safeParse(
    JSON.parse(fs.readFileSync(file, "utf8")),
  );
  if (!parsed.success) {
    throw new Error(
      `${file} does not match the judgement schema:\n${parsed.error.issues
        .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
        .join("\n")}`,
    );
  }
  return normalizeAreaJudgementEvidenceRefs(
    runDir,
    redactAreaJudgement({ area, ...parsed.data }, sensitiveValues),
  );
}

function migrateSensitiveScreenshotPaths(
  runDir: string,
  scenarioId: string,
  original: ScenarioEvidence,
  redacted: ScenarioEvidence,
): ScenarioEvidence {
  const screenshots = redacted.screenshots.flatMap((screenshot, index) => {
    const originalScreenshot = original.screenshots[index];
    if (!originalScreenshot || originalScreenshot.path === screenshot.path) {
      return [screenshot];
    }
    const source = resolveScreenshotPath(runDir, scenarioId, originalScreenshot.path);
    if (!source) return [];
    const extension = path.extname(source.absPath);
    const screenshotDir = path.join(runDir, scenarioId, "screenshots");
    ensureOwnerOnlyDir(screenshotDir);
    let suffix = index + 1;
    let relativePath = `screenshots/redacted-sensitive-${String(suffix).padStart(3, "0")}${extension}`;
    let destination = path.join(runDir, scenarioId, relativePath);
    while (fs.existsSync(destination)) {
      suffix += 1;
      relativePath = `screenshots/redacted-sensitive-${String(suffix).padStart(3, "0")}${extension}`;
      destination = path.join(runDir, scenarioId, relativePath);
    }
    fs.renameSync(source.absPath, destination);
    enforceOwnerOnlyFile(destination);
    return [{ ...screenshot, path: relativePath }];
  });
  return { ...redacted, screenshots };
}

export interface ScreenshotPathMigration {
  readonly from: string;
  readonly to: string;
}

function isScenarioEvidence(value: unknown): value is ScenarioEvidence {
  if (!value || typeof value !== "object") return false;
  const record = Object.fromEntries(Object.entries(value));
  return (
    typeof record.scenarioId === "string" &&
    typeof record.scenarioName === "string" &&
    typeof record.outcome === "string" &&
    typeof record.summary === "string" &&
    Array.isArray(record.observations) &&
    Array.isArray(record.transcript) &&
    Array.isArray(record.screenshots) &&
    typeof record.startedAt === "string" &&
    typeof record.finishedAt === "string" &&
    typeof record.turns === "number"
  );
}

export function sanitizeScenarioEvidenceFile(
  runDir: string,
  file: string,
  sensitiveValues: Iterable<string>,
): readonly ScreenshotPathMigration[] {
  const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!isScenarioEvidence(parsed)) {
    throw new Error(`Invalid scenario evidence structure: ${file}`);
  }
  const original = parsed;
  const redacted = migrateSensitiveScreenshotPaths(
    runDir,
    original.scenarioId,
    original,
    redactScenarioEvidenceWithValues(original, sensitiveValues),
  );
  writeOwnerOnlyFile(file, JSON.stringify(redacted, null, 2));
  return original.screenshots.flatMap((screenshot, index) => {
    const migrated = redacted.screenshots[index];
    if (!migrated || migrated.path === screenshot.path) return [];
    return [
      {
        from: `${original.scenarioId}/${screenshot.path}`,
        to: `${original.scenarioId}/${migrated.path}`,
      },
    ];
  });
}

/** Evidence for every scenario in an area; scenarios never run get a placeholder. */
export function loadAreaEvidence(
  runDir: string,
  spec: Spec,
  sensitiveValues: Iterable<string> = [],
  fallbackEvidence: readonly ScenarioEvidence[] = [],
): ScenarioEvidence[] {
  return spec.scenarios.map((sc) => {
    const file = evidencePath(runDir, sc.id);
    if (fs.existsSync(file)) {
      const evidence = JSON.parse(fs.readFileSync(file, "utf8")) as ScenarioEvidence;
      const redacted = migrateSensitiveScreenshotPaths(
        runDir,
        sc.id,
        evidence,
        redactScenarioEvidenceWithValues(evidence, sensitiveValues),
      );
      writeOwnerOnlyFile(file, JSON.stringify(redacted, null, 2));
      return redacted;
    }
    const fallback = fallbackEvidence.find((evidence) => evidence.scenarioId === sc.id);
    if (fallback) return redactScenarioEvidenceWithValues(fallback, sensitiveValues);
    const now = new Date().toISOString();
    return {
      scenarioId: sc.id,
      scenarioName: sc.name,
      outcome: "blocked",
      summary:
        "NOT RUN — no evidence.json on disk. No evidence was gathered; rubric items relying on this scenario cannot be judged.",
      observations: [],
      transcript: [],
      screenshots: [],
      startedAt: now,
      finishedAt: now,
      turns: 0,
    } satisfies ScenarioEvidence;
  });
}

export function renderEvidence(evidence: ScenarioEvidence[], attached: Set<string>): string {
  return evidence
    .map((ev) => {
      const transcript = ev.transcript
        .map((t) => `  [turn ${t.turn}] ${t.kind}${t.tool ? ` ${t.tool}` : ""}: ${t.detail}`)
        .join("\n");
      const shots = ev.screenshots
        .map((s) => {
          const full = `${ev.scenarioId}/${s.path}`;
          return `  - ${full}${attached.has(full) ? " (ATTACHED below)" : " (not attached — cite only if the transcript describes it)"}`;
        })
        .join("\n");
      return [
        `=== SCENARIO ${ev.scenarioId}: ${ev.scenarioName} ===`,
        `outcome: ${ev.outcome} (${ev.turns} turns)`,
        `final url: ${ev.finalUrl ?? "unknown"}`,
        `agent summary: ${ev.summary}`,
        `observations:`,
        ...(ev.observations.length ? ev.observations.map((o) => `  - obs: ${o}`) : ["  (none)"]),
        `screenshots taken:`,
        shots || "  (none)",
        `transcript:`,
        clip(transcript, 14_000),
      ].join("\n");
    })
    .join("\n\n");
}

/** Judge sees at most this many screenshots per area. */
export const MAX_JUDGE_IMAGES = 40;

/**
 * The Messages API rejects any image over 2000px on a side in a many-image
 * request, and one oversized image fails the WHOLE call — losing an entire
 * area's judgement. Captures are clamped at write time, but evidence from
 * older runs may not be, so screen it here too.
 */
const MAX_IMAGE_EDGE = 2000;

/** Width/height straight from the JPEG SOF header; null if unparseable. */
function jpegSize(file: string): { w: number; h: number } | null {
  try {
    const b = fs.readFileSync(file);
    let i = 2;
    while (i < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1];
      // SOF0-SOF15, excluding DHT(c4)/JPG(c8)/DAC(cc)
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
      }
      i += 2 + b.readUInt16BE(i + 2);
    }
  } catch {
    /* fall through */
  }
  return null;
}

export interface ResolvedScreenshot {
  absPath: string;
  href: string;
}

function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function resolveScreenshotPath(
  runDir: string,
  scenarioId: string,
  relativePath: string,
): ResolvedScreenshot | null {
  if (path.isAbsolute(scenarioId) || path.isAbsolute(relativePath)) return null;
  const absoluteRun = path.resolve(runDir);
  const scenarioRoot = path.resolve(absoluteRun, scenarioId);
  if (!isContained(absoluteRun, scenarioRoot)) return null;
  const candidate = path.resolve(scenarioRoot, relativePath);
  if (!isContained(scenarioRoot, candidate) || !fs.existsSync(candidate)) return null;
  const realRun = fs.realpathSync(absoluteRun);
  const realCandidate = fs.realpathSync(candidate);
  if (!isContained(realRun, realCandidate) || !fs.statSync(realCandidate).isFile()) return null;
  return {
    absPath: realCandidate,
    href: path.relative(absoluteRun, candidate).split(path.sep).join("/"),
  };
}

/**
 * Allocate the image budget fairly across scenarios (round-robin from each
 * scenario's tail) so an image-heavy final scenario can't evict all evidence
 * from earlier ones. Missing files are dropped before the cap applies.
 */
export function selectScreenshots(
  evidence: ScenarioEvidence[],
  runDir: string,
): { label: string; abs: string }[] {
  let oversized = 0;
  const perScenario = evidence.map((ev) =>
    ev.screenshots
      .map((s) => {
        const resolved = resolveScreenshotPath(runDir, ev.scenarioId, s.path);
        return resolved ? { label: resolved.href, abs: resolved.absPath } : null;
      })
      .filter((s): s is { label: string; abs: string } => s !== null)
      .filter((s) => {
        const dim = jpegSize(s.abs);
        if (dim && (dim.w > MAX_IMAGE_EDGE || dim.h > MAX_IMAGE_EDGE)) {
          oversized++;
          return false; // one of these would 400 the entire judge call
        }
        return true;
      })
      .reverse(), // tail first: later shots usually show completed states
  );
  if (oversized > 0) {
    console.warn(
      `  note: ${oversized} screenshot(s) exceed ${MAX_IMAGE_EDGE}px and were withheld from the judge (older evidence; captures are clamped now)`,
    );
  }
  const picked: { label: string; abs: string }[] = [];
  for (let round = 0; picked.length < MAX_JUDGE_IMAGES; round++) {
    let took = false;
    for (const list of perScenario) {
      if (round < list.length && picked.length < MAX_JUDGE_IMAGES) {
        picked.push(list[round]);
        took = true;
      }
    }
    if (!took) break;
  }
  // Restore chronological-ish order (by scenario, then capture order).
  picked.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
  return picked;
}
