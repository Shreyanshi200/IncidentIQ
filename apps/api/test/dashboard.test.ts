import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { sql } from "kysely";
import { ApiKeysService } from "../src/api-keys.service.js";
import { AiExplanationService } from "../src/ai-explanation.service.js";
import { createApp } from "../src/app.js";
import { DatabaseService } from "../src/database.js";
import { DashboardService, type DashboardIncidentDetail, type DashboardIncidentPage, type DashboardInvestigationBrief, type DashboardOverview, type DashboardTimelineEvent } from "../src/dashboard.service.js";
import { describeReportEvent } from "../src/incident-report.js";
import { clearTestTenants } from "./database-cleanup.js";

const databaseUrl = process.env.DATABASE_URL;

test("incident reports explain recovery evidence instead of exposing only attributes", () => {
  const base: Omit<DashboardTimelineEvent, "source" | "event_type" | "attributes"> = {
    event_id: "recovery",
    occurred_at: "2026-11-19T10:08:00.000Z",
    service: "checkout-api",
    environment: "production",
    severity: "info",
    version: "3.3.7",
    resource: "deployment/checkout-api"
  };
  assert.equal(describeReportEvent({ ...base, source: "kubernetes", event_type: "deployment_recovered", attributes: { status: "healthy", ready_replicas: 6, desired_replicas: 6 } }), "deployment/checkout-api recovered on version 3.3.7 with 6 of 6 replicas ready.");
  assert.equal(describeReportEvent({ ...base, source: "alertmanager", event_type: "alert_resolved", attributes: { status: "resolved", alertname: "CheckoutHighErrorRate", current_value: "0.8%", threshold: "5%" } }), "CheckoutHighErrorRate resolved at 0.8%; configured threshold is 5%.");
});

test("dashboard aggregates and relabels legacy repeated cross-service factors", () => {
  const timeline: DashboardTimelineEvent[] = Array.from({ length: 5 }, (_, index) => String.fromCharCode(97 + index)).flatMap((suffix, index) => [
    {
      event_id: `payment-${suffix}`,
      occurred_at: `2026-11-20T10:0${index + 1}:00.000Z`,
      service: "payments-api",
      environment: "production",
      source: "node_sdk",
      event_type: "database_timeout",
      severity: "error",
      trace_id: `trace-${suffix}`,
      attributes: { dependency: "postgres-primary" }
    },
    {
      event_id: `checkout-${suffix}`,
      occurred_at: `2026-11-20T10:0${index + 1}:02.000Z`,
      service: "checkout-api",
      environment: "production",
      source: "node_sdk",
      event_type: "checkout_failed",
      severity: "error",
      trace_id: `trace-${suffix}`,
      attributes: { dependency: "payments-api" }
    }
  ]);
  const factors = Array.from({ length: 5 }, (_, index) => String.fromCharCode(97 + index)).flatMap((suffix) => [
    { name: "propagation_order", score: 4, evidence_ids: [`payment-${suffix}`, `checkout-${suffix}`] },
    { name: "entity_match", score: 3, evidence_ids: [`payment-${suffix}`, `checkout-${suffix}`] }
  ]);
  const service = new DashboardService({} as never, {} as never, {} as never, {} as never);
  const brief = (service as unknown as {
    brief(cause: string, confidence: string, investigation: unknown, events: DashboardTimelineEvent[]): DashboardInvestigationBrief;
  }).brief("downstream_timeout", "high", { candidates: [{ cause: "downstream_timeout", score: 35, factors }] }, timeline);

  assert.deepEqual(brief.supporting_evidence.map((factor) => factor.name), ["propagation_order", "trace_link"]);
  assert.deepEqual(brief.supporting_evidence.map((factor) => factor.score), [12, 9]);
  assert.deepEqual(brief.supporting_evidence.map((factor) => factor.evidence_ids.length), [10, 10]);
  assert.equal(brief.candidates[0]?.score, 21);
  assert.match(brief.summary, /5 correlated traces show payments-api failures preceding checkout-api failures/i);
  assert.doesNotMatch(brief.summary, /postgres-primary/i);
  assert.equal("context" in brief, false);
  assert.match(brief.supporting_evidence[0]?.description ?? "", /across 5 shared traces.*payments-api.*before checkout-api/i);
  assert.match(brief.supporting_evidence[1]?.description ?? "", /5 shared traces link payments-api and checkout-api/i);
});

