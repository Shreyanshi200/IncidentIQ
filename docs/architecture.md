# Architecture

IncidentIQ is a self-hosted TypeScript monorepo. Evidence producers send normalized events to one API, the incident engine groups and ranks related evidence, PostgreSQL stores the result, and operators investigate it through the dashboard or CLI.

## System overview

```mermaid
flowchart LR
  subgraph Producers[Evidence producers]
    SDK[Node.js SDK]
    GHA[GitHub Actions]
    K8S[Kubernetes collector]
    AM[Prometheus / Alertmanager]
  end

  subgraph IncidentIQ[IncidentIQ]
    API[NestJS API<br/>authentication · validation · redaction]
    ENGINE[Incident engine<br/>grouping · correlation · ranking]
    KAFKA[(Kafka<br/>optional streaming buffer)]
    DB[(PostgreSQL<br/>source events · incidents · key hashes)]
    CH[(ClickHouse<br/>optional historical archive)]
    DASH[React dashboard<br/>overview · investigations · PDF reports]
    CLI[CLI<br/>migrations · keys · inspection · fixtures]
  end

  AI[OpenAI Responses API<br/>optional · operator-requested]

  SDK -->|batched application events| API
  GHA -->|deployment context| API
  K8S -->|workload failures| API
  AM -->|firing and resolved alerts| API
  API -->|direct default| ENGINE
  API -->|optional validated + redacted batches| KAFKA
  KAFKA -->|at-least-once consumer| ENGINE
  ENGINE -->|one transaction| DB
  DB -.->|durable outbox · asynchronous| CH
  CH -->|tenant-scoped archived investigations| API
  DASH -->|session-cookie request| API
  API -->|tenant-scoped data| DASH
  API <-->|one redacted incident<br/>structured cited output| AI
  CLI -->|operator query| DB
  DB -->|events and incidents| CLI
```

## End-to-end data flow

1. A producer assigns a stable tenant, environment, service, event type, severity, occurrence time, and event ID.
2. The API authenticates the ingestion key and requires the event tenant to match the key's tenant.
3. The shared event schema validates the payload. The API replaces configured secret-like attribute fields with `[REDACTED]` and assigns its own receipt time.
4. By default, PostgreSQL inserts the source event by unique event ID. With optional Kafka streaming enabled, the API first publishes the validated and redacted batch with the tenant ID as its partition key. The consumer verifies that key, revalidates the event contract, reapplies secret-field redaction, and then performs the same insert. A retry of the same event becomes a safe duplicate rather than another observation.
5. For a newly inserted event, automatic detection opens or enriches an incident for the same tenant, service, and environment. The event and incident update run in the same database transaction.
6. The deterministic correlation package ranks candidate causes from recorded timing, entity, version, route, dependency, and resource evidence. Repeated factors are aggregated and their score contribution is capped after three occurrences, while every linked event remains traceable. Scores prioritize investigation; they are not probabilities.
7. An operator uses a read key once to create a tenant-scoped dashboard session. The dashboard loads the overview, incident list, detail, timeline, and PDF report through the API.
8. When explicitly requested and configured, the API sends only that incident's redacted stored evidence to OpenAI. It accepts a structured response only when every claim and check cites event IDs from the incident, then caches the result until new evidence replaces the investigation.
9. The CLI is an operator tool for migrations, key creation, evidence inspection, fixtures, and saved-incident workflows. Database operations connect directly to PostgreSQL; `fixture ingest` deliberately uses the authenticated API to exercise the production ingestion path.
10. With Kafka enabled, the consumer commits an offset only after the PostgreSQL event, incident update, and optional ClickHouse outbox record commit. Invalid Kafka records move to a dead-letter topic; transient PostgreSQL failures are retried without committing the source offset.
11. When ClickHouse is configured, the same PostgreSQL transaction queues each accepted event and updated incident snapshot. A background worker archives redacted records asynchronously, records successful delivery, and retries failures without blocking producer traffic.
12. When a PostgreSQL hot-retention window is configured, a periodic tiering pass deletes only archive-confirmed rows older than the cutoff. Recent operational evidence remains in PostgreSQL; complete long-term evidence remains in ClickHouse.

## Component responsibilities

