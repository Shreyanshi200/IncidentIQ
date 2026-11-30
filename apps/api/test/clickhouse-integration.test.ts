import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ClickHouseHttpClient, clickHouseConfig } from "../src/clickhouse-archive.service.js";

async function execute(url: string, username: string, password: string, query: string): Promise<void> {
  const endpoint = new URL(url);
  endpoint.searchParams.set("query", query);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` },
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) throw new Error(`ClickHouse integration setup failed (${response.status}): ${(await response.text()).slice(0, 500)}`);
}

test("ClickHouse creates, stores, and reads a real archived incident", { skip: process.env.INCIDENTIQ_CLICKHOUSE_INTEGRATION !== "true", timeout: 30_000 }, async () => {
  const suffix = randomUUID().replaceAll("-", "");
  const database = `incidentiq_integration_${suffix}`;
  const url = process.env.CLICKHOUSE_URL ?? "http://localhost:8123";
  const username = process.env.CLICKHOUSE_USERNAME ?? "default";
  const password = process.env.CLICKHOUSE_PASSWORD ?? "";
  await execute(url, username, password, `CREATE DATABASE ${database}`);

  try {
    const config = clickHouseConfig({
      CLICKHOUSE_URL: url,
      CLICKHOUSE_DATABASE: database,
      CLICKHOUSE_USERNAME: username,
      CLICKHOUSE_PASSWORD: password
    });
    assert.ok(config);
    const client = new ClickHouseHttpClient(config);
    await client.initialize();
    await client.insert("incidents", [{
      incident_id: `incident-${suffix}`,
      tenant_id: `tenant-${suffix}`,
      service: "checkout-api",
      environment: "integration",
      state: "open",
      started_at: "2026-11-29T10:00:00.000Z",
      last_event_at: "2026-11-29T10:01:00.000Z",
      event_count: 3,
      leading_cause: "downstream_timeout",
      confidence: "high",
      investigation_json: "{}",
      updated_at: "2026-11-29T10:01:00.000Z"
    }]);
    const rows = await client.query<{ incident_id: string; event_count: number }>(
      `SELECT incident_id, event_count FROM ${database}.incidents WHERE tenant_id = {tenant:String}`,
      { tenant: `tenant-${suffix}` }
    );
    assert.deepEqual(rows, [{ incident_id: `incident-${suffix}`, event_count: 3 }]);
  } finally {
    await execute(url, username, password, `DROP DATABASE IF EXISTS ${database}`);
  }
});
