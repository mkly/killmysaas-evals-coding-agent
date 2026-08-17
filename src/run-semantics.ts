import fs from "node:fs";
import path from "node:path";

const SEMANTIC_STRING_KEYS = new Set([
  "area",
  "confidence",
  "id",
  "outcome",
  "persona",
  "problem_type",
  "severity",
  "status",
  "type",
  "verdict",
]);

const NON_SEMANTIC_KEYS = new Set([
  "area_notes",
  "description",
  "evidence_refs",
  "finalUrl",
  "label",
  "notes",
  "observations",
  "reasoning",
  "summary",
  "targetUrl",
  "where",
]);

function semanticValue(value: unknown, key = ""): unknown {
  if (typeof value === "string") {
    return SEMANTIC_STRING_KEYS.has(key) ? value : "<text>";
  }
  if (Array.isArray(value)) {
    return value.map((entry) => semanticValue(entry, key));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([entryKey]) => !NON_SEMANTIC_KEYS.has(entryKey))
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([entryKey, entry]) => [entryKey, semanticValue(entry, entryKey)]),
    );
  }
  return value;
}

function readJson(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export interface RunSemanticSnapshot {
  readonly report: unknown;
  readonly judgements: Readonly<Record<string, unknown>>;
  readonly manualResults: unknown;
}

export function snapshotRunSemantics(runDir: string): RunSemanticSnapshot {
  const reportPath = path.join(runDir, "report.json");
  const manualPath = path.join(runDir, "manual-results.json");
  const judgementDir = path.join(runDir, "judgements");
  const judgements: Record<string, unknown> = {};
  if (fs.existsSync(judgementDir)) {
    for (const file of fs.readdirSync(judgementDir).sort()) {
      if (!file.endsWith(".json")) continue;
      judgements[file] = semanticValue(readJson(path.join(judgementDir, file)));
    }
  }
  return {
    report: fs.existsSync(reportPath)
      ? semanticValue(readJson(reportPath))
      : null,
    judgements,
    manualResults: fs.existsSync(manualPath)
      ? semanticValue(readJson(manualPath))
      : null,
  };
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
