import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { loadConfig, newRunDir, parseArgs, KIT_VERSION, MIN_COVERAGE_PCT } from "./config.js";
import { loadFixtures, loadSpecs, selectSpecs } from "./specs.js";
import { captureAuth, hasAuthState } from "./auth.js";
import { initLog, log, closeLog } from "./log.js";
import { runScenario } from "./agent.js";
import { judgeArea } from "./judge.js";
import { buildReport, scoreArea, writeHtmlReport, writeManualChecklist, finalizeReport } from "./report.js";
import {
  evidencePath,
  judgementPath,
  loadAreaEvidence,
  renderEvidence,
  selectScreenshots,
} from "./evidence.js";
import { JUDGE_SYSTEM, JudgementSchema, renderRubric } from "./judgement.js";
import {
  CURRENT_RUN_FILE,
  claimIsStale,
  claimJudge,
  judgeDispatchCount,
  listClaims,
  readCurrentRun,
  readJudgeClaim,
  recordJudgeDispatch,
  releaseJudgeClaim,
  resolveRunDir,
  writeCurrentRun,
} from "./runstate.js";
import { judgeLaneBrief, laneBrief, planLanes, renderPlan } from "./lanes.js";
import { PRESETS, dispatchAll, renderCommands, resolveTemplate } from "./dispatch.js";
import { renderSurvey, survey, writeSurvey } from "./survey.js";
import type { AreaScore, RunReport, ScenarioEvidence } from "./types.js";

