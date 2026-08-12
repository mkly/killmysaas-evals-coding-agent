/**
 * Lane planning — turning one sequential run into several concurrent ones.
 *
 * A full browse is a long serial walk: eighteen scenarios at roughly eight
 * minutes each is most of an afternoon, and the wall clock is what stops people
 * running the kit twice. The work parallelises, but not at the scenario level:
 *
 *  - Scenarios inside an area are written to follow each other. CFP-S3 verifies
 *    the proposals CFP-S2 submitted; ABS-S3 fills the scorecard ABS-S2 created.
 *    An area is therefore the smallest unit that can be handed to a lane whole.
 *
 *  - Some scenarios write app-wide settings (`mutates_global`). Areas that
 *    share one of those resource names must not run at the same time, and must
 *    keep their spec order, because the specs already assume it.
 *
 * What is left is a bin-packing problem: distribute areas over N lanes, longest
 * first, with conflicting areas glued together. Lanes then run independently,
 * writing into one shared run directory, and the existing judging and scoring
 * path cannot tell the difference.
 */
import type { Spec } from "./types.js";

export interface LaneArea {
  area: string;
  title: string;
  scenarios: string[];
  /** Global resources any scenario in this area writes. */
  resources: string[];
}

export interface Lane {
  id: string;
  areas: LaneArea[];
  scenarioCount: number;
}

export interface LanePlan {
  lanes: Lane[];
  runDir: string;
  /** Areas glued together because they share a global resource. */
  constraints: { resource: string; areas: string[] }[];
  totalScenarios: number;
  /** Longest lane, in scenarios — the run's critical path. */
  criticalPath: number;
}

function laneAreaOf(spec: Spec): LaneArea {
  const resources = [
    ...new Set(spec.scenarios.flatMap((sc) => sc.mutates_global ?? [])),
  ].sort();
  return {
    area: spec.area,
    title: spec.title,
    scenarios: spec.scenarios.map((sc) => sc.id),
    resources,
  };
}

/**
 * Group areas that share a global resource into ordered clusters. Spec order is
 * preserved inside a cluster: it is the order the specs were written to run in,
 * and for the CFP close date it is the difference between a portal that is open
 * when the next area needs it and one that is not.
 */
function cluster(areas: LaneArea[]): { areas: LaneArea[]; resources: string[] }[] {
  const parent = areas.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a: number, b: number) => {
    const [ra, rb] = [find(a), find(b)];
    // Lower index wins so a cluster's root is its earliest area, keeping
    // clusters in spec order relative to each other.
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };

  const byResource = new Map<string, number[]>();
  areas.forEach((a, i) => {
    for (const r of a.resources) byResource.set(r, [...(byResource.get(r) ?? []), i]);
  });
  for (const idxs of byResource.values()) {
    for (let i = 1; i < idxs.length; i++) union(idxs[0], idxs[i]);
  }

  const groups = new Map<number, number[]>();
  areas.forEach((_, i) => {
    const root = find(i);
    groups.set(root, [...(groups.get(root) ?? []), i]);
  });

  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, idxs]) => {
      const members = idxs.sort((a, b) => a - b).map((i) => areas[i]);
      return {
        areas: members,
        resources: [...new Set(members.flatMap((m) => m.resources))].sort(),
      };
    });
}

export function planLanes(specs: Spec[], laneCount: number, runDir: string): LanePlan {
  const areas = specs.map(laneAreaOf);
  const clusters = cluster(areas);

  const constraints: LanePlan["constraints"] = [];
  const byResource = new Map<string, string[]>();
  for (const a of areas) {
    for (const r of a.resources) byResource.set(r, [...(byResource.get(r) ?? []), a.area]);
  }
  for (const [resource, list] of byResource) {
    if (list.length > 1) constraints.push({ resource, areas: list });
  }

  // A cluster cannot be split, so it sets a floor on the critical path however
  // many lanes are asked for. More lanes than clusters would just sit idle.
  const usable = Math.max(1, Math.min(laneCount, clusters.length));
  const lanes: Lane[] = Array.from({ length: usable }, (_, i) => ({
    id: `lane-${i + 1}`,
    areas: [],
    scenarioCount: 0,
  }));

  // Longest cluster first into the emptiest lane: the standard greedy pack, and
  // near-optimal for a handful of bins.
  const sized = clusters
    .map((c) => ({ ...c, size: c.areas.reduce((n, a) => n + a.scenarios.length, 0) }))
    .sort((a, b) => b.size - a.size);

  for (const c of sized) {
    const target = lanes.reduce((min, l) => (l.scenarioCount < min.scenarioCount ? l : min));
    target.areas.push(...c.areas);
    target.scenarioCount += c.size;
  }

  const populated = lanes.filter((l) => l.areas.length > 0);
  return {
    lanes: populated,
    runDir,
    constraints,
    totalScenarios: areas.reduce((n, a) => n + a.scenarios.length, 0),
    criticalPath: Math.max(0, ...populated.map((l) => l.scenarioCount)),
  };
}

