import type {
  AreaJudgement,
  AreaScore,
  EvalConfig,
  ScenarioEvidence,
  TranscriptEntry,
} from "./types.js";

const REDACTED = "[REDACTED]";
const SENSITIVE_QUERY_KEY =
  /(token|secret|password|passwd|key|code|credential|signature|magic|reset|verify|invite)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsedFillValue(detail: string): string | null {
  try {
    const parsed: unknown = JSON.parse(detail);
    if (!isRecord(parsed) || typeof parsed.text !== "string" || parsed.text.length === 0) {
      return null;
    }
    return parsed.text;
  } catch {
    return null;
  }
}

function replaceValue(detail: string, value: string): string {
  return value.length > 0 ? detail.split(value).join(REDACTED) : detail;
}

function sensitiveVariants(value: string): string[] {
  return [...new Set([value, encodeURIComponent(value), encodeURI(value)])].filter(Boolean);
}

function orderedSensitiveVariants(sensitiveValues: Iterable<string>): string[] {
  const variants = new Set<string>();
  for (const value of sensitiveValues) {
    if (!value) continue;
    for (const variant of sensitiveVariants(value)) variants.add(variant);
  }
  return [...variants].sort((a, b) => b.length - a.length);
}

export function redactUrl(
  rawUrl: string,
  sensitiveValues: Iterable<string> = [],
): string {
  let prepared = rawUrl;
  const variants = orderedSensitiveVariants(sensitiveValues);
  for (const variant of variants) {
    prepared = prepared.split(variant).join(REDACTED);
  }
  try {
    const url = new URL(prepared);
    if (url.username) url.username = REDACTED;
    if (url.password) url.password = REDACTED;
    for (const key of url.searchParams.keys()) {
      if (SENSITIVE_QUERY_KEY.test(key)) url.searchParams.set(key, REDACTED);
    }
    const pathSegments = url.pathname.split("/");
    for (let index = 1; index < pathSegments.length; index += 1) {
      if (SENSITIVE_QUERY_KEY.test(pathSegments[index - 1])) {
        pathSegments[index] = REDACTED;
      }
    }
    url.pathname = pathSegments.join("/");
    const fragment = url.hash.slice(1);
    if (fragment.includes("=")) {
      const params = new URLSearchParams(fragment);
      for (const key of params.keys()) {
        if (SENSITIVE_QUERY_KEY.test(key)) params.set(key, REDACTED);
      }
      url.hash = params.toString();
    } else if (fragment && SENSITIVE_QUERY_KEY.test(fragment)) {
      url.hash = REDACTED;
    }
    return url.toString();
  } catch {
    return prepared;
  }
}

export function redactKnownValues(
  text: string,
  sensitiveValues: Iterable<string>,
): string {
  let redacted = text;
  const variants = orderedSensitiveVariants(sensitiveValues);
  for (const variant of variants) {
    redacted = replaceValue(redacted, variant);
  }
  return redacted.replace(/https?:\/\/[^\s"'<>]+/g, (url) => redactUrl(url));
}

export function sensitiveConfigValues(config: EvalConfig): string[] {
  const values = new Set<string>();
  for (const credentials of Object.values(config.credentials ?? {})) {
    if (credentials.email) values.add(credentials.email);
    if (credentials.password) values.add(credentials.password);
  }
  for (const email of Object.values(config.personaEmails ?? {})) {
    if (email) values.add(email);
  }
  return [...values];
}

export function redactToolCallDetail(
  tool: string,
  input: Readonly<Record<string, unknown>>,
): string {
  if (tool === "navigate" && typeof input.url === "string") {
    return JSON.stringify({ ...input, url: redactUrl(input.url) });
  }
  if (tool !== "fill") return JSON.stringify(input);
  return JSON.stringify({ ...input, text: REDACTED });
}

export function redactedFillResult(): string {
  return `Fill completed with ${REDACTED}.`;
}

export function redactTranscript(
  transcript: readonly TranscriptEntry[],
  sensitiveValues: Iterable<string> = [],
): TranscriptEntry[] {
  const filledValues = new Set(
    transcript
    .filter((entry) => entry.kind === "tool_call" && entry.tool === "fill")
    .map((entry) => parsedFillValue(entry.detail))
      .filter((value): value is string => value !== null),
  );
  for (const value of sensitiveValues) {
    if (value.length > 0) filledValues.add(value);
  }

  return transcript.map((entry) => {
    let detail = redactKnownValues(entry.detail, filledValues);
    if (entry.kind === "tool_call" && entry.tool === "fill") {
      try {
        const parsed: unknown = JSON.parse(entry.detail);
        if (isRecord(parsed)) detail = redactToolCallDetail("fill", parsed);
      } catch {
        detail = REDACTED;
      }
    }
    if (entry.kind === "tool_result" && entry.tool === "fill") {
      detail = redactedFillResult();
    }
    return { ...entry, detail };
  });
}

export function redactScenarioEvidenceWithValues(
  evidence: ScenarioEvidence,
  sensitiveValues: Iterable<string>,
): ScenarioEvidence {
  const values = new Set(sensitiveValues);
  for (const entry of evidence.transcript) {
    if (entry.kind !== "tool_call" || entry.tool !== "fill") continue;
    const value = parsedFillValue(entry.detail);
    if (value) values.add(value);
  }
  return {
    ...evidence,
    summary: redactKnownValues(evidence.summary, values),
    observations: evidence.observations.map((observation) =>
      redactKnownValues(observation, values),
    ),
    transcript: redactTranscript(evidence.transcript, values),
    ...(evidence.finalUrl
      ? { finalUrl: redactKnownValues(evidence.finalUrl, values) }
      : {}),
    screenshots: evidence.screenshots.map((screenshot) => ({
      ...screenshot,
      label: redactKnownValues(screenshot.label, values),
      path: redactKnownValues(screenshot.path, values),
    })),
  };
}

export function redactAreaScore(
  area: AreaScore,
  sensitiveValues: Iterable<string>,
): AreaScore {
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
    scenarios: area.scenarios.map((scenario) =>
      redactScenarioEvidenceWithValues(scenario, sensitiveValues),
    ),
  };
}

export function redactAreaJudgement(
  judgement: AreaJudgement,
  sensitiveValues: Iterable<string>,
): AreaJudgement {
  return {
    ...judgement,
    items: judgement.items.map((item) => ({
      ...item,
      reasoning: redactKnownValues(item.reasoning, sensitiveValues),
      evidence_refs: item.evidence_refs.map((ref) =>
        redactKnownValues(ref, sensitiveValues),
      ),
    })),
    defects: judgement.defects.map((defect) => ({
      ...defect,
      description: redactKnownValues(defect.description, sensitiveValues),
      where: redactKnownValues(defect.where, sensitiveValues),
    })),
    area_notes: redactKnownValues(judgement.area_notes, sensitiveValues),
  };
}
