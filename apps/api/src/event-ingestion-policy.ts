export const MAX_EVENTS_PER_BATCH = 100;

const SECRET_FIELD = /authorization|cookie|api[_-]?key|token|password|secret/i;

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SECRET_FIELD.test(key) ? "[REDACTED]" : redact(item)]));
}

export function redactAttributes(attributes: Record<string, unknown>): Record<string, unknown> {
  return redact(attributes) as Record<string, unknown>;
}