| Component | Location | Responsibility |
| --- | --- | --- |
| API | `apps/api` | Ingestion, Alertmanager webhook, authentication, validation, redaction, automatic incidents, active and archived dashboard endpoints, optional AI explanation validation, and PDF generation |
| Dashboard | `apps/dashboard` | Secure Overview and Investigations interface for one read-key tenant |
| CLI | `apps/cli` | Database initialization, key creation, fixture workflows, event listing, correlation, and incident inspection |
| Event schema | `packages/event-schema` | Shared TypeScript event contract and runtime validation |
| Correlation | `packages/correlation` | Ordered timelines, deterministic candidate scoring, confidence, and next checks |
| Node.js SDK | `packages/node-sdk` | Bounded in-memory batching and fail-open application-event delivery |
| GitHub Action | `integrations/github-action` | Fail-open deployment context from a GitHub workflow |
| Kubernetes collector | `integrations/kubernetes-collector` | Namespace-scoped, read-only watches for curated Pod, Event, Deployment, and Job failures |
| PostgreSQL | `infrastructure/postgres` | Durable events, incidents, event links, migrations, and API-key hashes; application queries use Kysely |
| ClickHouse | Optional operator-provided service | Historical redacted events and incident snapshots delivered through the PostgreSQL outbox |
| Kafka | Optional operator-provided service | Tenant-keyed, at-least-once streaming buffer before PostgreSQL persistence |

## Integration contract

Every producer uses an ingestion key and the API's HTTPS base URL. The fields that make cross-source evidence useful must stay stable:

- `tenant_id` must match the ingestion key's tenant;
- `service` must identify the same deployable service across every producer;
- `environment` must use the same name across deployment, application, Kubernetes, and alert evidence;
- `occurred_at` must represent when the source observed the event;
- `event_id` must be stable across retries; and
- optional `version`, `resource`, `trace_id`, route, dependency, and commit attributes improve correlation and explanations.

See the [event data guide](event-data.md) for field ownership and the source-specific setup guides for the [Node.js SDK](integrations/node-sdk.md), [GitHub Actions](integrations/github-actions.md), [Kubernetes collector](integrations/kubernetes-collector.md), and [Alertmanager](integrations/alertmanager.md).

## Security and tenant boundaries

- Ingestion and read keys are separate. IncidentIQ stores only their hashes and operator-visible metadata; optional expiry and revocation are enforced on every authenticated request.
- An ingestion key can write events only for its assigned tenant.
- A read key starts an eight-hour signed browser session that can load only that tenant's dashboard data and reports.
- The raw read key is not stored in browser storage; the session cookie is `HttpOnly` and `SameSite=Strict`, with `Secure` on HTTPS.
- `INCIDENTIQ_SESSION_SECRET` signs browser sessions and is unrelated to either API key.
- `OPENAI_API_KEY` is optional, remains server-side, and is sent only to OpenAI. Enabling it sends the selected incident's redacted operational evidence to that external processor.
- PostgreSQL and the API container port should remain private behind an HTTPS reverse proxy.
- Optional ClickHouse and Kafka credentials remain server-side; both receive redacted operational records, never API-key hashes.
- Production responses include request IDs and defensive headers; JSON request logs exclude headers and bodies.

## Infrastructure ownership

The current product is self-hosted. The operator provides and owns:

- PostgreSQL and, when enabled, ClickHouse and Kafka, including their backups, retention, network policy, TLS settings, and capacity;
- the API host or container platform and its HTTPS endpoint;
- static hosting for the dashboard on the same origin as `/v1`;
- GitHub, Kubernetes, Prometheus, Alertmanager, and application infrastructure; and
- secret storage for ingestion keys, read keys, database credentials, and the session secret; and
- an OpenAI account, API key, model choice, usage budget, and data-processing approval when optional AI explanations are enabled.

IncidentIQ supplies the API and collector images, npm SDK, GitHub Action, database migrations, integration configuration, dashboard build, and operating guides. ClickHouse and Kafka are optional scale choices; neither is required for PostgreSQL-only installations.

## Current boundaries

- One API process and PostgreSQL are the supported production shape.
- ClickHouse archival and automatic hot/cold pruning are asynchronous and optional. The dashboard exposes archive queue/tiering status, active investigations read PostgreSQL, and a separate read-only tenant-scoped archive view reads latest historical incident snapshots from ClickHouse. It deliberately does not merge both stores into one ambiguous result list.
- Kafka is an optional, at-least-once ingestion buffer. The first version runs a consumer in the API process and relies on PostgreSQL event-ID uniqueness for safe redelivery; broker lag and dead-letter monitoring remain Kafka-platform responsibilities.
- Session and AI rate limits are process-local and reset when that API process restarts.
- The dashboard is single-operator and has no acknowledgement, assignment, or resolution workflow.
- Automatic incident records remain local to one tenant, service, and environment. The investigation layer builds a tenant-scoped cross-service view only from shared traces or declared dependency failures within the configured evidence window; unrelated simultaneous failures remain separate.
- Kubernetes collection is namespace-scoped and keeps watch checkpoints in memory.
- Correlation remains evidence-bounded and deterministic. Optional AI output is a cited second opinion and never changes stored scores or grouping.

For deployment details, follow the [production API deployment guide](deployment/api-production.md). For planned architectural changes, see the [roadmap](roadmap.md).