test("dashboard archive is tenant scoped and reconstructs a read-only investigation", async () => {
  const timeline = [{
    event_id: "archived-event",
    occurred_at: "2026-01-01T10:00:00.000Z",
    received_at: "2026-01-01T10:00:01.000Z",
    tenant_id: "archive-tenant",
    environment: "production",
    service: "checkout-api",
    source: "node_sdk" as const,
    event_type: "checkout_failed",
    severity: "error" as const,
    attributes: { route: "/checkout" }
  }];
  const archived = {
    incident_id: "archived-incident",
    service: "checkout-api",
    environment: "production",
    state: "open",
    started_at: timeline[0]!.occurred_at,
    last_event_at: timeline[0]!.occurred_at,
    event_count: 1,
    leading_cause: "unknown",
    confidence: "low",
    investigation: { timeline, candidates: [], next_checks: ["Inspect the archived application logs."] }
  };
  const calls: string[] = [];
  const archive = {
    archivedIncidents: async (tenantId: string) => { calls.push(tenantId); return [archived]; },
    archivedIncident: async (tenantId: string) => { calls.push(tenantId); return archived; }
  };
  const service = new DashboardService(
    {} as never,
    { tenantId: async () => "archive-tenant" } as never,
    { available: () => true } as never,
    archive as never
  );

  assert.equal((await service.archivedIncidents(undefined, {})).items[0]?.incident_id, "archived-incident");
  const detail = await service.archivedIncident(undefined, "archived-incident");
  assert.equal(detail?.archived, true);
  assert.equal(detail?.ai_available, false);
  assert.deepEqual(detail?.next_checks, ["Inspect the archived application logs."]);
  assert.deepEqual(detail?.timeline.map((event) => event.event_id), ["archived-event"]);
  assert.deepEqual(calls, ["archive-tenant", "archive-tenant"]);
});

