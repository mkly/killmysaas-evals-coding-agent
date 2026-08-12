/**
 * Dispatch — how the lanes and the per-area judges actually get launched.
 *
 * The kit cannot know what the reader is running: a multiplexer, a pile of
 * terminal tabs, a CI job, one agent CLI or another. So dispatch is a template,
 * not an integration. The default prints the commands and runs nothing, which
 * works everywhere and keeps the operator in control; a preset or a custom
 * template spawns them concurrently for anyone who wants that.
 *
 * Placeholders in a template:
 *   {lane}   lane or judge id, e.g. lane-1 / judge-call-for-papers
 *   {brief}  absolute path to that worker's brief (a file of prose)
 *   {run}    the shared run directory every worker writes into
 *   {cwd}    the kit checkout
 *
 * Every spawned worker also gets SBEK_RUN_DIR and SBEK_LANE in its environment,
 * which is what pins its MCP server to the shared run and names it in claims.
 */
import { spawn } from "node:child_process";

export interface DispatchTarget {
  id: string;
  briefFile: string;
}

export const PRESETS: Record<string, string> = {
  // Print only. The default, and the one that works on every machine.
  print: "",

  // Headless agent CLIs. Both read the brief from the file so no quoting of a
  // multi-paragraph prompt is involved.
  claude: `claude --dangerously-skip-permissions -p "$(cat {brief})"`,
  codex: `codex exec --full-auto --skip-git-repo-check "$(cat {brief})"`,
  opencode: `opencode run --dangerously-skip-permissions "$(cat {brief})"`,

  // Interactive panes, for watching the run happen.
  tmux: `tmux new-window -n {lane} -c {cwd} 'claude --dangerously-skip-permissions "$(cat {brief})"'`,
  iterm: `osascript -e 'tell app "iTerm" to tell current window to create tab with default profile' -e 'tell app "iTerm" to tell current session of current window to write text "cd {cwd} && claude --dangerously-skip-permissions \\"$(cat {brief})\\""'`,
  c11: `c11 launch-agent --type claude-code --cwd {cwd} --title {lane} --suppressed --prompt-file {brief}`,
};

export function resolveTemplate(dispatch: string | undefined): string {
  if (!dispatch || dispatch === "print") return "";
  if (dispatch in PRESETS) return PRESETS[dispatch];
  // Anything else is taken as a literal template, so an unlisted harness needs
  // no change here.
  if (!dispatch.includes("{brief}")) {
    throw new Error(
      `--dispatch template must contain {brief} (the worker's prompt file). Presets: ${Object.keys(PRESETS).join(", ")}`,
    );
  }
  return dispatch;
}

function render(template: string, t: DispatchTarget, runDir: string, cwd: string): string {
  return template
    .replace(/\{lane\}/g, t.id)
    .replace(/\{brief\}/g, t.briefFile)
    .replace(/\{run\}/g, runDir)
    .replace(/\{cwd\}/g, cwd);
}

export function renderCommands(
  targets: DispatchTarget[],
  template: string,
  runDir: string,
  cwd = process.cwd(),
): string[] {
  const t = template || PRESETS.claude;
  return targets.map((x) => render(t, x, runDir, cwd));
}

/**
 * Spawn every worker at once and wait for all of them. Each inherits stdio, so
 * output interleaves — that is the honest picture of a parallel run, and the
 * per-worker evidence on disk is the artifact that matters.
 */
export async function dispatchAll(
  targets: DispatchTarget[],
  template: string,
  runDir: string,
  cwd = process.cwd(),
): Promise<{ id: string; code: number | null }[]> {
  const running = targets.map((t) => {
    const cmd = render(template, t, runDir, cwd);
    const child = spawn(cmd, {
      shell: true,
      cwd,
      stdio: "inherit",
      env: { ...process.env, SBEK_RUN_DIR: runDir, SBEK_LANE: t.id },
    });
    return new Promise<{ id: string; code: number | null }>((resolve) => {
      child.on("exit", (code) => resolve({ id: t.id, code }));
      child.on("error", () => resolve({ id: t.id, code: null }));
    });
  });
  return Promise.all(running);
}
