import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  enforceOwnerOnlyFile,
  ensureOwnerOnlyDir,
  hardenArtifactTree,
  replaceOwnerOnlyFileSync,
  resolveContainedRunFile,
  writeOwnerOnlyFile,
} from "./artifacts.js";
import { assertPinnedEvaluatorTree } from "./evaluator.js";
import { loadAreaEvidence, resolveScreenshotPath } from "./evidence.js";
import {
  redactKnownValues,
  redactScenarioEvidenceWithValues,
  redactUrl,
} from "./redaction.js";
import type {
  AreaJudgement,
  AreaScore,
  EvaluatorFingerprint,
  JudgedItem,
  RubricType,
  RunReport,
  ScenarioEvidence,
  Spec,
  Verdict,
  WeightSlice,
} from "./types.js";
import { KIT_VERSION, MIN_COVERAGE_PCT } from "./config.js";

const VERDICT_POINTS: Record<Verdict, number | null> = {
  pass: 1,
  partial: 0.5,
  fail: 0,
  not_found: 0,
  cannot_judge: null, // excluded from the denominator; routed to manual queue
};

function verdictPoints(verdict: Verdict): number | null {
  if (!Object.hasOwn(VERDICT_POINTS, verdict)) {
    throw new Error(`Unsupported persisted verdict: ${String(verdict)}`);
  }
  return VERDICT_POINTS[verdict];
}

function reportableCoveragePct(
  spec: Spec,
  judgeable: number,
  pendingManual: readonly string[],
  items: readonly JudgedItem[],
): number {
  const pending = new Set(pendingManual);
  const byId = new Map(items.map((item) => [item.id, item]));
  const pendingAutoPartialWeight = spec.rubric.reduce((sum, rubric) => {
    if (rubric.testability !== "auto-partial" || !pending.has(rubric.id)) {
      return sum;
    }
    const item = byId.get(rubric.id);
    return item && item.verdict !== "cannot_judge" ? sum + rubric.weight : sum;
  }, 0);
  const reportableJudgeable = Math.max(0, judgeable - pendingAutoPartialWeight);
  const totalWeight = spec.rubric.reduce((sum, rubric) => sum + rubric.weight, 0);
  return totalWeight > 0
    ? Math.round((reportableJudgeable / totalWeight) * 1000) / 10
    : 0;
}

/** Accumulates earned/judgeable/total weight for one slice, then finalises it. */
class Slice {
  earned = 0;
  judgeable = 0;
  totalWeight = 0;
  add(weight: number, points: number | null) {
    this.totalWeight += weight;
    if (points === null) return;
    this.judgeable += weight;
    this.earned += points * weight;
  }
  finish(): WeightSlice {
    return {
      earned: this.earned,
      judgeable: this.judgeable,
      totalWeight: this.totalWeight,
      pct: this.judgeable > 0 ? Math.round((this.earned / this.judgeable) * 1000) / 10 : null,
      coveragePct:
        this.totalWeight > 0 ? Math.round((this.judgeable / this.totalWeight) * 1000) / 10 : 0,
    };
  }
}

function finishSlices(slices: Map<RubricType, Slice>): Partial<Record<RubricType, WeightSlice>> {
  const out: Partial<Record<RubricType, WeightSlice>> = {};
  for (const [type, slice] of slices) out[type] = slice.finish();
  return out;
}

/**
 * Re-slice an area's rubric by problem type. Derived from the spec plus current
 * verdicts, so it stays correct after manual verdicts are merged in.
 */
function sliceByType(spec: Spec, items: JudgedItem[]): Partial<Record<RubricType, WeightSlice>> {
  const byId = new Map(items.map((i) => [i.id, i]));
  const slices = new Map<RubricType, Slice>();
  for (const r of spec.rubric) {
    let s = slices.get(r.type);
    if (!s) slices.set(r.type, (s = new Slice()));
    const item = byId.get(r.id);
    s.add(r.weight, item ? verdictPoints(item.verdict) : null);
  }
  return finishSlices(slices);
}

export function scoreArea(
  spec: Spec,
  judgement: AreaJudgement,
  evidence: ScenarioEvidence[],
  sensitiveValues: Iterable<string> = [],
): AreaScore {
  let earned = 0;
  let judgeable = 0;
  const pendingManual: string[] = [];
  const items = judgement.items.map((item) => ({
    ...item,
    reasoning: redactKnownValues(item.reasoning, sensitiveValues),
    evidence_refs: item.evidence_refs.map((ref) =>
      redactKnownValues(ref, sensitiveValues),
    ),
  }));
  const byId = new Map(items.map((item) => [item.id, item]));

  for (const r of spec.rubric) {
    if (r.testability === "manual") {
      pendingManual.push(r.id);
      continue;
    }
    const item = byId.get(r.id);
    const points = item ? verdictPoints(item.verdict) : null;
    if (points === null || item === undefined) {
      pendingManual.push(r.id); // cannot_judge → human follow-up
      continue;
    }
    judgeable += r.weight;
    earned += points * r.weight;
    // auto-partial items also get a manual follow-up for the unverifiable half
    if (r.testability === "auto-partial" && r.manual_instructions) {
      pendingManual.push(r.id);
    }
  }

  const totalWeight = spec.rubric.reduce((s, r) => s + r.weight, 0);
  const pct = judgeable > 0 ? Math.round((earned / judgeable) * 1000) / 10 : null;
  const coveragePct =
    totalWeight > 0 ? Math.round((judgeable / totalWeight) * 1000) / 10 : 0;
  const reportableCoverage = reportableCoveragePct(
    spec,
    judgeable,
    pendingManual,
    items,
  );
  return {
    area: spec.area,
    title: spec.title,
    optional: Boolean(spec.optional),
    areaWeight: spec.area_weight,
    earned,
    judgeable,
    totalWeight,
    byType: sliceByType(spec, items),
    pct,
    coveragePct,
    reportableCoveragePct: reportableCoverage,
    coverageWarning:
      reportableCoverage < 100
        ? `Incomplete reportability: ${reportableCoverage}% complete after pending manual halves (${coveragePct}% evidence coverage); the ${pct === null ? "n/a" : `${pct}%`} area score is provisional.`
        : null,
    pendingManual,
    items,
    defects: judgement.defects.map((defect) => ({
      ...defect,
      description: redactKnownValues(defect.description, sensitiveValues),
      where: redactKnownValues(defect.where, sensitiveValues),
    })),
    notes: redactKnownValues(judgement.area_notes, sensitiveValues),
    scenarios: evidence.map((scenario) =>
      redactScenarioEvidenceWithValues(scenario, sensitiveValues),
    ),
  };
}