/** The prompt one lane agent needs: which areas are its, and the rules it runs under. */
export function laneBrief(plan: LanePlan, lane: Lane): string {
  const others = plan.lanes.filter((l) => l.id !== lane.id);
  return [
    `You are ${lane.id} of ${plan.lanes.length} browsing one sbek eval run in parallel.`,
    ``,
    `Your areas, in this order:`,
    ...lane.areas.map(
      (a) => `  ${a.area}  (${a.scenarios.length} scenarios: ${a.scenarios.join(", ")})`,
    ),
    ``,
    `Run directory: ${plan.runDir}`,
    `Every lane writes into that one directory. Your MCP server must have`,
    `SBEK_RUN_DIR=${plan.runDir} in its environment, and you should pass`,
    `run_dir explicitly on every start_scenario call as well.`,
    ``,
    `Follow the sbek-browse skill (.agents/skills/sbek-browse/SKILL.md in this`,
    `repo) for the browsing itself. The rules below are what changes when other`,
    `lanes are live:`,
    ``,
    `1. Run YOUR areas only, in the order listed, and each area's scenarios in`,
    `   order. They build on each other.`,
    `2. Never reset, reseed, or wipe the application under test. A reset control`,
    `   exists in many submissions and it would destroy every other lane's run.`,
    `3. Change global settings only where your scenario script explicitly says`,
    `   to. Another lane may be depending on the current value.`,
    `4. If start_scenario reports a scenario is claimed by another lane, do not`,
    `   force it — that scenario is not yours. Move to your next one.`,
    `5. Judge nothing. Score nothing. The orchestrator judges each area once`,
    `   every lane is done, in fresh sessions.`,
    ``,
    others.length
      ? `Other lanes are running: ${others.map((l) => `${l.id} (${l.areas.map((a) => a.area).join(", ")})`).join("; ")}.`
      : `You are the only lane.`,
    `Expect the app's data to change under you — those are their edits, not defects.`,
    `Report a defect only when YOUR scenario's own actions produce a wrong result.`,
  ].join("\n");
}

/**
 * The prompt one judge worker needs. Judging parallelises far more simply than
 * browsing — areas share no state, the evidence is already frozen on disk, and
 * a judge only ever writes its own file — so the brief is mostly about the two
 * ways a parallel judge can go wrong: scoring early, and reading someone else's
 * area.
 */
export function judgeLaneBrief(runDir: string, area: string): string {
  return [
    `You are the judge for ONE feature area of a SessionBoard eval run, in a fresh context:`,
    `you did not browse these scenarios, and you judge only from what is on disk.`,
    ``,
    `Run directory: ${runDir}`,
    `Your area:     ${area}`,
    ``,
    `1. Follow the sbek-judge skill (.agents/skills/sbek-judge/SKILL.md in this repo),`,
    `   for THIS AREA ONLY.`,
    `2. Run: npx --no-install tsx src/cli.ts judge-brief --area ${area} --run ${runDir}`,
    `3. Read every screenshot it lists before writing any verdict. The transcript says what`,
    `   was attempted; the images say what actually rendered. Judging from the transcript`,
    `   alone is the failure this whole design exists to prevent.`,
    `4. Submit your verdicts — one item per non-manual rubric id in the brief, no invented`,
    `   ids, every item carrying evidence_refs. Hold the not_found vs cannot_judge line:`,
    `   not_found means the app lacks it, cannot_judge means the run never got there.`,
    ``,
    `   Write your JSON to a scratch file, then submit it:`,
    `     npx --no-install tsx src/cli.ts judge-submit --area ${area} --run ${runDir} --file <your.json>`,
    ``,
    `   Submit rather than writing judgements/${area}.json yourself. It validates the`,
    `   schema while you are still able to fix it, and it refuses to overwrite a judgement`,
    `   another judge already finished. If it refuses, that is the system working: another`,
    `   judge got there first. Do not force past it — report the refusal and stop.`,
    ``,
    `Other workers are live in this directory:`,
    `- Do NOT run score, rescore, or finalize. Scoring happens once, after every area lands.`,
    `- Do NOT browse, and do NOT touch any other area's judgement or any scenario evidence.`,
    `- Submit exactly one judgement, for ${area}, and nothing else.`,
    ``,
    `Finish by printing three lines: the area, the verdict tally, and the most serious defect`,
    `you found in the evaluated application.`,
  ].join("\n");
}

export function renderPlan(plan: LanePlan): string {
  const out: string[] = [];
  out.push(`Run directory: ${plan.runDir}`);
  out.push(
    `${plan.totalScenarios} scenarios over ${plan.lanes.length} lane(s); critical path ${plan.criticalPath} scenarios.`,
  );
  out.push(``);
  for (const lane of plan.lanes) {
    out.push(`${lane.id}  (${lane.scenarioCount} scenarios)`);
    for (const a of lane.areas) {
      const res = a.resources.length ? `  [writes: ${a.resources.join(", ")}]` : "";
      out.push(`  ${a.area.padEnd(22)} ${String(a.scenarios.length).padStart(2)}  ${a.scenarios.join(" ")}${res}`);
    }
  }
  if (plan.constraints.length) {
    out.push(``);
    out.push(`Serialised — these areas write the same app-wide setting, so they share a lane:`);
    for (const c of plan.constraints) {
      out.push(`  ${c.resource}: ${c.areas.join(" -> ")}`);
    }
  }
  const saved = plan.totalScenarios - plan.criticalPath;
  if (saved > 0) {
    out.push(``);
    out.push(
      `Sequentially this run is ${plan.totalScenarios} scenarios long; in lanes the longest path is ` +
        `${plan.criticalPath}, so ${saved} scenarios' worth of wall clock happens concurrently.`,
    );
  }
  return out.join("\n");
}