test("dashboard exchanges a read key for a tenant-scoped secure session", { skip: !databaseUrl }, async () => {
  const app = await createApp();
  const tenant = `test-${randomUUID()}`;
  await app.listen(0, "127.0.0.1");
  try {
    const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const apiKeys = app.get(ApiKeysService);
    const ingestionKey = (await apiKeys.create("ingest", tenant)).key;
    const readKey = (await apiKeys.create("read", tenant)).key;
    const service = `dashboard-${randomUUID()}`;
    const environment = `test-${randomUUID()}`;
    const secondaryEnvironment = `staging-${randomUUID()}`;
    const event = {
      event_id: `dashboard-event-${randomUUID()}`,
      occurred_at: "2026-11-18T10:00:00.000Z",
      tenant_id: tenant,
      environment,
      service,
      source: "github_actions",
      event_type: "deployment",
      severity: "info",
      attributes: { state: "success" }
    };

    const ingestion = await fetch(`${baseUrl}/v1/events/batch`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ingestionKey}` },
      body: JSON.stringify({ events: [event, { ...event, event_id: `dashboard-event-${randomUUID()}`, environment: secondaryEnvironment, occurred_at: "2026-11-18T10:01:00.000Z" }] })
    });
    assert.deepEqual(await ingestion.json(), { accepted: 2, duplicates: 0 });

    const missing = await fetch(`${baseUrl}/v1/dashboard/overview`);
    assert.equal(missing.status, 401);
    const forbidden = await fetch(`${baseUrl}/v1/dashboard/session`, { method: "POST", headers: { authorization: `Bearer ${ingestionKey}` } });
    assert.equal(forbidden.status, 401);
    const sessionResponse = await fetch(`${baseUrl}/v1/dashboard/session`, {
      method: "POST",
      headers: { authorization: `Bearer ${readKey}`, "x-forwarded-proto": "https" }
    });
    assert.equal(sessionResponse.status, 201);
    const setCookie = sessionResponse.headers.get("set-cookie");
    assert.match(setCookie ?? "", /incidentiq_session=.*HttpOnly.*SameSite=Strict.*Secure/);
    const sessionCookie = setCookie?.split(";")[0];
    assert.ok(sessionCookie);
    const tampered = await fetch(`${baseUrl}/v1/dashboard/overview`, { headers: { cookie: `${sessionCookie}x` } });
    assert.equal(tampered.status, 401);
    const overviewResponse = await fetch(`${baseUrl}/v1/dashboard/overview`, { headers: { cookie: sessionCookie } });
    assert.equal(overviewResponse.status, 200);
    const overview = await overviewResponse.json() as DashboardOverview;
    assert.deepEqual(overview.services.find((item) => item.service === service), {
      service,
      environments: [secondaryEnvironment, environment].sort(),
      event_count: 2,
      last_event_at: "2026-11-18T10:01:00.000Z",
      sources: ["github_actions"]
    });
    assert.ok(overview.environments.some((item) => item.environment === environment && item.service_count === 1 && item.event_count === 1));
    const githubActions = overview.integrations.find((item) => item.source === "github_actions");
    assert.ok(githubActions);
    assert.ok(githubActions.event_count >= 1);
    assert.ok(githubActions.recent_event_count >= 1);
    assert.ok(!Number.isNaN(Date.parse(githubActions.last_event_at)));
    assert.deepEqual(overview.streaming, { enabled: false, ready: true });
    const readRecord = await app.get(DatabaseService).db.selectFrom("api_keys").select("key_id").where("key_hash", "=", createHash("sha256").update(readKey).digest("hex")).executeTakeFirstOrThrow();
    await app.get(DatabaseService).db.updateTable("api_keys").set({ revoked_at: new Date().toISOString() }).where("key_id", "=", readRecord.key_id).execute();
    assert.equal((await fetch(`${baseUrl}/v1/dashboard/overview`, { headers: { cookie: sessionCookie } })).status, 401);
    const logout = await fetch(`${baseUrl}/v1/dashboard/session`, { method: "DELETE", headers: { "x-forwarded-proto": "https" } });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("set-cookie") ?? "", /incidentiq_session=;.*Max-Age=0.*Secure/);
  } finally {
    await clearTestTenants(app.get(DatabaseService), tenant);
    await app.close();
  }
});

test("dashboard lists tenant-scoped incidents, filters them, and returns their evidence timeline", { skip: !databaseUrl }, async () => {
  const app = await createApp();
  const tenant = `test-${randomUUID()}`;
  const otherTenant = `test-${randomUUID()}`;
  await app.listen(0, "127.0.0.1");
  try {
    const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const apiKeys = app.get(ApiKeysService);
    const ingestionKey = (await apiKeys.create("ingest", tenant)).key;
    const readKey = (await apiKeys.create("read", tenant)).key;
    const otherKey = (await apiKeys.create("ingest", otherTenant)).key;
    const service = `payments-${randomUUID()}`;
    const environment = "production";
    const otherService = `catalog-${randomUUID()}`;
    const events = [
      {
        event_id: `deploy-${randomUUID()}`,
        occurred_at: "2026-11-19T10:00:00.000Z",
        tenant_id: tenant,
        environment,
        service,
        source: "github_actions",
        event_type: "deployment",
        severity: "info",
        version: "1.2.3",
        attributes: { state: "success" }
      },
      {
        event_id: `error-${randomUUID()}`,
        occurred_at: "2026-11-19T10:01:00.000Z",
        tenant_id: tenant,
        environment,
        service,
        source: "node_sdk",
        event_type: "checkout_failed",
        severity: "critical",
        version: "1.2.3",
        attributes: { route: "/checkout" }
      },
      {
        event_id: `restart-${randomUUID()}`,
        occurred_at: "2026-11-19T10:02:00.000Z",
        tenant_id: tenant,
        environment,
        service,
        source: "kubernetes",
        event_type: "pod_restart",
        severity: "warning",
        resource: `pod/payments/${service}`,
        attributes: { restarts: 1 }
      },
      {
        event_id: `other-${randomUUID()}`,
        occurred_at: "2026-11-19T10:03:00.000Z",
        tenant_id: tenant,
        environment: "staging",
        service: otherService,
        source: "node_sdk",
        event_type: "exception",
        severity: "error",
        attributes: { message: "timeout" }
      }
    ];
    const accepted = await fetch(`${baseUrl}/v1/events/batch`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ingestionKey}` },
      body: JSON.stringify({ events })
    });
    assert.deepEqual(await accepted.json(), { accepted: events.length, duplicates: 0 });
    const otherTenantEvent = await fetch(`${baseUrl}/v1/events/batch`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${otherKey}` },
      body: JSON.stringify({ events: [{ ...events[1], event_id: `other-tenant-${randomUUID()}`, tenant_id: otherTenant }] })
    });
    assert.deepEqual(await otherTenantEvent.json(), { accepted: 1, duplicates: 0 });
    const otherIncident = await app.get(DatabaseService).db.selectFrom("incidents").select("incident_id").where("tenant_id", "=", otherTenant).executeTakeFirstOrThrow();

    const session = await fetch(`${baseUrl}/v1/dashboard/session`, { method: "POST", headers: { authorization: `Bearer ${readKey}` } });
    const cookie = session.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const incidents = await fetch(`${baseUrl}/v1/dashboard/incidents?service=${encodeURIComponent(service)}&environment=${environment}`, { headers: { cookie } });
    assert.equal(incidents.status, 200);
    const listed = await incidents.json() as DashboardIncidentPage;
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0]?.service, service);
    assert.equal(listed.items[0]?.event_count, 3);
    assert.equal(listed.items[0]?.leading_cause, "bad_release");

    const sourceFiltered = await fetch(`${baseUrl}/v1/dashboard/incidents?source=github_actions`, { headers: { cookie } });
    const bySource = await sourceFiltered.json() as DashboardIncidentPage;
    assert.deepEqual(bySource.items.map((item) => item.incident_id), [listed.items[0]?.incident_id]);
    const detail = await fetch(`${baseUrl}/v1/dashboard/incidents/${listed.items[0]?.incident_id}`, { headers: { cookie } });
    assert.equal(detail.status, 200);
    const incident = await detail.json() as {
      brief: { headline: string; summary: string; supporting_evidence: Array<{ name: string; description: string; evidence_ids: string[] }>; candidates: Array<{ cause: string; score: number }> };
      timeline: Array<{ event_id: string; source: string; event_type: string }>;
      next_checks: string[];
    };
    assert.deepEqual(incident.timeline.map((event) => event.event_id), events.slice(0, 3).map((event) => event.event_id));
    assert.deepEqual(incident.timeline.map((event) => `${event.source}:${event.event_type}`), ["github_actions:deployment", "node_sdk:checkout_failed", "kubernetes:pod_restart"]);
    assert.match(incident.brief.headline, /release/i);
    assert.match(incident.brief.summary, /1\.2\.3.*\/checkout/);
    assert.ok(incident.brief.supporting_evidence.some((factor) => factor.name === "version_match" && factor.evidence_ids.length === 2));
    assert.match(incident.brief.supporting_evidence.find((factor) => factor.name === "temporal_proximity")?.description ?? "", /deployment of version 1\.2\.3.*1 minute later.*checkout failed on \/checkout/i);
    assert.equal(incident.brief.candidates[0]?.cause, "bad_release");
    assert.ok(incident.next_checks.some((check) => check.includes("/checkout") && check.includes("1.2.3")));
    let aiCalls = 0;
    let releaseAi!: () => void;
    let markAiStarted!: () => void;
    const aiGate = new Promise<void>((resolve) => { releaseAi = resolve; });
    const aiStarted = new Promise<void>((resolve) => { markAiStarted = resolve; });
    app.get(AiExplanationService).generate = async () => {
      aiCalls += 1;
      markAiStarted();
      await aiGate;
      return {
        summary: "The stored deployment and checkout failure support a release regression.",
        likely_cause: "The checkout failure is linked to version 1.2.3.",
        confidence_basis: "The deployment and failure share a version and occurred one minute apart.",
        evidence: [{ claim: "The failure followed the deployment.", evidence_ids: events.slice(0, 2).map((event) => event.event_id) }],
        next_checks: [{ action: "Compare the checkout change in version 1.2.3.", reason: "That release immediately preceded the failure.", evidence_ids: events.slice(0, 2).map((event) => event.event_id) }],
        limitations: ["No pre-release error-rate baseline is stored."],
        generated_at: "2026-11-19T10:04:00.000Z",
        model: "test-model"
      };
    };
    await app.get(DatabaseService).db
      .updateTable("incidents")
      .set({ updated_at: sql`'2026-11-19T10:03:00.123456Z'::timestamptz` })
      .where("incident_id", "=", listed.items[0]!.incident_id)
      .execute();
    const explanationUrl = `${baseUrl}/v1/dashboard/incidents/${listed.items[0]?.incident_id}/ai-explanation`;
    const pendingExplanation = fetch(explanationUrl, { method: "POST", headers: { cookie } });
    await aiStarted;
    const duplicateResponse = await fetch(explanationUrl, { method: "POST", headers: { cookie } });
    assert.equal(duplicateResponse.status, 409);
    assert.match((await duplicateResponse.json() as { message: string }).message, /already being generated/i);
    releaseAi();
    const explanationResponse = await pendingExplanation;
    assert.equal(explanationResponse.status, 201);
    const explanation = await explanationResponse.json() as { model: string; evidence: Array<{ evidence_ids: string[] }> };
    assert.equal(explanation.model, "test-model");
    assert.deepEqual(explanation.evidence[0]?.evidence_ids, events.slice(0, 2).map((event) => event.event_id));
    const cachedResponse = await fetch(explanationUrl, { method: "POST", headers: { cookie } });
    assert.equal(cachedResponse.status, 201);
    assert.equal(aiCalls, 1);
    const refreshedDetail = await fetch(`${baseUrl}/v1/dashboard/incidents/${listed.items[0]?.incident_id}`, { headers: { cookie } });
    assert.equal((await refreshedDetail.json() as { ai_explanation?: { model: string } }).ai_explanation?.model, "test-model");
    const reportResponse = await fetch(`${baseUrl}/v1/dashboard/incidents/${listed.items[0]?.incident_id}/report`, { headers: { cookie } });
    assert.equal(reportResponse.status, 200);
    assert.match(reportResponse.headers.get("content-type") ?? "", /application\/pdf/);
    assert.match(reportResponse.headers.get("content-disposition") ?? "", /attachment; filename="incidentiq-.*\.pdf"/);
    const report = Buffer.from(await reportResponse.arrayBuffer());
    assert.equal(report.subarray(0, 5).toString("ascii"), "%PDF-");
    assert.ok(report.length > 3_000);
    const crossTenant = await fetch(`${baseUrl}/v1/dashboard/incidents/${otherIncident.incident_id}`, { headers: { cookie } });
    assert.equal(crossTenant.status, 404);
    const crossTenantReport = await fetch(`${baseUrl}/v1/dashboard/incidents/${otherIncident.incident_id}/report`, { headers: { cookie } });
    assert.equal(crossTenantReport.status, 404);
    const crossTenantExplanation = await fetch(`${baseUrl}/v1/dashboard/incidents/${otherIncident.incident_id}/ai-explanation`, { method: "POST", headers: { cookie } });
    assert.equal(crossTenantExplanation.status, 404);
  } finally {
    await clearTestTenants(app.get(DatabaseService), tenant, otherTenant);
    await app.close();
  }
});

test("dashboard builds an isolated multi-hop investigation from evidence-backed service links", { skip: !databaseUrl }, async () => {
  const app = await createApp();
  const tenant = `cross-service-${randomUUID()}`;
  const otherTenant = `cross-service-${randomUUID()}`;
  await app.listen(0, "127.0.0.1");
  try {
    const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const apiKeys = app.get(ApiKeysService);
    const ingestionKey = (await apiKeys.create("ingest", tenant)).key;
    const readKey = (await apiKeys.create("read", tenant)).key;
    const otherIngestionKey = (await apiKeys.create("ingest", otherTenant)).key;
    const database = `postgres-${randomUUID()}`;
    const payments = `payments-${randomUUID()}`;
    const checkout = `checkout-${randomUUID()}`;
    const catalog = `catalog-${randomUUID()}`;
    const environment = "production";
    const events = [
      {
        event_id: `checkout-deploy-${randomUUID()}`,
        occurred_at: "2026-11-21T10:00:00.000Z",
        tenant_id: tenant,
        environment,
        service: checkout,
        source: "github_actions",
        event_type: "deployment",
        severity: "info",
        version: "8.2.0",
        attributes: { deployment_status: "success" }
      },
      {
        event_id: `database-timeout-${randomUUID()}`,
        occurred_at: "2026-11-21T10:01:00.000Z",
        tenant_id: tenant,
        environment,
        service: database,
        source: "node_sdk",
        event_type: "database_timeout",
        severity: "error",
        trace_id: "trace-database-payments",
        attributes: { message: "Database connection timed out" }
      },
      {
        event_id: `payments-database-${randomUUID()}`,
        occurred_at: "2026-11-21T10:01:01.000Z",
        tenant_id: tenant,
        environment,
        service: payments,
        source: "node_sdk",
        event_type: "dependency_timeout",
        severity: "critical",
        trace_id: "trace-database-payments",
        attributes: { dependency: database, route: "POST /authorize", message: "Database connection timed out" }
      },
      {
        event_id: `payments-checkout-a-${randomUUID()}`,
        occurred_at: "2026-11-21T10:01:30.000Z",
        tenant_id: tenant,
        environment,
        service: payments,
        source: "node_sdk",
        event_type: "authorization_timeout",
        severity: "error",
        trace_id: "trace-payments-checkout-a",
        attributes: { message: "Payment authorization timed out" }
      },
      {
        event_id: `checkout-payments-a-${randomUUID()}`,
        occurred_at: "2026-11-21T10:01:31.000Z",
        tenant_id: tenant,
        environment,
        service: checkout,
        source: "node_sdk",
        event_type: "checkout_failed",
        severity: "critical",
        trace_id: "trace-payments-checkout-a",
        attributes: { dependency: payments, route: "POST /checkout", message: "Payment authorization timed out" }
      },
      {
        event_id: `payments-checkout-b-${randomUUID()}`,
        occurred_at: "2026-11-21T10:02:00.000Z",
        tenant_id: tenant,
        environment,
        service: payments,
        source: "node_sdk",
        event_type: "capture_timeout",
        severity: "error",
        trace_id: "trace-payments-checkout-b",
        attributes: { message: "Payment capture timed out" }
      },
      {
        event_id: `checkout-payments-b-${randomUUID()}`,
        occurred_at: "2026-11-21T10:02:01.000Z",
        tenant_id: tenant,
        environment,
        service: checkout,
        source: "node_sdk",
        event_type: "checkout_failed",
        severity: "critical",
        trace_id: "trace-payments-checkout-b",
        attributes: { dependency: payments, route: "POST /checkout", message: "Payment capture timed out" }
      },
      {
        event_id: `unrelated-${randomUUID()}`,
        occurred_at: "2026-11-21T10:02:01.000Z",
        tenant_id: tenant,
        environment,
        service: catalog,
        source: "node_sdk",
        event_type: "exception",
        severity: "error",
        attributes: { message: "Independent catalog failure" }
      },
      {
        event_id: `staging-${randomUUID()}`,
        occurred_at: "2026-11-21T10:02:02.000Z",
        tenant_id: tenant,
        environment: "staging",
        service: checkout,
        source: "node_sdk",
        event_type: "checkout_failed",
        severity: "critical",
        trace_id: "trace-payments-checkout-b",
        attributes: { dependency: payments, message: "Staging-only failure" }
      }
    ];
    for (const event of events) {
      const response = await fetch(`${baseUrl}/v1/events/batch`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${ingestionKey}` },
        body: JSON.stringify({ events: [event] })
      });
      assert.deepEqual(await response.json(), { accepted: 1, duplicates: 0 });
    }
    const otherTenantEvent = { ...events[6], event_id: `other-tenant-${randomUUID()}`, tenant_id: otherTenant, occurred_at: "2026-11-21T10:02:03.000Z" };
    const otherResponse = await fetch(`${baseUrl}/v1/events/batch`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${otherIngestionKey}` },
      body: JSON.stringify({ events: [otherTenantEvent] })
    });
    assert.deepEqual(await otherResponse.json(), { accepted: 1, duplicates: 0 });
    const session = await fetch(`${baseUrl}/v1/dashboard/session`, { method: "POST", headers: { authorization: `Bearer ${readKey}` } });
    const cookie = session.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const listed = await fetch(`${baseUrl}/v1/dashboard/incidents?service=${encodeURIComponent(checkout)}&environment=${environment}`, { headers: { cookie } });
    const checkoutIncident = (await listed.json() as DashboardIncidentPage).items[0];
    assert.ok(checkoutIncident);
    const detail = await fetch(`${baseUrl}/v1/dashboard/incidents/${checkoutIncident.incident_id}`, { headers: { cookie } });
    const incident = await detail.json() as {
      event_count: number;
      leading_cause: string;
      timeline: Array<{ event_id: string }>;
      cross_service?: { related_incident_ids: string[]; services: Array<{ service: string; role: string }>; links: Array<{ reason: string; from_service: string; to_service: string }> };
    };
    assert.equal(incident.event_count, 7);
    assert.equal(incident.leading_cause, "downstream_timeout");
    assert.deepEqual(incident.timeline.map((event) => event.event_id), events.slice(0, 7).map((event) => event.event_id));
    assert.ok(incident.cross_service);
    assert.equal(incident.cross_service.related_incident_ids.length, 2);
    assert.deepEqual(incident.cross_service.services, [
      { service: database, event_count: 1, role: "linked" },
      { service: payments, event_count: 3, role: "linked" },
      { service: checkout, event_count: 3, role: "primary" }
    ]);
    assert.ok(incident.cross_service.links.some((link) => link.reason === "shared_trace" && link.from_service === database && link.to_service === payments));
    assert.ok(incident.cross_service.links.some((link) => link.reason === "declared_dependency" && link.from_service === database && link.to_service === payments));
    assert.ok(incident.cross_service.links.some((link) => link.reason === "shared_trace" && link.from_service === payments && link.to_service === checkout));
    assert.ok(incident.cross_service.links.some((link) => link.reason === "declared_dependency" && link.from_service === payments && link.to_service === checkout));
    assert.ok(!incident.cross_service.services.some((service) => service.service === catalog));
    assert.ok(!incident.timeline.some((event) => event.event_id === events[7]?.event_id || event.event_id === events[8]?.event_id || event.event_id === otherTenantEvent.event_id));
    const report = await fetch(`${baseUrl}/v1/dashboard/incidents/${checkoutIncident.incident_id}/report`, { headers: { cookie } });
    assert.equal(report.status, 200);
    assert.match(report.headers.get("content-type") ?? "", /application\/pdf/);
    assert.equal(Buffer.from(await report.arrayBuffer()).subarray(0, 5).toString("ascii"), "%PDF-");
  } finally {
    await clearTestTenants(app.get(DatabaseService), tenant);
    await clearTestTenants(app.get(DatabaseService), otherTenant);
    await app.close();
  }
});

test("dashboard considers every incident inside the evidence window", { skip: !databaseUrl }, async () => {
  const app = await createApp();
  const tenant = `cross-service-volume-${randomUUID()}`;
  await app.listen(0, "127.0.0.1");
  try {
    const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const readKey = (await app.get(ApiKeysService).create("read", tenant)).key;
    const database = app.get(DatabaseService).db;
    const noise = Array.from({ length: 101 }, (_, index) => ({
      incidentId: `volume-noise-${randomUUID()}-${index}`,
      eventId: `volume-noise-event-${randomUUID()}-${index}`,
      service: `noise-${index}`
    }));
    const linkedIncidentId = `volume-linked-${randomUUID()}`;
    const linkedEventId = `volume-linked-event-${randomUUID()}`;
    const primaryIncidentId = `volume-primary-${randomUUID()}`;
    const primaryEventId = `volume-primary-event-${randomUUID()}`;
    const incidentRows = [
      ...noise.map((item) => ({ incident_id: item.incidentId, service: item.service, started_at: "2026-11-21T10:05:00.000Z", last_event_at: "2026-11-21T10:05:00.000Z" })),
      { incident_id: linkedIncidentId, service: "payments-api", started_at: "2026-11-21T10:00:00.000Z", last_event_at: "2026-11-21T10:00:00.000Z" },
      { incident_id: primaryIncidentId, service: "checkout-api", started_at: "2026-11-21T10:05:01.000Z", last_event_at: "2026-11-21T10:05:01.000Z" }
    ];
    await database.insertInto("incidents").values(incidentRows.map((item) => ({
      ...item,
      tenant_id: tenant,
      environment: "production",
      state: "open",
      event_count: 1,
      leading_cause: "ambiguous",
      confidence: "low",
      investigation: { next_checks: [] }
    }))).execute();
    const sourceRows = [
      ...noise.map((item) => ({ event_id: item.eventId, service: item.service, occurred_at: "2026-11-21T10:05:00.000Z", trace_id: null, attributes: {} })),
      { event_id: linkedEventId, service: "payments-api", occurred_at: "2026-11-21T10:00:00.000Z", trace_id: "volume-shared-trace", attributes: {} },
      { event_id: primaryEventId, service: "checkout-api", occurred_at: "2026-11-21T10:05:01.000Z", trace_id: "volume-shared-trace", attributes: { dependency: "payments-api" } }
    ];
    await database.insertInto("source_events").values(sourceRows.map((item) => ({
      ...item,
      received_at: item.occurred_at,
      tenant_id: tenant,
      environment: "production",
      source: "node_sdk" as const,
      event_type: "dependency_timeout",
      severity: "error" as const,
      version: null,
      resource: null
    }))).execute();
    await database.insertInto("incident_events").values([
      ...noise.map((item) => ({ incident_id: item.incidentId, event_id: item.eventId })),
      { incident_id: linkedIncidentId, event_id: linkedEventId },
      { incident_id: primaryIncidentId, event_id: primaryEventId }
    ]).execute();

    const session = await fetch(`${baseUrl}/v1/dashboard/session`, { method: "POST", headers: { authorization: `Bearer ${readKey}` } });
    const cookie = session.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const response = await fetch(`${baseUrl}/v1/dashboard/incidents/${primaryIncidentId}`, { headers: { cookie } });
    const incident = await response.json() as DashboardIncidentDetail;
    assert.equal(response.status, 200);
    assert.deepEqual(incident.timeline.map((event) => event.event_id), [linkedEventId, primaryEventId]);
    assert.equal(incident.cross_service?.related_incident_ids.includes(linkedIncidentId), true);
  } finally {
    await clearTestTenants(app.get(DatabaseService), tenant);
    await app.close();
  }
});

test("dashboard pages tenant-scoped incident lists with an opaque stable cursor", { skip: !databaseUrl }, async () => {
  const app = await createApp();
  const tenant = `test-${randomUUID()}`;
  await app.listen(0, "127.0.0.1");
  try {
    const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const apiKeys = app.get(ApiKeysService);
    const readKey = (await apiKeys.create("read", tenant)).key;
    const database = app.get(DatabaseService).db;
    const identifiers = Array.from({ length: 26 }, (_, index) => `page-${randomUUID()}-${index}`);

    await database
      .insertInto("incidents")
      .values(identifiers.map((incident_id, index) => ({
        incident_id,
        tenant_id: tenant,
        service: `service-${index}`,
        environment: "test",
        state: "open",
        started_at: new Date(Date.UTC(2026, 10, 19, 10, 0, index)).toISOString(),
        last_event_at: new Date(Date.UTC(2026, 10, 19, 10, 0, index)).toISOString(),
        event_count: 1,
        leading_cause: "ambiguous",
        confidence: "low",
        investigation: { next_checks: [] }
      })))
      .execute();

    const session = await fetch(`${baseUrl}/v1/dashboard/session`, { method: "POST", headers: { authorization: `Bearer ${readKey}` } });
    const cookie = session.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const firstResponse = await fetch(`${baseUrl}/v1/dashboard/incidents`, { headers: { cookie } });
    assert.equal(firstResponse.status, 200);
    const firstPage = await firstResponse.json() as DashboardIncidentPage;
    assert.equal(firstPage.items.length, 25);
    assert.ok(firstPage.next_cursor);

    const secondResponse = await fetch(`${baseUrl}/v1/dashboard/incidents?cursor=${encodeURIComponent(firstPage.next_cursor ?? "")}`, { headers: { cookie } });
    assert.equal(secondResponse.status, 200);
    const secondPage = await secondResponse.json() as DashboardIncidentPage;
    assert.equal(secondPage.items.length, 1);
    assert.equal(secondPage.next_cursor, undefined);
    assert.deepEqual(
      new Set([...firstPage.items, ...secondPage.items].map((item) => item.incident_id)),
      new Set(identifiers)
    );

    const malformed = await fetch(`${baseUrl}/v1/dashboard/incidents?cursor=not-a-cursor`, { headers: { cookie } });
    assert.equal(malformed.status, 400);
  } finally {
    await clearTestTenants(app.get(DatabaseService), tenant);
    await app.close();
  }
});