/**
 * Overall score = area-weighted mean of area percentages, renormalised over the
 * areas actually present in the run. Weighting by area_weight (not by summed
 * rubric weight) keeps the score independent of how verbosely each spec was
 * authored, and renormalising keeps a partial run (--areas) on a 0-100 scale.
 *
 * Coverage is area-weighted the same way, so an area contributes to coverage in
 * the same proportion it contributes to the score.
 */
function aggregate(areas: AreaScore[]): { pct: number | null; coveragePct: number } {
  const scored = areas.filter((a) => a.pct !== null);
  const scoredWeight = scored.reduce((s, a) => s + a.areaWeight, 0);
  const presentWeight = areas.reduce((s, a) => s + a.areaWeight, 0);
  const pct =
    scoredWeight > 0
      ? Math.round((scored.reduce((s, a) => s + a.pct! * a.areaWeight, 0) / scoredWeight) * 10) / 10
      : null;
  const coveragePct =
    presentWeight > 0
      ? Math.round(
          (areas.reduce((s, a) => s + a.coveragePct * a.areaWeight, 0) / presentWeight) * 10,
        ) / 10
      : 0;
  return { pct, coveragePct };
}

/** Types cut across areas, so pool them by raw rubric weight, not area weight. */
function poolByType(areas: AreaScore[]): Partial<Record<RubricType, WeightSlice>> {
  const pooled = new Map<RubricType, Slice>();
  for (const a of areas) {
    for (const [type, s] of Object.entries(a.byType) as [RubricType, WeightSlice][]) {
      let acc = pooled.get(type);
      if (!acc) pooled.set(type, (acc = new Slice()));
      acc.earned += s.earned;
      acc.judgeable += s.judgeable;
      acc.totalWeight += s.totalWeight;
    }
  }
  return finishSlices(pooled);
}

export function buildReport(opts: {
  targetUrl: string;
  startedAt: string;
  finishedAt?: string;
  models: { agent: string; judge: string };
  areas: AreaScore[];
  evaluator?: EvaluatorFingerprint;
}): RunReport {
  const { targetUrl, startedAt, models, areas } = opts;
  const required = areas.filter((a) => !a.optional);
  const { pct: overallPct, coveragePct: coverage } = aggregate(required);
  const requiredAreaWeight = required.reduce(
    (sum, area) => sum + area.areaWeight,
    0,
  );
  const reportableCoverage =
    requiredAreaWeight > 0
      ? Math.round(
          (required.reduce(
            (sum, area) =>
              sum + area.reportableCoveragePct * area.areaWeight,
            0,
          ) /
            requiredAreaWeight) *
            10,
        ) / 10
      : 0;
  return {
    targetUrl: redactUrl(targetUrl),
    startedAt,
    finishedAt: opts.finishedAt ?? new Date().toISOString(),
    kitVersion: KIT_VERSION,
    models,
    areas,
    overallPct,
    overallCoveragePct: coverage,
    overallReportableCoveragePct: reportableCoverage,
    coverageWarning:
      reportableCoverage < 100
        ? `Incomplete reportability: ${reportableCoverage}% of rubric weight is complete after pending manual halves (${coverage}% evidence coverage); the ${overallPct === null ? "n/a" : `${overallPct}%`} overall score is provisional.`
        : null,
    byType: poolByType(required),
    scoreWithheld: coverage < MIN_COVERAGE_PCT,
    manualPending: areas.reduce((s, a) => s + a.pendingManual.length, 0),
    manualVerificationComplete: areas.every((area) => area.pendingManual.length === 0),
    ...(opts.evaluator ? { evaluator: opts.evaluator } : {}),
  };
}

// ---------------------------------------------------------------------------
// Manual verification queue
// ---------------------------------------------------------------------------

const ManualResultSchema = z
  .object({
    verdict: z.string(),
    notes: z.string().optional(),
    evidence_refs: z.array(z.string()).optional(),
  })
  .strict();
const ManualResultsSchema = z.record(ManualResultSchema);
type ManualResult = z.infer<typeof ManualResultSchema>;

