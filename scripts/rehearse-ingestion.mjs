import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

function integer(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function percentile(values, ratio) {
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.min(ordered.length - 1, Math.floor(ordered.length * ratio))] ?? 0;
}

const apiUrl = new URL("v1/events/batch", `${required("INCIDENTIQ_LOAD_API_URL").replace(/\/$/, "")}/`);
const apiKey = required("INCIDENTIQ_LOAD_API_KEY");
const tenant = required("INCIDENTIQ_LOAD_TENANT");
const eventCount = integer("INCIDENTIQ_LOAD_EVENTS", 1_000, 1, 100_000);
const batchSize = integer("INCIDENTIQ_LOAD_BATCH_SIZE", 50, 1, 100);
const concurrency = integer("INCIDENTIQ_LOAD_CONCURRENCY", 10, 1, 100);
const runId = randomUUID();
const batches = [];

for (let offset = 0; offset < eventCount; offset += batchSize) {
  const size = Math.min(batchSize, eventCount - offset);
  batches.push(Array.from({ length: size }, (_, index) => {
    const sequence = offset + index;
    return {
      event_id: `release-load-${runId}-${sequence}`,
      occurred_at: new Date().toISOString(),
      tenant_id: tenant,
      environment: "release-test",
      service: "release-load-probe",
      source: "node_sdk",
      event_type: "load_probe",
      severity: "info",
      attributes: { run_id: runId, sequence }
    };
  }));
}

let cursor = 0;
let accepted = 0;
let duplicates = 0;
const latencies = [];
const startedAt = performance.now();

async function worker() {
  while (cursor < batches.length) {
    const batch = batches[cursor++];
    const requestStartedAt = performance.now();
    const response = await fetch(apiUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ events: batch }),
      signal: AbortSignal.timeout(30_000)
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`Ingestion failed (${response.status}): ${body.slice(0, 500)}`);
    const result = JSON.parse(body);
    if (!Number.isInteger(result.accepted) || !Number.isInteger(result.duplicates)) throw new Error("Ingestion returned an invalid result");
    accepted += result.accepted;
    duplicates += result.duplicates;
    latencies.push(performance.now() - requestStartedAt);
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, () => worker()));
const elapsedMs = performance.now() - startedAt;
if (accepted + duplicates !== eventCount) throw new Error(`Expected ${eventCount} acknowledged events, received ${accepted + duplicates}`);

console.log(JSON.stringify({
  run_id: runId,
  requested_events: eventCount,
  accepted,
  duplicates,
  batches: batches.length,
  concurrency,
  elapsed_ms: Math.round(elapsedMs),
  events_per_second: Number((eventCount / (elapsedMs / 1_000)).toFixed(1)),
  request_latency_ms: {
    p50: Math.round(percentile(latencies, 0.5)),
    p95: Math.round(percentile(latencies, 0.95)),
    max: Math.round(Math.max(...latencies))
  }
}, null, 2));
