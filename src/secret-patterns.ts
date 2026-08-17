const REDACTED = "[REDACTED]";
const SENSITIVE_KEY_NAMES = new Set([
  "accesstoken",
  "apikey",
  "authorization",
  "bearer",
  "clientsecret",
  "code",
  "cookie",
  "credential",
  "credentials",
  "idtoken",
  "key",
  "magiclink",
  "password",
  "passwd",
  "proxyauthorization",
  "refreshtoken",
  "secret",
  "setcookie",
  "signature",
  "token",
]);
const JWT_PATTERN =
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi;
const API_KEY_PATTERN =
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{25,}|xox[baprs]-[A-Za-z0-9-]{20,})\b/g;
const SENSITIVE_ASSIGNMENT_PATTERN =
  /\b(password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|authorization|bearer|magic[_-]?link)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi;
const variantCache = new WeakMap<object, string[]>();

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parsedFillValue(detail: string): string | null {
  try {
    const parsed: unknown = JSON.parse(detail);
    if (
      !isRecord(parsed) ||
      typeof parsed.text !== "string" ||
      parsed.text.length === 0
    ) {
      return null;
    }
    return parsed.text;
  } catch {
    return null;
  }
}

export function isSensitiveKeyName(key: string): boolean {
  return SENSITIVE_KEY_NAMES.has(
    key.replace(/[^a-z0-9]/gi, "").toLowerCase(),
  );
}

export function redactHighConfidenceSecrets(text: string): string {
  return text
    .replace(JWT_PATTERN, REDACTED)
    .replace(BEARER_PATTERN, REDACTED)
    .replace(API_KEY_PATTERN, REDACTED)
    .replace(
      SENSITIVE_ASSIGNMENT_PATTERN,
      (_match, key: string, separator: string) =>
        `${key}${separator}${REDACTED}`,
    );
}

export function sensitiveValueVariants(value: string): string[] {
  const decoded = new Set<string>([value]);
  let candidate = value;
  for (let depth = 0; depth < 3; depth += 1) {
    try {
      const next = decodeURIComponent(candidate.replace(/\+/g, " "));
      if (next === candidate) break;
      decoded.add(next);
      candidate = next;
    } catch {
      break;
    }
  }
  const variants = new Set<string>();
  let frontier = [...decoded];
  for (let depth = 0; depth < 3; depth += 1) {
    const next: string[] = [];
    for (const entry of frontier) {
      const encoded = encodeURIComponent(entry);
      const uriEncoded = encodeURI(entry);
      const formEncoded = encoded.replace(/%20/gi, "+");
      for (const variant of [
        entry,
        JSON.stringify(entry).slice(1, -1),
        encoded,
        uriEncoded,
        formEncoded,
      ]) {
        if (!variant) continue;
        variants.add(variant);
        variants.add(
          variant.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()),
        );
        variants.add(
          variant.replace(/%[0-9a-f]{2}/g, (escape) => escape.toUpperCase()),
        );
      }
      next.push(encoded, uriEncoded, formEncoded);
    }
    frontier = next;
  }
  return [...variants];
}

export function orderedSensitiveVariants(
  sensitiveValues: Iterable<string>,
): string[] {
  if (typeof sensitiveValues === "object" && sensitiveValues !== null) {
    const cached = variantCache.get(sensitiveValues);
    if (cached) return cached;
  }
  const variants = new Set<string>();
  for (const value of sensitiveValues) {
    if (!value) continue;
    for (const variant of sensitiveValueVariants(value)) variants.add(variant);
  }
  const ordered = [...variants].sort((left, right) => right.length - left.length);
  if (typeof sensitiveValues === "object" && sensitiveValues !== null) {
    variantCache.set(sensitiveValues, ordered);
  }
  return ordered;
}