const HELP = `sbek — SessionBoard Eval Kit v${KIT_VERSION}

Usage:
  pnpm run sbek -- <command> [flags]

Commands:
  list                         Show feature areas, scenarios, and rubric coverage
  run --url <url>              Evaluate a submission URL
      [--areas a,b,c]          Only these area slugs
      [--scenarios ID,ID]      Only these scenario ids (within the selected areas)
      [--max-turns N]          Cap agent turns per scenario (default 70)
      [--include-optional]     Include optional (extra-credit) areas
      [--resume <run dir>]     Continue a previous run: completed scenarios and
                               scored areas are reused, nothing is re-paid for
      [--config <file>]        Config file (default evalconfig.json)
      [--dry-run]              Validate specs + print the plan; no browser, no API calls
      [--headed]               Show the browser window
      [--agent-model <id>] [--judge-model <id>]
  auth --persona <name>        Sign in once by hand in a real browser window and save
       [--at /login]           the session, so scenarios for that persona start already
       [--click "<text>"]      logged in (for magic-link / OAuth submissions).
       [--url <url>]           --at opens a specific page instead of the site root.
                               --click "<text>" completes a one-click demo login with no
                               human step (headless); omit it for a hands-on login.
                               Personas: organizer | speaker | reviewer | attendee

Run it yourself, inside Claude Code / Codex (no API key, no 'run' command).
The agent already in your session does the browsing and the judging:
  plan --url <url>             Start a run and print the scenario checklist
      [--areas a,b,c] [--scenarios ID,ID] [--include-optional] [--run <dir>]
                               Then drive the browser via the 'sbek' MCP server:
                               start_scenario -> snapshot/click/fill/... -> done
  judge-brief --area <slug>    Print the rubric + evidence + screenshot paths for
      [--run <dir>]            one area, and where to write judgements/<area>.json.
                               Run this in a FRESH session so browsing context
                               cannot bias the verdicts.
  score [--run <dir>]          Validate judgements/*.json and build the report
      [--areas a,b,c]

Run it in parallel. Same specs, same judge, same evidence layout, same report —
score cannot tell a parallel run from a sequential one, and --lanes 1 is the
sequential run. On the shipped specs the critical path drops from 18 scenarios
to 7 (roughly 2.6x), and finished areas are judged while other lanes browse:
  lanes [--lanes N]            Split the areas across N lanes (default 3), write a
      [--run <dir>]            brief per lane, and print the command to start each.
      [--dispatch <how>]       Areas that write the same app-wide setting share a
      [--json]                 lane, in spec order, so the ordering the specs
                               already assume survives being parallelised.
  judge-plan [--run <dir>]     Which areas have complete evidence and are not yet
      [--dispatch <how>]       judged — one fresh session per area. Each area is
      [--rejudge]              claimed as it is dispatched, so re-running this
      [--json]                 while judges are working cannot start a second
                               judge on the same area. Safe to re-run as often
                               as you like. --rejudge re-dispatches areas that
                               are already judged; --release <area> clears a
                               claim left behind by a judge that was killed.
  judge-submit --area <slug>   How a judge submits its verdicts: validates them
      [--run <dir>]            against the schema and REFUSES to overwrite an
      [--file <f>]             area another judge already finished. Reads stdin
      [--force]                when --file is omitted.

  --dispatch decides who launches the workers; no particular terminal,
  multiplexer, or agent CLI is assumed. Omit it and nothing is spawned: the
  commands are printed for you to paste wherever you like. Otherwise pass a
  preset — print | claude | codex | opencode | tmux | iterm | c11 — or your own
  command template containing {brief}, {lane}, {run}, {cwd}.

Cheap triage, before you spend a run:
  survey --url <url>           Does each area exist at all? Crawls navigation via
      [--persona organizer]    agent-browser, matches link labels and URLs against
      [--areas a,b,c]          each area's known vocabulary. No screenshots, no
      [--max-pages N]          judge, ~1% of a run's tokens. Presence, not a score.
      [--run <dir>]            Uses the saved session from 'auth' when there is one.

  rescore --run <dir>          Rebuild report.html/json from a run's stored evidence
                               and judgements (no API calls). Re-run finalize after.
  finalize --run <dir>         Merge manual-results.json into the report and rescore

Environment:
  ANTHROPIC_API_KEY            required for 'run' only — the harness path
                               (plan / judge-brief / score) never calls the API
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.command === "help" || args.command === "--help") {
    console.log(HELP);
    return;
  }

  if (args.command === "list") {
    const specs = loadSpecs();
    for (const s of specs) {
      const auto = s.rubric.filter((r) => r.testability === "auto").length;
      const partial = s.rubric.filter((r) => r.testability === "auto-partial").length;
      const manual = s.rubric.filter((r) => r.testability === "manual").length;
      console.log(
        `${s.area.padEnd(28)} ${s.title.padEnd(34)} ${String(s.scenarios.length).padStart(2)} scenarios  rubric: ${auto} auto / ${partial} partial / ${manual} manual${s.optional ? "  (optional)" : ""}`,
      );
    }
    return;
  }

  if (args.command === "auth") {
    const persona = String(args.flags.persona ?? "");
    if (!persona) throw new Error("auth requires --persona <organizer|speaker|reviewer|attendee>");
    const config = loadConfig(args);
    const startAt = typeof args.flags.at === "string" ? args.flags.at : undefined;
    const autoClick = typeof args.flags.click === "string" ? args.flags.click : undefined;
    const saved = await captureAuth(persona, config, startAt, autoClick);
    console.log(`\nDone. Re-run this command any time the session expires: ${saved}`);
    return;
  }

  if (args.command === "rescore") {
    const runDir = String(args.flags.run ?? "");
    if (!runDir) throw new Error("rescore requires --run <dir>");
    const specs = loadSpecs();
    const prior: RunReport = JSON.parse(fs.readFileSync(path.join(runDir, "report.json"), "utf8"));
    const areas = prior.areas.map((a) => {
      const spec = specs.find((s) => s.area === a.area);
      if (!spec) throw new Error(`No spec for area "${a.area}" — was it renamed or removed?`);
      // Judged verdicts and evidence are both persisted in the report, so the
      // whole report can be rebuilt with current scoring logic, offline.
      return scoreArea(
        spec,
        { area: a.area, items: a.items, defects: a.defects, area_notes: a.notes },
        a.scenarios,
      );
    });
    const rebuilt = buildReport({
      targetUrl: prior.targetUrl,
      startedAt: prior.startedAt,
      models: prior.models,
      areas,
    });
    fs.writeFileSync(path.join(runDir, "report.json"), JSON.stringify(rebuilt, null, 2));
    writeHtmlReport(runDir, rebuilt);
    writeManualChecklist(runDir, specs, rebuilt);
    console.log(
      `Rescored ${runDir}: ${rebuilt.overallPct ?? "n/a"}% over ${rebuilt.overallCoveragePct}% coverage, ${rebuilt.manualPending} manual item(s) pending.`,
    );
    if (fs.existsSync(path.join(runDir, "manual-results.json"))) {
      console.log("  Note: re-run `finalize` to re-apply any manual verdicts.");
    }
    return;
  }

  if (args.command === "finalize") {
    const runDir = String(args.flags.run ?? "");
    if (!runDir) throw new Error("finalize requires --run <dir>");
    const specs = loadSpecs();
    const report = finalizeReport(runDir, specs);
    console.log(`Finalized. Overall: ${report.overallPct ?? "n/a"}%  (${report.manualPending} manual item(s) still pending)`);
    return;
  }

  // --- harness path -------------------------------------------------------
  // plan → (MCP browsing) → judge-brief → score. No API calls in any of them:
  // the model doing the work is the one already running in Claude Code / Codex.

  if (args.command === "plan") {
    const config = loadConfig(args);
    const specs = selectSpecs(loadSpecs(), config.areas, Boolean(config.includeOptional));
    const runDir = typeof args.flags.run === "string" ? args.flags.run : newRunDir();
    fs.mkdirSync(runDir, { recursive: true });
    writeCurrentRun(runDir);

    const wanted = config.scenarios?.length ? new Set(config.scenarios) : null;
    const rows = specs.flatMap((s) =>
      s.scenarios
        .filter((sc) => !wanted || wanted.has(sc.id))
        .map((sc) => ({ spec: s, sc, done: fs.existsSync(evidencePath(runDir, sc.id)) })),
    );

    console.log(`Run directory: ${runDir}   (remembered in ${CURRENT_RUN_FILE})`);
    console.log(`Target: ${config.url}\n`);

    const personas = [...new Set(rows.map((r) => r.sc.persona))];
    const preAuthed = personas.filter((p) => hasAuthState(p, config.url));
    if (preAuthed.length) console.log(`Pre-authenticated personas: ${preAuthed.join(", ")}`);
    const unauthed = personas.filter((p) => !preAuthed.includes(p) && !config.credentials?.[p]);
    if (unauthed.length) {
      console.log(
        `No saved session or credentials for: ${unauthed.join(", ")}\n  Those scenarios must sign themselves up. Better: pnpm run sbek -- auth --persona <name>`,
      );
    }

    let area = "";
    for (const r of rows) {
      if (r.spec.area !== area) {
        area = r.spec.area;
        console.log(`\n${r.spec.title} (${area})`);
      }
      console.log(
        `  ${r.done ? "[done]" : "[    ]"} ${r.sc.id.padEnd(8)} ${r.sc.name} [${r.sc.persona}]`,
      );
    }

    const next = rows.find((r) => !r.done);
    console.log(
      [
        ``,
        `${rows.filter((r) => r.done).length}/${rows.length} scenarios have evidence.`,
        ``,
        `Next, in this session:`,
        next
          ? `  1. start_scenario({ scenario_id: "${next.sc.id}" })  — the sbek MCP server returns the full brief`
          : `  1. (all scenarios have evidence)`,
        `  2. Drive the browser with snapshot/click/fill/... , screenshot every meaningful state,`,
        `     record observations, and finish with done({ outcome, summary }).`,
        `  3. Repeat until every scenario is [done], then judge each area — in a FRESH`,
        `     session or subagent, so browsing context cannot bias the verdicts:`,
        `       pnpm run sbek -- judge-brief --area <area>`,
        `  4. pnpm run sbek -- score`,
      ].join("\n"),
    );
    return;
  }

  if (args.command === "lanes") {
    const config = loadConfig(args);
    const specs = selectSpecs(loadSpecs(), config.areas, Boolean(config.includeOptional));
    const runDir = typeof args.flags.run === "string" ? args.flags.run : readCurrentRun() ?? newRunDir();
    fs.mkdirSync(runDir, { recursive: true });
    writeCurrentRun(runDir);

    const requested = Number(args.flags.lanes ?? config.lanes ?? 3);
    if (!Number.isFinite(requested) || requested < 1) {
      throw new Error(`--lanes must be a positive number (got "${args.flags.lanes}")`);
    }
    const plan = planLanes(specs, requested, runDir);

    if (args.flags.json) {
      console.log(JSON.stringify(plan, null, 2));
      return;
    }

    console.log(renderPlan(plan));
    if (plan.lanes.length < requested) {
      console.log(
        `\nAsked for ${requested} lanes, planned ${plan.lanes.length}: areas that write the same ` +
          `app-wide setting cannot run concurrently, so extra lanes would sit idle.`,
      );
    }

    // Briefs are files, not arguments: they are several paragraphs long, and a
    // file works the same whether the reader pastes it, cats it, or spawns it.
    const briefDir = path.join(runDir, "lanes");
    fs.mkdirSync(briefDir, { recursive: true });
    const targets = plan.lanes.map((lane) => {
      const briefFile = path.resolve(briefDir, `${lane.id}.md`);
      fs.writeFileSync(briefFile, laneBrief(plan, lane) + "\n");
      return { id: lane.id, briefFile };
    });

    const template = resolveTemplate(
      typeof args.flags.dispatch === "string" ? args.flags.dispatch : undefined,
    );
    const cmds = renderCommands(targets, template, runDir);

    if (!template) {
      console.log(`\nLane briefs written to ${briefDir}/`);
      console.log(`\nStart each lane in its own terminal — shown with the claude CLI, but any harness\nthat can read the brief file works:\n`);
      targets.forEach((t, i) => {
        console.log(`  # ${t.id}`);
        console.log(`  SBEK_RUN_DIR=${runDir} SBEK_LANE=${t.id} \\`);
        console.log(`    ${cmds[i]}\n`);
      });
      console.log(
        `SBEK_RUN_DIR pins every lane to this one run directory; SBEK_LANE names it when two\n` +
          `lanes reach for the same scenario. Both matter — a lane without them will start its\n` +
          `own run and you will end up with the evidence split across directories.\n\n` +
          `To spawn them for you instead: --dispatch <${Object.keys(PRESETS).join("|")}>, or pass\n` +
          `your own command template containing {brief}, {lane}, {run}, {cwd}.`,
      );
      return;
    }

    console.log(`\nDispatching ${targets.length} lane(s)...\n`);
    const results = await dispatchAll(targets, template, runDir);
    const failed = results.filter((r) => r.code !== 0);
    console.log(
      `\nLanes finished. ${results.length - failed.length}/${results.length} exited clean` +
        (failed.length ? `; check: ${failed.map((f) => f.id).join(", ")}` : "") +
        `\nNext: pnpm run sbek -- judge-plan --run ${runDir}`,
    );
    return;
  }

  if (args.command === "judge-plan") {
    const runDir = resolveRunDir(typeof args.flags.run === "string" ? args.flags.run : undefined);
    const config = loadConfig(args);
    const specs = selectSpecs(loadSpecs(), config.areas, Boolean(config.includeOptional));

    // An area is judgeable once every one of its scenarios has evidence on
    // disk. Nothing about judging one area touches another, so they are the
    // natural parallel unit — and the evidence is frozen, so judging the
    // finished areas can start while the rest are still being browsed.
    // A judge that was killed outright -- window closed, process reaped -- leaves
    // a claim behind that nothing releases until the TTL expires, and its area
    // cannot be dispatched in the meantime. Hand-deleting a claim file is not an
    // operation anyone should have to discover.
    if (typeof args.flags.release === "string") {
      const target = args.flags.release;
      const held = readJudgeClaim(runDir, target);
      if (!held) {
        console.log(`No judge claim on ${target} — nothing to release.`);
        return;
      }
      releaseJudgeClaim(runDir, target);
      console.log(
        `Released the judge claim on ${target} (held by ${held.lane} since ${held.startedAt}).\n` +
          `  Re-run judge-plan to dispatch it. If that judge is in fact still working, it will now\n` +
          `  be able to submit and a second one may be dispatched alongside it — only release a\n` +
          `  claim whose judge you know is gone.`,
      );
      return;
    }

    const rejudge = Boolean(args.flags.rejudge);
    const rows = specs.map((spec) => {
      const missing = spec.scenarios
        .filter((sc) => !fs.existsSync(path.join(runDir, sc.id, "evidence.json")))
        .map((sc) => sc.id);
      const held = readJudgeClaim(runDir, spec.area);
      return {
        area: spec.area,
        judged: fs.existsSync(judgementPath(runDir, spec.area)),
        // A claim that is present but past its TTL is not in flight — it is a
        // judge that died. Reporting it as in-flight would wedge the area.
        inFlight: held && !claimIsStale(held) ? held : null,
        missing,
        ready: missing.length === 0,
      };
    });

    // This is the whole fix. Dispatching on "no judgement file yet" re-dispatches
    // for the entire time a judge is working, because the file only appears when
    // it finishes. Claim at dispatch instead, and an area can have exactly one
    // judge in flight no matter how often this command is run.
    const candidates = rows.filter((r) => r.ready && (rejudge || !r.judged) && !r.inFlight);
    const pending: typeof candidates = [];
    const lost: { area: string; held: string }[] = [];
    for (const c of candidates) {
      const claim = claimJudge(runDir, c.area, `judge-plan-${process.pid}`);
      if (claim.ok) pending.push(c);
      else lost.push({ area: c.area, held: claim.held.lane });
    }

    if (args.flags.json) {
      console.log(
        JSON.stringify(
          {
            runDir,
            areas: rows.map((r) => ({ ...r, inFlight: r.inFlight?.lane ?? null })),
            pending: pending.map((p) => p.area),
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(`Run directory: ${runDir}\n`);
    for (const r of rows) {
      const dispatches = judgeDispatchCount(runDir, r.area);
      const collided = r.judged && dispatches > 1 ? `  (!) ${dispatches} judges dispatched` : "";
      const state = r.inFlight
        ? `judge in flight (${r.inFlight.lane}, ${Math.round((Date.now() - Date.parse(r.inFlight.startedAt)) / 60000)}m)` +
          `  [gone? --release ${r.area}]`
        : r.judged
          ? "judged"
          : r.ready
            ? "READY TO JUDGE"
            : `waiting (${r.missing.join(", ")})`;
      console.log(`  ${r.area.padEnd(22)} ${state}${collided}`);
    }
    const claims = listClaims(runDir).filter((c) => !c.scenarioId.startsWith("judge-"));
    if (claims.length) {
      console.log(`\nBrowsing right now: ${claims.map((c) => `${c.scenarioId} (${c.lane})`).join(", ")}`);
    }
    for (const l of lost) {
      console.log(`\n  ${l.area}: another judge-plan claimed it first (${l.held}) — not dispatching.`);
    }

    if (!pending.length) {
      console.log(
        `\nNothing to dispatch.` +
          (rows.every((r) => r.judged)
            ? ` Every area is judged — run: pnpm run sbek -- score --run ${runDir}`
            : rows.some((r) => r.inFlight)
              ? ` Judges are still working; re-run this when they report in.`
              : ``),
      );
      return;
    }

    const briefDir = path.join(runDir, "judges");
    fs.mkdirSync(briefDir, { recursive: true });
    const targets = pending.map((p) => {
      const briefFile = path.resolve(briefDir, `${p.area}.md`);
      fs.writeFileSync(briefFile, judgeLaneBrief(runDir, p.area) + "\n");
      recordJudgeDispatch(runDir, p.area, `judge-plan-${process.pid}`);
      return { id: `judge-${p.area}`, briefFile };
    });

    const template = resolveTemplate(
      typeof args.flags.dispatch === "string" ? args.flags.dispatch : undefined,
    );
    const cmds = renderCommands(targets, template, runDir);

    if (!template) {
      console.log(`\n${pending.length} area(s) ready to judge. Briefs written to ${briefDir}/`);
      console.log(`\nRun each in a SEPARATE, FRESH session — one per area (shown with the claude CLI;\nany harness that can read the brief file works):\n`);
      targets.forEach((t, i) => console.log(`  ${cmds[i]}\n`));
      console.log(
        `Judging in the session that did the browsing is the one thing to avoid: you remember\n` +
          `what you meant to accomplish, and "I tried to submit a talk" becomes "submission works".\n\n` +
          `To spawn them for you instead: --dispatch <${Object.keys(PRESETS).join("|")}>.`,
      );
      return;
    }

    console.log(`\nDispatching ${targets.length} judge(s)...\n`);
    const results = await dispatchAll(targets, template, runDir);
    // Spawning mode knows exactly when each judge ended, so release precisely
    // rather than waiting out the TTL.
    for (const p of pending) releaseJudgeClaim(runDir, p.area);
    const failed = results.filter((r) => r.code !== 0);
    console.log(
      `\nJudging finished. ${results.length - failed.length}/${results.length} exited clean` +
        (failed.length ? `; check: ${failed.map((f) => f.id).join(", ")}` : "") +
        `\nNext: pnpm run sbek -- score --run ${runDir}`,
    );
    return;
  }

  if (args.command === "judge-submit") {
    // The claim stops a second judge being dispatched. This stops a second judge
    // that exists anyway — launched by hand, or after a TTL expiry that turned
    // out to be premature — from quietly overwriting a finished verdict.
    const runDir = resolveRunDir(typeof args.flags.run === "string" ? args.flags.run : undefined);
    const area = String(args.flags.area ?? "");
    if (!area) throw new Error("judge-submit requires --area <slug>");
    const spec = loadSpecs().find((s) => s.area === area);
    if (!spec) throw new Error(`Unknown area "${area}"`);

    // A refusal here is the system working, not a crash: report it plainly and
    // exit non-zero. Routing it through the fatal handler would print a stack
    // trace and advise resuming an API run that was never happening.
    const refuse = (msg: string) => {
      console.error(msg);
      process.exitCode = 1;
    };

    const out = judgementPath(runDir, area);
    if (fs.existsSync(out) && !args.flags.force) {
      const dispatches = judgeDispatchCount(runDir, area);
      refuse(
        `Not written: ${out} already exists.\n` +
          `  Another judge finished ${area} first` +
          (dispatches > 1 ? ` (${dispatches} judges were dispatched for this area)` : ``) +
          `.\n  Your verdicts were NOT saved, and the existing judgement is untouched.\n` +
          `  If you are certain yours should replace it, re-run with --force. The honest\n` +
          `  alternative is to compare the two by hand and decide which is better evidenced.`,
      );
      return;
    }

    const src = typeof args.flags.file === "string" ? args.flags.file : "-";
    const raw = src === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(src, "utf8");
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err: any) {
      refuse(`Not written: judgement is not valid JSON — ${err?.message ?? err}`);
      return;
    }
    // Validating here rather than at score time means a malformed judgement is
    // caught while the judge is still in a position to fix it.
    const parsed = JudgementSchema.safeParse(parsedJson);
    if (!parsed.success) {
      refuse(
        `Not written: judgement does not match the schema.\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`,
      );
      return;
    }
    const known = new Set(spec.rubric.filter((r) => r.testability !== "manual").map((r) => r.id));
    const unknown = parsed.data.items.filter((i) => !known.has(i.id)).map((i) => i.id);
    if (unknown.length) {
      refuse(`Not written: judgement scores rubric items that do not exist in ${area}: ${unknown.join(", ")}`);
      return;
    }
    const missing = [...known].filter((id) => !parsed.data.items.some((i) => i.id === id));

    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(parsed.data, null, 2));
    releaseJudgeClaim(runDir, area);
    console.log(
      `Wrote ${out} (${parsed.data.items.length} item(s), ${parsed.data.defects.length} defect(s)).` +
        (missing.length ? `\n  Note: no verdict for ${missing.join(", ")} — those score cannot_judge.` : ``),
    );
    return;
  }

  if (args.command === "survey") {
    const config = loadConfig(args);
    const specs = selectSpecs(loadSpecs(), config.areas, true);
    const runDir =
      typeof args.flags.run === "string" ? args.flags.run : readCurrentRun() ?? newRunDir();
    const persona = typeof args.flags.persona === "string" ? args.flags.persona : "organizer";
    const maxPages =
      typeof args.flags["max-pages"] === "string" ? Number(args.flags["max-pages"]) : undefined;

    console.log(`Surveying ${config.url} as ${persona}...\n`);
    const result = await survey({ url: config.url, specs, persona, maxPages });
    const file = writeSurvey(runDir, result);
    console.log(renderSurvey(result));
    console.log(`\nWritten to ${file}`);
    return;
  }

  if (args.command === "judge-brief") {
    const runDir = resolveRunDir(typeof args.flags.run === "string" ? args.flags.run : undefined);
    const areaSlug = String(args.flags.area ?? "");
    const specs = loadSpecs();
    if (!areaSlug) {
      console.log(
        `judge-brief requires --area <slug>. Areas: ${specs.map((s) => s.area).join(", ")}`,
      );
      process.exitCode = 1;
      return;
    }
    const spec = specs.find((s) => s.area === areaSlug);
    if (!spec) throw new Error(`Unknown area "${areaSlug}"`);

    const evidence = loadAreaEvidence(runDir, spec);
    const shots = selectScreenshots(evidence, runDir);
    const attached = new Set(shots.map((s) => s.label));
    const autoItems = spec.rubric.filter((r) => r.testability !== "manual");
    const out = judgementPath(runDir, spec.area);
    fs.mkdirSync(path.dirname(out), { recursive: true }); // so a plain redirect works

    console.log(
      [
        JUDGE_SYSTEM,
        ``,
        `=== FEATURE AREA: ${spec.title} (${spec.area}) ===`,
        ``,
        `RUBRIC — return a verdict for every item below, in this order:`,
        renderRubric(autoItems),
        ``,
        `=== EVIDENCE ===`,
        renderEvidence(evidence, attached),
        ``,
        `=== SCREENSHOTS TO READ (${shots.length}) ===`,
        `Read every one of these image files before judging — they are the primary evidence;`,
        `the transcript only says what was attempted, not what actually rendered.`,
        ...shots.map((s) => `  ${s.abs}`),
        ``,
        `=== WRITE YOUR JUDGEMENT ===`,
        `Write JSON to: ${out}`,
        `Shape:`,
        `{`,
        `  "items": [{ "id": "<rubric id>", "verdict": "pass|partial|fail|not_found|cannot_judge",`,
        `              "confidence": "high|medium|low", "reasoning": "...",`,
        `              "evidence_refs": ["${spec.scenarios[0]?.id ?? "SCN"}/screenshots/003-x.jpg", "obs: ...", "turn 12"] }],`,
        `  "defects": [{ "severity": "critical|major|minor", "description": "...", "where": "..." }],`,
        `  "area_notes": "..."`,
        `}`,
        `Then run: pnpm run sbek -- score`,
      ].join("\n"),
    );
    return;
  }

  if (args.command === "score") {
    const runDir = resolveRunDir(typeof args.flags.run === "string" ? args.flags.run : undefined);
    const config = loadConfig(args);
    const specs = selectSpecs(loadSpecs(), config.areas, Boolean(config.includeOptional));
    const areaScores: AreaScore[] = [];

    for (const spec of specs) {
      const evidence = loadAreaEvidence(runDir, spec);
      const file = judgementPath(runDir, spec.area);
      const autoItems = spec.rubric.filter((r) => r.testability !== "manual");

      if (!fs.existsSync(file)) {
        // Unjudged areas score cannot_judge rather than being dropped, so the
        // coverage number tells the truth about how much of the rubric was seen.
        console.log(`  ${spec.area}: no judgement yet (${file}) — items count as cannot_judge`);
        areaScores.push(
          scoreArea(
            spec,
            {
              area: spec.area,
              items: autoItems.map((r) => ({
                id: r.id,
                verdict: "cannot_judge" as const,
                confidence: "low" as const,
                reasoning: `Not judged yet. Run: pnpm run sbek -- judge-brief --area ${spec.area}`,
                evidence_refs: [],
              })),
              defects: [],
              area_notes: "Not judged yet.",
            },
            evidence,
          ),
        );
        continue;
      }

      const parsed = JudgementSchema.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
      if (!parsed.success) {
        throw new Error(
          `${file} does not match the judgement schema:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`,
        );
      }
      const known = new Set(autoItems.map((r) => r.id));
      const unknown = parsed.data.items.filter((i) => !known.has(i.id)).map((i) => i.id);
      if (unknown.length) {
        throw new Error(
          `${file} scores rubric items that do not exist in ${spec.area}: ${unknown.join(", ")}`,
        );
      }
      const missing = autoItems.filter((r) => !parsed.data.items.some((i) => i.id === r.id));
      if (missing.length) {
        console.log(
          `  ${spec.area}: judgement omits ${missing.map((m) => m.id).join(", ")} — those count as cannot_judge`,
        );
      }
      const score = scoreArea(spec, { area: spec.area, ...parsed.data }, evidence);
      console.log(
        `  ${spec.area}: ${score.pct ?? "n/a"}% over ${score.coveragePct}% coverage  manual pending: ${score.pendingManual.length}  defects: ${score.defects.length}`,
      );
      // If more than one judge was ever dispatched for an area, say so here.
      // A score built on whichever judge happened to finish last is a decision
      // someone should make deliberately, not discover afterwards.
      const dispatches = judgeDispatchCount(runDir, spec.area);
      if (dispatches > 1) {
        console.log(
          `    (!) ${dispatches} judges were dispatched for ${spec.area}. The judgement on disk is one of them.\n` +
            `        Re-judge cleanly: rm ${judgementPath(runDir, spec.area)} && pnpm run sbek -- judge-plan --run ${runDir}`,
        );
      }
      areaScores.push(score);
    }

    const report = buildReport({
      targetUrl: config.url,
      startedAt: areaScores.length
        ? (loadAreaEvidence(runDir, specs[0])[0]?.startedAt ?? new Date().toISOString())
        : new Date().toISOString(),
      models: { agent: "harness (in-session agent)", judge: "harness (in-session judge)" },
      areas: areaScores,
    });
    fs.writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
    writeHtmlReport(runDir, report);
    writeManualChecklist(runDir, specs, report);

    if (report.scoreWithheld) {
      console.log(
        `\nSCORE WITHHELD — only ${report.overallCoveragePct}% of rubric weight was judged (need ${MIN_COVERAGE_PCT}%).` +
          `\n  Provisional over the judged subset only: ${report.overallPct ?? "n/a"}% — not comparable across submissions.`,
      );
    } else {
      console.log(
        `\nOverall: ${report.overallPct ?? "n/a"}%  (coverage: ${report.overallCoveragePct}% of rubric weight judged)`,
      );
    }
    console.log(`Report:  ${path.join(runDir, "report.html")}`);
    console.log(`Manual:  ${path.join(runDir, "manual-checklist.md")} (${report.manualPending} item(s))`);
    return;
  }

  if (args.command !== "run") {
    console.log(HELP);
    process.exitCode = 1;
    return;
  }

  const config = loadConfig(args);
  const specs = selectSpecs(loadSpecs(), config.areas, Boolean(config.includeOptional));
  const fixtures = loadFixtures(config);

  if (args.flags["dry-run"]) {
    console.log(`Would evaluate ${config.url} across ${specs.length} area(s):`);
    for (const s of specs) {
      console.log(`\n${s.title} (${s.area})`);
      for (const sc of s.scenarios) console.log(`  scenario ${sc.id}: ${sc.name} [${sc.persona}]`);
      for (const r of s.rubric) console.log(`  rubric   ${r.id} [w${r.weight}, ${r.testability}]`);
    }
    console.log(`\nSpecs valid. Agent model: ${config.agentModel}, judge model: ${config.judgeModel}.`);
    return;
  }

  const client = new Anthropic(); // resolves ANTHROPIC_API_KEY / auth profile from env

  // --resume <dir>: reuse a previous run's completed scenarios and area scores.
  // Scenario evidence.json is written only on completion, so an interrupted
  // scenario has no file and simply re-runs.
  const resumeDir = typeof args.flags.resume === "string" ? args.flags.resume : undefined;
  if (resumeDir && !fs.existsSync(resumeDir)) throw new Error(`No such run dir: ${resumeDir}`);
  const runDir = resumeDir ?? newRunDir();
  const logFile = initLog(runDir);

  const priorAreas = new Map<string, AreaScore>();
  let startedAt = new Date().toISOString();
  if (resumeDir) {
    const priorPath = path.join(runDir, "report.json");
    if (fs.existsSync(priorPath)) {
      const prior: RunReport = JSON.parse(fs.readFileSync(priorPath, "utf8"));
      for (const a of prior.areas) priorAreas.set(a.area, a);
      startedAt = prior.startedAt;
    }
    log(`Resuming ${runDir} — ${priorAreas.size} area(s) already scored`);
  }
  log(`Run dir: ${runDir}`);
  log(`Live log: tail -f ${logFile}`);
  const areaScores: AreaScore[] = [];

  const personas = [...new Set(specs.flatMap((s) => s.scenarios.map((sc) => sc.persona)))];
  const preAuthed = personas.filter((p) => hasAuthState(p, config.url));
  if (preAuthed.length) log(`Pre-authenticated personas: ${preAuthed.join(", ")}`);
  const unauthed = personas.filter((p) => !preAuthed.includes(p) && !config.credentials?.[p]);
  if (unauthed.length) {
    log(
      `No saved session or credentials for: ${unauthed.join(", ")} — those scenarios will sign up themselves, or end 'blocked' if the app requires email verification.`,
    );
    log(`  Tip: pnpm run sbek -- auth --persona <name>`);
  }

  // Incremental persistence: after each area, write a partial report so a
  // crash or API failure late in the run never loses completed area scores.
  const writeArtifacts = () => {
    const report = buildReport({
      targetUrl: config.url,
      startedAt,
      models: { agent: config.agentModel!, judge: config.judgeModel! },
      areas: areaScores,
    });
    fs.writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
    writeHtmlReport(runDir, report);
    writeManualChecklist(runDir, specs, report);
    return report;
  };

  for (const spec of specs) {
    log(`\n=== Area: ${spec.title} ===`);

    // Whole area already scored and unchanged? Reuse it — no browser, no API.
    const prior = priorAreas.get(spec.area);
    // pct === null means nothing scored — a failed or refused judge call.
    // Reusing that would bake a harness failure into the report, so re-judge
    // it (evidence is on disk, so this costs one judge call, no browsing).
    const priorComplete =
      prior &&
      prior.pct !== null &&
      spec.scenarios.every((sc) => fs.existsSync(path.join(runDir, sc.id, "evidence.json")));
    if (priorComplete) {
      log(`  reusing scored area from previous run (${prior!.pct ?? "n/a"}%)`);
      areaScores.push(prior!);
      continue;
    }

    const evidence: ScenarioEvidence[] = [];
    let reusedAll = true;

    for (const scenario of spec.scenarios) {
      if (config.scenarios?.length && !config.scenarios.includes(scenario.id)) {
        // Filtered out by --scenarios: record it as not-run so the judge marks
        // dependent rubric items cannot_judge rather than failing them.
        evidence.push({
          scenarioId: scenario.id,
          scenarioName: scenario.name,
          outcome: "blocked",
          summary: "NOT RUN — excluded by the --scenarios filter. No evidence was gathered; rubric items relying on this scenario cannot be judged.",
          observations: [],
          transcript: [],
          screenshots: [],
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          turns: 0,
        });
        continue;
      }
      const personaReady =
        Boolean(config.credentials?.[scenario.persona]) || hasAuthState(scenario.persona, config.url);
      if (scenario.requires_credentials && !personaReady) {
        log(`  ~ ${scenario.id} skipped (needs '${scenario.persona}' credentials)`);
        evidence.push({
          scenarioId: scenario.id,
          scenarioName: scenario.name,
          outcome: "blocked",
          summary: `Skipped: persona '${scenario.persona}' has neither credentials in evalconfig.json nor a saved session (run: sbek auth --persona ${scenario.persona}).`,
          observations: [],
          transcript: [],
          screenshots: [],
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          turns: 0,
        });
        continue;
      }
      const evidenceDir = path.join(runDir, scenario.id);
      const evidenceFile = path.join(evidenceDir, "evidence.json");
      if (fs.existsSync(evidenceFile)) {
        const prev: ScenarioEvidence = JSON.parse(fs.readFileSync(evidenceFile, "utf8"));
        log(`  = ${scenario.id}: reusing evidence (${prev.outcome}, ${prev.screenshots.length} screenshots)`);
        evidence.push(prev);
        continue;
      }

      reusedAll = false;
      log(`  > ${scenario.id}: ${scenario.name} [${scenario.persona}]`);
      fs.mkdirSync(evidenceDir, { recursive: true });
      const result = await runScenario({
        client,
        config,
        scenario,
        areaTitle: spec.title,
        fixtures,
        evidenceDir,
      });
      log(`    outcome: ${result.outcome} (${result.turns} turns, ${result.screenshots.length} screenshots)`);
      evidence.push(result);
      fs.writeFileSync(path.join(evidenceDir, "evidence.json"), JSON.stringify(result, null, 2));
    }

    log(`  judging ${spec.rubric.filter((r) => r.testability !== "manual").length} rubric item(s)...`);
    try {
      const judgement = await judgeArea({ client, config, spec, evidence, runDir });
      const score = scoreArea(spec, judgement, evidence);
      log(
        `  score: ${score.pct ?? "n/a"}% over ${score.coveragePct}% coverage (${score.judgeable}/${score.totalWeight} weight judged)  manual pending: ${score.pendingManual.length}  defects: ${score.defects.length}`,
      );
      areaScores.push(score);
    } catch (err: any) {
      // A failed judge call must not lose earlier areas: score everything in
      // this area cannot_judge (routes to the manual queue) and continue.
      console.error(`  judge failed for ${spec.area}: ${err?.message ?? err}`);
      const judgement = {
        area: spec.area,
        items: spec.rubric
          .filter((r) => r.testability !== "manual")
          .map((r) => ({
            id: r.id,
            verdict: "cannot_judge" as const,
            confidence: "low" as const,
            reasoning: `Judge call failed: ${err?.message ?? err}. Verify manually or re-run this area.`,
            evidence_refs: [],
          })),
        defects: [],
        area_notes: "Judge call failed — all items routed to the manual queue.",
      };
      areaScores.push(scoreArea(spec, judgement, evidence));
    }
    writeArtifacts();
  }

  // Resuming with a narrower --areas selection must not delete areas the run
  // already scored: carry forward any prior area this pass didn't cover.
  for (const [area, prior] of priorAreas) {
    if (!areaScores.some((a) => a.area === area)) {
      log(`  carrying forward previously scored area: ${area} (${prior.pct ?? "n/a"}%)`);
      areaScores.push(prior);
    }
  }
  areaScores.sort((a, b) => a.area.localeCompare(b.area));

  const report = writeArtifacts();
  if (report.scoreWithheld) {
    log(
      `\nSCORE WITHHELD — only ${report.overallCoveragePct}% of rubric weight was judged (need ${MIN_COVERAGE_PCT}%).` +
        `\n  Provisional over the judged subset only: ${report.overallPct ?? "n/a"}% — not comparable across submissions.` +
        `\n  Raise coverage by working manual-checklist.md then running finalize, or re-run with more turns / pre-authenticated personas.`,
    );
  } else {
    log(
      `\nOverall: ${report.overallPct ?? "n/a"}%  (coverage: ${report.overallCoveragePct}% of rubric weight judged)`,
    );
  }
  log(`Report:  ${path.join(runDir, "report.html")}`);
  log(`Manual:  ${path.join(runDir, "manual-checklist.md")} (${report.manualPending} item(s))`);
  closeLog();
}

main().catch((err) => {
  // Log the failure into run.log too, and point at the resume command — the
  // run directory already holds every completed scenario and area score.
  try {
    log(`FATAL: ${err?.message ?? String(err)}`);
    log(`Resume with: pnpm run eval -- --resume <run dir> [--config <file>]`);
    closeLog();
  } catch {}
  console.error(err?.stack ?? String(err));
  process.exit(1);
});