function removeEmptyParents(startPath: string, stopPath: string): void {
  let current = path.dirname(startPath);
  while (current !== stopPath) {
    try {
      fs.rmdirSync(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

interface ManualEvidenceMove {
  source: string;
  destination: string;
  safeRef: string;
  sourceDevice: number;
  sourceInode: number;
}

interface ManualEvidencePlan {
  refsByRubric: Record<string, string[]>;
  moves: ManualEvidenceMove[];
}

function planManualEvidence(
  runDir: string,
  manual: Record<string, ManualResult>,
  sensitiveValues: Iterable<string>,
): ManualEvidencePlan {
  const evidenceDir = path.join(runDir, "manual-evidence");
  const plannedBySource = new Map<string, ManualEvidenceMove>();
  const reservedDestinations = new Set<string>();
  const moves: ManualEvidenceMove[] = [];
  const refsByRubric: Record<string, string[]> = {};

  for (const [rubricId, entry] of Object.entries(manual)) {
    refsByRubric[rubricId] = (entry.evidence_refs ?? []).map((ref, index) => {
      const resolved = resolveContainedRunFile(
        runDir,
        ref,
        `manual-results.json: ${rubricId} evidence path`,
      );
      const normalized = resolved.relativePath;
      if (redactKnownValues(normalized, sensitiveValues) === normalized) {
        return normalized;
      }
      const existing = plannedBySource.get(resolved.absolutePath);
      if (existing) return existing.safeRef;
      const safeRubricId =
        rubricId.replace(/[^a-z0-9-]+/gi, "-").toLowerCase() || "manual";
      const extension = path.extname(resolved.absolutePath);
      let suffix = index + 1;
      let destination = path.join(
        evidenceDir,
        `${safeRubricId}-${String(suffix).padStart(3, "0")}${extension}`,
      );
      while (
        fs.existsSync(destination) ||
        reservedDestinations.has(destination)
      ) {
        suffix += 1;
        destination = path.join(
          evidenceDir,
          `${safeRubricId}-${String(suffix).padStart(3, "0")}${extension}`,
        );
      }
      const move = {
        source: resolved.absolutePath,
        destination,
        safeRef: path.relative(runDir, destination).split(path.sep).join("/"),
        sourceDevice: fs.statSync(resolved.absolutePath).dev,
        sourceInode: fs.statSync(resolved.absolutePath).ino,
      };
      plannedBySource.set(resolved.absolutePath, move);
      reservedDestinations.add(destination);
      moves.push(move);
      return move.safeRef;
    });
  }
  return { refsByRubric, moves };
}

function commitManualEvidencePlan(
  runDir: string,
  manualPath: string,
  manual: Record<string, ManualResult>,
  plan: ManualEvidencePlan,
): void {
  const applied: ManualEvidenceMove[] = [];
  try {
    if (plan.moves.length > 0) {
      ensureOwnerOnlyDir(path.join(runDir, "manual-evidence"));
    }
    for (const move of plan.moves) {
      const fd = fs.openSync(
        move.source,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
      );
      try {
        const current = fs.fstatSync(fd);
        if (
          !current.isFile() ||
          current.dev !== move.sourceDevice ||
          current.ino !== move.sourceInode
        ) {
          throw new Error(
            `Manual evidence changed after validation: ${move.source}`,
          );
        }
      } finally {
        fs.closeSync(fd);
      }
      // Node exposes no fd-relative rename. The private 0700 staging root
      // prevents cross-user replacement between this no-follow check and
      // rename; a malicious same-user process remains the documented TOCTOU
      // boundary and causes final verification/rollback rather than partial
      // source-run mutation.
      fs.renameSync(move.source, move.destination);
      applied.push(move);
      enforceOwnerOnlyFile(move.destination);
    }
    replaceOwnerOnlyFileSync(manualPath, JSON.stringify(manual, null, 2));
  } catch (error) {
    for (const move of applied.reverse()) {
      if (fs.existsSync(move.destination) && !fs.existsSync(move.source)) {
        fs.renameSync(move.destination, move.source);
        enforceOwnerOnlyFile(move.source);
      }
    }
    throw error;
  }
  const realRunDir = fs.realpathSync(runDir);
  for (const move of plan.moves) removeEmptyParents(move.source, realRunDir);
}

function commitSanitizedManualResults(
  runDir: string,
  manual: Record<string, ManualResult>,
  sensitiveValues: Iterable<string>,
): Record<string, ManualResult> {
  const manualPlan = planManualEvidence(runDir, manual, sensitiveValues);
  const redacted: Record<string, ManualResult> = Object.fromEntries(
    Object.entries(manual).map(([rubricId, entry]) => [
      rubricId,
      {
        ...entry,
        ...(entry.notes
          ? { notes: redactKnownValues(entry.notes, sensitiveValues) }
          : {}),
        evidence_refs: manualPlan.refsByRubric[rubricId] ?? [],
      },
    ]),
  );
  commitManualEvidencePlan(
    runDir,
    path.join(runDir, "manual-results.json"),
    redacted,
    manualPlan,
  );
  return redacted;
}

export function sanitizeManualResultsFile(
  runDir: string,
  sensitiveValues: Iterable<string>,
): Record<string, ManualResult> | null {
  const manualPath = path.join(runDir, "manual-results.json");
  if (!fs.existsSync(manualPath)) return null;
  const parsed = ManualResultsSchema.safeParse(
    JSON.parse(fs.readFileSync(manualPath, "utf8")),
  );
  if (!parsed.success) {
    throw new Error(
      `${manualPath} does not match the manual-results schema:\n${parsed.error.issues
        .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
        .join("\n")}`,
    );
  }
  return commitSanitizedManualResults(runDir, parsed.data, sensitiveValues);
}

export function writeManualChecklist(
  runDir: string,
  specs: Spec[],
  report: RunReport,
  sensitiveValues: Iterable<string> = [],
): void {
  const lines: string[] = [
    `# Manual verification checklist`,
    ``,
    `Target: ${report.targetUrl}`,
    `Run: ${runDir}`,
    ``,
    `These rubric items could not be verified automatically (or only half-verified).`,
    `A manual verdict replaces the whole criterion, including any prior auto-partial verdict and its full weight.`,
    `It does not add points to or average with the automatic verdict.`,
    `For each item: perform the check, then record the result in \`manual-results.json\``,
    `with any supporting files listed as run-relative paths in \`evidence_refs\`.`,
    `and run \`pnpm run finalize -- --run ${runDir}\` to fold it into the final score.`,
    ``,
  ];
  const template: Record<string, ManualResult> = {};

  for (const area of report.areas) {
    const spec = specs.find((s) => s.area === area.area);
    if (!spec) continue;
    const supplemental = spec.supplemental_manual_checks ?? [];
    if (area.pendingManual.length === 0 && supplemental.length === 0) continue;
    lines.push(`## ${area.title}`, ``);
    for (const id of area.pendingManual) {
      const r = spec.rubric.find((x) => x.id === id);
      if (!r) continue;
      const auto = area.items.find((i) => i.id === id);
      lines.push(
        `### ${r.id} (weight ${r.weight}) — ${r.criterion}`,
        ``,
        `- Pass when: ${r.pass_criteria}`,
        r.manual_instructions ? `- How to verify: ${r.manual_instructions}` : `- How to verify: (agent could not reach this — verify by hand: ${r.evidence ?? r.pass_criteria})`,
        auto ? `- Auto-judge said: ${auto.verdict} — ${auto.reasoning}` : ``,
        ``,
      );
      template[r.id] = {
        verdict: "pass | partial | fail | not_found",
        notes: "",
        evidence_refs: [],
      };
    }
    if (supplemental.length > 0) {
      lines.push(`### Separate non-scoring manual checks`, ``);
      for (const check of supplemental) {
        lines.push(
          `#### ${check.id} — ${check.title}`,
          ``,
          `${check.instructions}`,
          ``,
        );
      }
    }
  }

  writeOwnerOnlyFile(path.join(runDir, "manual-checklist.md"), lines.join("\n"));
  // Merge new pending items into the results template without clobbering
  // anything a human already filled in (the checklist is rewritten after
  // every area and again on finalize).
  const resultsPath = path.join(runDir, "manual-results.json");
  let existing: Record<string, ManualResult> = {};
  if (fs.existsSync(resultsPath)) {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(resultsPath, "utf8"));
    } catch (error) {
      throw new Error(
        `${resultsPath} is invalid JSON and was preserved: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const parsed = ManualResultsSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(
        `${resultsPath} does not match the manual results schema and was preserved:\n${parsed.error.issues
          .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
          .join("\n")}`,
      );
    }
    existing = parsed.data;
  }
  const pendingExisting = Object.fromEntries(
    Object.entries(existing).filter(([rubricId]) =>
      Object.hasOwn(template, rubricId),
    ),
  );
  commitSanitizedManualResults(
    runDir,
    { ...template, ...pendingExisting },
    sensitiveValues,
  );
}

/** Merge human manual-results.json verdicts into the report and rescore. */
function finalizeRunContents(
  runDir: string,
  specs: Spec[],
  sensitiveValues: Iterable<string>,
  evaluator: EvaluatorFingerprint,
): RunReport {
  const report: RunReport = JSON.parse(
    fs.readFileSync(path.join(runDir, "report.json"), "utf8"),
  );
  report.areas = report.areas.map((area) => {
    const spec = specs.find((candidate) => candidate.area === area.area);
    return {
      ...area,
      items: area.items.map((item) => ({
        ...item,
        reasoning: redactKnownValues(item.reasoning, sensitiveValues),
        evidence_refs: item.evidence_refs.map((ref) =>
          redactKnownValues(ref, sensitiveValues),
        ),
      })),
      defects: area.defects.map((defect) => ({
        ...defect,
        description: redactKnownValues(defect.description, sensitiveValues),
        where: redactKnownValues(defect.where, sensitiveValues),
      })),
      notes: redactKnownValues(area.notes, sensitiveValues),
      scenarios: spec
        ? loadAreaEvidence(runDir, spec, sensitiveValues, area.scenarios)
        : area.scenarios.map((scenario) =>
            redactScenarioEvidenceWithValues(scenario, sensitiveValues),
          ),
    };
  });
  report.targetUrl = redactKnownValues(report.targetUrl, sensitiveValues);
  const manualPath = path.join(runDir, "manual-results.json");
  if (!fs.existsSync(manualPath)) {
    throw new Error(`No manual-results.json in ${runDir}`);
  }
  const parsedManual = ManualResultsSchema.safeParse(
    JSON.parse(fs.readFileSync(manualPath, "utf8")),
  );
  if (!parsedManual.success) {
    throw new Error(
      `${manualPath} does not match the manual results schema:\n${parsedManual.error.issues
        .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
        .join("\n")}`,
    );
  }
  const pendingEverywhere = new Set(report.areas.flatMap((a) => a.pendingManual));
  const validRubricIds = new Set(
    specs.flatMap((spec) => spec.rubric.map((rubric) => rubric.id)),
  );
  const applicableManual: Record<string, ManualResult> = {};
  for (const [key, entry] of Object.entries(parsedManual.data)) {
    if (!pendingEverywhere.has(key) || !validRubricIds.has(key)) {
      console.warn(
        `manual-results.json entry "${key}" is not pending (already finalized, or unknown id) — ignored. Update the area's judgement file and run rescore to correct an already-finalized verdict.`,
      );
      continue;
    }
    applicableManual[key] = entry;
  }
  const manual = commitSanitizedManualResults(
    runDir,
    applicableManual,
    sensitiveValues,
  );

  for (const area of report.areas) {
    const spec = specs.find((s) => s.area === area.area);
    if (!spec) continue;
    const remaining: string[] = [];
    for (const id of area.pendingManual) {
      const entry = manual[id];
      const verdict = entry?.verdict?.trim().toLowerCase() as Verdict | undefined;
      if (
        !verdict ||
        !Object.hasOwn(VERDICT_POINTS, verdict) ||
        verdictPoints(verdict) === null
      ) {
        if (entry?.verdict && !entry.verdict.includes("|")) {
          console.warn(
            `manual-results.json: unrecognized verdict "${entry.verdict}" for ${id} — expected pass | partial | fail | not_found. Left pending.`,
          );
        }
        remaining.push(id);
        continue;
      }
      const evidenceRefs = entry.evidence_refs ?? [];
      const r = spec.rubric.find((x) => x.id === id)!;
      const prior = area.items.find((i) => i.id === id);
      if (
        r.testability === "auto-partial" &&
        prior &&
        verdictPoints(prior.verdict) !== null
      ) {
        // Item was already scored from its auto half; the human verdict on the
        // real-world half overrides those points rather than adding weight.
        area.earned +=
          ((verdictPoints(verdict) as number) -
            (verdictPoints(prior.verdict) as number)) *
          r.weight;
      } else {
        area.judgeable += r.weight;
        area.earned += (verdictPoints(verdict) as number) * r.weight;
      }
      const judged: JudgedItem = {
        id,
        verdict,
        confidence: "high",
        reasoning: `Manual whole-criterion replacement: ${redactKnownValues(entry.notes ?? "(no notes)", sensitiveValues)}`,
        evidence_refs: evidenceRefs.length > 0 ? evidenceRefs : ["manual"],
      };
      const existing = area.items.findIndex((i) => i.id === id);
      if (existing >= 0) area.items[existing] = judged;
      else area.items.push(judged);
    }
    area.pendingManual = remaining;
    area.pct = area.judgeable > 0 ? Math.round((area.earned / area.judgeable) * 1000) / 10 : null;
    area.coveragePct =
      area.totalWeight > 0 ? Math.round((area.judgeable / area.totalWeight) * 1000) / 10 : 0;
    area.reportableCoveragePct = reportableCoveragePct(
      spec,
      area.judgeable,
      area.pendingManual,
      area.items,
    );
    area.coverageWarning =
      area.reportableCoveragePct < 100
        ? `Incomplete reportability: ${area.reportableCoveragePct}% complete after pending manual halves (${area.coveragePct}% evidence coverage); the ${area.pct === null ? "n/a" : `${area.pct}%`} area score is provisional.`
        : null;
    area.byType = sliceByType(spec, area.items);
  }

  const required = report.areas.filter((a) => !a.optional);
  const agg = aggregate(required);
  report.overallPct = agg.pct;
  report.overallCoveragePct = agg.coveragePct;
  const requiredAreaWeight = required.reduce(
    (sum, area) => sum + area.areaWeight,
    0,
  );
  report.overallReportableCoveragePct =
    requiredAreaWeight > 0
      ? Math.round(
          (required.reduce(
            (sum, area) =>
              sum + area.reportableCoveragePct * area.areaWeight,
            0,
          ) /
            requiredAreaWeight) *
            10,
        ) / 10
      : 0;
  report.coverageWarning =
    report.overallReportableCoveragePct < 100
      ? `Incomplete reportability: ${report.overallReportableCoveragePct}% of rubric weight is complete after pending manual halves (${report.overallCoveragePct}% evidence coverage); the ${report.overallPct === null ? "n/a" : `${report.overallPct}%`} overall score is provisional.`
      : null;
  report.byType = poolByType(required);
  report.scoreWithheld = report.overallCoveragePct < MIN_COVERAGE_PCT;
  report.manualPending = report.areas.reduce((s, a) => s + a.pendingManual.length, 0);
  report.manualVerificationComplete = report.manualPending === 0;
  report.evaluator = evaluator;

  writeOwnerOnlyFile(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
  writeHtmlReport(runDir, report);
  // Regenerate the checklist so it reflects only the still-pending items.
  writeManualChecklist(runDir, specs, report, sensitiveValues);
  return report;
}

function copyRunToPrivateStaging(runDir: string, stagingDir: string): void {
  fs.mkdirSync(stagingDir, { mode: 0o700 });
  fs.chmodSync(stagingDir, 0o700);
  for (const child of fs.readdirSync(runDir)) {
    fs.cpSync(path.join(runDir, child), path.join(stagingDir, child), {
      recursive: true,
      preserveTimestamps: true,
    });
  }
}

export function finalizeReport(
  runDir: string,
  specs: Spec[],
  sensitiveValues: Iterable<string> = [],
): RunReport {
  const evaluator = assertPinnedEvaluatorTree(
    runDir,
    "finalize",
    undefined,
    { harden: false },
  );
  const transactionDir = path.join(
    path.dirname(runDir),
    `.finalize-${randomUUID()}`,
  );
  const stagingDir = path.join(transactionDir, "staging");
  const originalHold = path.join(transactionDir, "original");
  fs.mkdirSync(transactionDir, { mode: 0o700 });
  fs.chmodSync(transactionDir, 0o700);
  try {
    copyRunToPrivateStaging(runDir, stagingDir);
    const report = finalizeRunContents(
      stagingDir,
      specs,
      sensitiveValues,
      evaluator,
    );
    hardenArtifactTree(stagingDir);
    fs.renameSync(runDir, originalHold);
    try {
      fs.renameSync(stagingDir, runDir);
    } catch (error) {
      fs.renameSync(originalHold, runDir);
      throw error;
    }
    try {
      hardenArtifactTree(originalHold);
      fs.rmSync(originalHold, { recursive: true, force: true });
    } catch (error) {
      const failedInstall = path.join(transactionDir, "failed-finalized");
      fs.renameSync(runDir, failedInstall);
      fs.renameSync(originalHold, runDir);
      fs.rmSync(failedInstall, { recursive: true, force: true });
      throw error;
    }
    fs.rmSync(transactionDir, { recursive: true, force: true });
    return report;
  } catch (error) {
    fs.rmSync(transactionDir, { recursive: true, force: true });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// HTML report
// ---------------------------------------------------------------------------

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const safeHttpUrl = (rawUrl: string): string | null => {
  try {
    const url = new URL(rawUrl);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
};

function assertFiniteNumber(
  value: unknown,
  label: string,
  nullable = false,
): asserts value is number | null {
  if (nullable && value === null) return;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number${nullable ? " or null" : ""}`);
  }
}

function assertWeightSliceNumbers(slice: WeightSlice, label: string): void {
  assertFiniteNumber(slice.earned, `${label}.earned`);
  assertFiniteNumber(slice.judgeable, `${label}.judgeable`);
  assertFiniteNumber(slice.totalWeight, `${label}.totalWeight`);
  assertFiniteNumber(slice.pct, `${label}.pct`, true);
  assertFiniteNumber(slice.coveragePct, `${label}.coveragePct`);
}

function assertReportNumbers(report: RunReport): void {
  assertFiniteNumber(report.overallPct, "report.overallPct", true);
  assertFiniteNumber(report.overallCoveragePct, "report.overallCoveragePct");
  assertFiniteNumber(
    report.overallReportableCoveragePct,
    "report.overallReportableCoveragePct",
  );
  assertFiniteNumber(report.manualPending, "report.manualPending");
  for (const [type, slice] of Object.entries(report.byType)) {
    if (slice) assertWeightSliceNumbers(slice, `report.byType.${type}`);
  }
  report.areas.forEach((area, areaIndex) => {
    assertFiniteNumber(area.areaWeight, `report.areas.${areaIndex}.areaWeight`);
    assertWeightSliceNumbers(area, `report.areas.${areaIndex}`);
    assertFiniteNumber(
      area.reportableCoveragePct,
      `report.areas.${areaIndex}.reportableCoveragePct`,
    );
    for (const [type, slice] of Object.entries(area.byType)) {
      if (slice) {
        assertWeightSliceNumbers(
          slice,
          `report.areas.${areaIndex}.byType.${type}`,
        );
      }
    }
    area.scenarios.forEach((scenario, scenarioIndex) => {
      assertFiniteNumber(
        scenario.turns,
        `report.areas.${areaIndex}.scenarios.${scenarioIndex}.turns`,
      );
      scenario.screenshots.forEach((screenshot, screenshotIndex) => {
        assertFiniteNumber(
          screenshot.turn,
          `report.areas.${areaIndex}.scenarios.${scenarioIndex}.screenshots.${screenshotIndex}.turn`,
        );
      });
    });
  });
}

function hydrateReportabilityFields(report: RunReport): void {
  for (const area of report.areas) {
    if (
      typeof area.reportableCoveragePct !== "number" ||
      !Number.isFinite(area.reportableCoveragePct)
    ) {
      area.reportableCoveragePct =
        area.pendingManual.length > 0
          ? Math.min(area.coveragePct, 99.9)
          : area.coveragePct;
    }
  }
  if (
    typeof report.overallReportableCoveragePct !== "number" ||
    !Number.isFinite(report.overallReportableCoveragePct)
  ) {
    const required = report.areas.filter((area) => !area.optional);
    const totalWeight = required.reduce(
      (sum, area) => sum + area.areaWeight,
      0,
    );
    report.overallReportableCoveragePct =
      totalWeight > 0
        ? Math.round(
            (required.reduce(
              (sum, area) =>
                sum + area.reportableCoveragePct * area.areaWeight,
              0,
            ) /
              totalWeight) *
              10,
          ) / 10
        : 0;
  }
  if (
    report.overallReportableCoveragePct < 100 &&
    !report.coverageWarning
  ) {
    report.coverageWarning =
      `Incomplete reportability: ${report.overallReportableCoveragePct}% complete after pending manual halves ` +
      `(${report.overallCoveragePct}% evidence coverage); the ${
        report.overallPct === null ? "n/a" : `${report.overallPct}%`
      } overall score is provisional.`;
  }
}

const VERDICT_COLOR: Record<string, string> = {
  pass: "#1a7f37",
  partial: "#9a6700",
  fail: "#cf222e",
  not_found: "#cf222e",
  cannot_judge: "#6e7781",
};

const TYPE_BLURB: Record<RubricType, string> = {
  exists: "the capability is present and reachable at all",
  crud: "create or edit something and it persists",
  roundtrip: "what one role wrote is what another role reads",
  handoff: "data crosses a module boundary without re-entry",
  rule: "a stated constraint is actually enforced",
  scoping: "a role sees exactly what it should, and nothing more",
  bulk: "operations at scale — import, bulk email, export",
  "side-effect": "egress the browser cannot observe (real email, calendar files)",
  depth: "differentiators and polish beyond the core loop",
};

/**
 * Score by problem type. Clones cluster on exists/crud and fall over on
 * rule/scoping/handoff, so this cut is usually more discriminating between
 * submissions than the per-area table.
 */
function typeTableHtml(byType: Partial<Record<RubricType, WeightSlice>>): string {
  const rows = (Object.entries(byType) as [RubricType, WeightSlice][])
    .filter(([, s]) => s.totalWeight > 0)
    .sort((a, b) => (a[1].pct ?? -1) - (b[1].pct ?? -1))
    .map(
      ([type, s]) => `<tr>
      <td><code>${esc(type)}</code><br><small>${esc(TYPE_BLURB[type] ?? "")}</small></td>
      <td>${s.pct === null ? "—" : s.pct + "%"}</td>
      <td class="${s.coveragePct < 60 ? "lowcov" : ""}">${s.coveragePct}%</td>
      <td>${s.earned.toFixed(1)} / ${s.judgeable} of ${s.totalWeight}</td>
    </tr>`,
    )
    .join("");
  if (!rows) return "";
  return `<h2>By problem type</h2>
  <p>The same points cut by <em>what kind of problem</em> each item probes, pooled across required areas and ordered worst-first. Weakest rows are where this submission actually differs from a competent CRUD app.</p>
  <table><thead><tr><th>Type</th><th>Score</th><th>Coverage</th><th>Weighted points</th></tr></thead><tbody>${rows}</tbody></table>`;
}

export function writeHtmlReport(runDir: string, report: RunReport): void {
  hydrateReportabilityFields(report);
  assertReportNumbers(report);
  const targetHref = safeHttpUrl(report.targetUrl);
  const areaRows = report.areas
    .map(
      (a) => `
    <tr>
      <td data-label="Area"><a href="#${esc(a.area)}">${esc(a.title)}</a>${a.optional ? " <em>(optional)</em>" : ""}</td>
      <td data-label="Weight">${a.optional ? "—" : a.areaWeight}</td>
      <td data-label="Score">${a.pct === null ? "—" : a.pct + "%"}</td>
      <td data-label="Evidence coverage" class="${a.coveragePct < 60 ? "lowcov" : ""}">${a.coveragePct}%</td>
      <td data-label="Reportable coverage" class="${a.reportableCoveragePct < 100 ? "lowcov" : ""}">${a.reportableCoveragePct}%</td>
      <td data-label="Weighted points">${a.earned.toFixed(1)} / ${a.judgeable} of ${a.totalWeight}</td>
      <td data-label="Manual pending">${a.pendingManual.length}</td>
      <td data-label="Defects">${a.defects.length}</td>
    </tr>`,
    )
    .join("");

  const areaSections = report.areas
    .map((a) => {
      const items = a.items
        .map(
          (i) => `
        <tr>
          <td>${esc(i.id)}</td>
          <td style="color:${VERDICT_COLOR[i.verdict] ?? "#000"};font-weight:600">${esc(i.verdict)}</td>
          <td>${esc(i.confidence)}</td>
          <td>${esc(i.reasoning)}<br><small>${esc(i.evidence_refs.join(", "))}</small></td>
        </tr>`,
        )
        .join("");
      const defects = a.defects
        .map((d) => `<li><strong>[${esc(d.severity)}]</strong> ${esc(d.description)} <em>(${esc(d.where)})</em></li>`)
        .join("");
      const scenarios = a.scenarios
        .map((ev) => {
          const shots = ev.screenshots
            .map((s) => {
              const resolved = resolveScreenshotPath(runDir, ev.scenarioId, s.path);
              if (!resolved) return "";
              const href = esc(resolved.href);
              return `<figure><a href="${href}"><img loading="lazy" src="${href}" width="320"></a><figcaption>${esc(s.label)} (turn ${s.turn})</figcaption></figure>`;
            })
            .join("");
          return `<details><summary><strong>${esc(ev.scenarioId)}</strong> ${esc(ev.scenarioName)} — ${esc(ev.outcome)} (${ev.turns} turns)</summary>
            <p>${esc(ev.summary)}</p>
            ${ev.observations.length ? `<ul>${ev.observations.map((o) => `<li>${esc(o)}</li>`).join("")}</ul>` : ""}
            <div class="shots">${shots}</div>
          </details>`;
        })
        .join("");
      const incomplete = a.scenarios.filter((s) => s.outcome !== "completed");
      const incompleteHtml = incomplete.length
        ? `<p class="warn"><strong>${incomplete.length} of ${a.scenarios.length} scenarios did not complete</strong>, which is usually why coverage here is below 100%:<br>${incomplete
            .map(
              (s) =>
                `<code>${esc(s.scenarioId)}</code> — ${esc(s.outcome)}${s.turns ? ` after ${s.turns} turns` : ""}: ${esc(s.summary.slice(0, 200))}`,
            )
            .join("<br>")}<br><em>Items depending on them are judged <code>cannot_judge</code> and routed to the manual checklist — they are not counted against the submission.</em></p>`
        : "";
      const coverageWarningHtml = a.coverageWarning
        ? `<p class="warn area-coverage"><strong>Incomplete reportability — ${a.reportableCoveragePct}% complete after pending manual halves (${a.coveragePct}% evidence coverage).</strong> The ${a.pct === null ? "n/a" : `${a.pct}%`} area score is provisional and must not be read as complete capability.</p>`
        : "";
      return `
      <section id="${esc(a.area)}">
        <h2>${a.reportableCoveragePct < 100 ? "Provisional score: " : ""}${esc(a.title)} — ${a.pct === null ? "n/a" : a.pct + "%"} <small>(${a.coveragePct}% evidence; ${a.reportableCoveragePct}% reportable)</small></h2>
        ${coverageWarningHtml}
        <p>${esc(a.notes)}</p>
        ${incompleteHtml}
        <table><thead><tr><th>Item</th><th>Verdict</th><th>Confidence</th><th>Reasoning</th></tr></thead><tbody>${items}</tbody></table>
        ${a.pendingManual.length ? `<p><strong>Pending manual verification:</strong> ${a.pendingManual.map(esc).join(", ")} (see manual-checklist.md)</p>` : ""}
        ${defects ? `<h3>Defects</h3><ul>${defects}</ul>` : ""}
        <h3>Scenario evidence</h3>
        ${scenarios}
      </section>`;
    })
    .join("");

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>sbek report — ${esc(report.targetUrl)}</title>
<style>
  body { font: 15px/1.5 -apple-system, system-ui, sans-serif; margin: 2rem auto; max-width: 1100px; padding: 0 1rem; color: #1f2328; }
  table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
  th, td { border: 1px solid #d0d7de; padding: 6px 10px; text-align: left; vertical-align: top; }
  th { background: #f6f8fa; }
  .shots { display: flex; flex-wrap: wrap; gap: 12px; }
  figure { margin: 0; } figcaption { font-size: 12px; color: #57606a; max-width: 320px; }
  .overall { font-size: 2.2rem; font-weight: 700; }
  .cov { font-size: 1rem; font-weight: 600; color: #57606a; margin-left: .75rem; }
  .lowcov { color: #cf222e; font-weight: 700; }
  .withheld { color: #cf222e; }
  .warn { background: #fff8c5; border: 1px solid #d4a72c; padding: .75rem 1rem; border-radius: 6px; }
  section { border-top: 1px solid #d0d7de; margin-top: 2rem; padding-top: 1rem; }
  details { margin: .5rem 0; } summary { cursor: pointer; }
  html { line-break: auto; }
  p, li, figcaption { overflow-wrap: anywhere; }
  @media (max-width: 900px) {
    .cov { display: block; margin: .35rem 0 0; }
  }
  @media (max-width: 640px) {
    body { padding: 0 1rem; }
    .overall { font-size: 1.7rem; }
    table { display: block; max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
    th, td { padding: 6px; font-size: 12px; word-break: normal; }
    table.area-summary, table.area-summary tbody, table.area-summary tr, table.area-summary td { display: block; width: auto; }
    table.area-summary { overflow: visible; }
    table.area-summary thead { display: none; }
    table.area-summary tr { border: 1px solid #d0d7de; border-radius: 6px; margin: 1rem 0; padding: .25rem .75rem; }
    table.area-summary td { display: grid; grid-template-columns: minmax(7rem, 42%) 1fr; gap: .75rem; border: 0; border-bottom: 1px solid #d8dee4; }
    table.area-summary td:last-child { border-bottom: 0; }
    table.area-summary td::before { content: attr(data-label); font-weight: 700; }
  }
</style></head>
<body>
  <h1>SessionBoard Eval Kit report</h1>
  <p>Target: ${targetHref ? `<a href="${esc(targetHref)}">${esc(report.targetUrl)}</a>` : esc(report.targetUrl)}<br>
  Run: ${esc(report.startedAt)} → ${esc(report.finishedAt)} · kit v${esc(report.kitVersion)} · agent ${esc(report.models.agent)} · judge ${esc(report.models.judge)}</p>
  ${
    report.scoreWithheld
      ? `<p class="overall withheld">Score withheld — insufficient coverage
    <span class="cov lowcov">only ${report.overallCoveragePct}% of rubric weight judged</span></p>
  <p class="warn"><strong>No headline score is reported for this run.</strong> A percentage computed over ${report.overallCoveragePct}% of the rubric is not comparable to other submissions and reads far better than it is evidenced. Provisional figure over the judged subset only: <strong>${report.overallPct === null ? "n/a" : report.overallPct + "%"}</strong>. To obtain a reportable score, work through <code>manual-checklist.md</code> and re-run <code>finalize</code>, and/or re-run the evaluation with a higher <code>--max-turns</code> or pre-authenticated personas.</p>`
      : `<p class="overall ${report.overallReportableCoveragePct < 100 ? "withheld" : ""}">${report.overallReportableCoveragePct < 100 ? "Provisional overall" : "Overall"}: ${report.overallPct === null ? "n/a" : report.overallPct + "%"}
    <span class="cov ${report.overallReportableCoveragePct < 100 ? "lowcov" : ""}">${report.overallCoveragePct}% evidence coverage; ${report.overallReportableCoveragePct}% reportable</span></p>
  ${report.coverageWarning ? `<p class="warn"><strong>${esc(report.coverageWarning)}</strong> Read the score only with its coverage; unjudged rubric weight is not evidence of capability.</p>` : `<p><strong>Complete score coverage.</strong> All required rubric weight reached a verdict.</p>`}`
  }
  <p class="${report.manualVerificationComplete ? "" : "warn"}"><strong>Manual verification ${report.manualVerificationComplete ? "complete" : "incomplete"}.</strong> ${report.manualPending} rubric item(s) await manual verification${report.manualVerificationComplete ? "." : " — see <code>manual-checklist.md</code>."} Score coverage and complete manual verification are separate states.</p>
  ${typeTableHtml(report.byType)}
  <table class="area-summary"><thead><tr><th>Area</th><th>Weight</th><th>Score</th><th>Evidence coverage</th><th>Reportable coverage</th><th>Weighted points</th><th>Manual pending</th><th>Defects</th></tr></thead>
  <tbody>${areaRows}</tbody></table>
  ${areaSections}
</body></html>`;

  writeOwnerOnlyFile(path.join(runDir, "report.html"), html);
}
