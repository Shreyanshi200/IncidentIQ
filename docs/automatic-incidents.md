# Automatic incidents

IncidentIQ now turns live ingestion into an investigation automatically. It is intentionally a small first version: one open incident groups nearby evidence for one tenant, service, and environment.

## What opens an incident

With the default PostgreSQL-only path, every newly accepted event is evaluated inside the same database transaction that stores it. When optional Kafka streaming is enabled, the API first accepts the validated and redacted batch into Kafka; its consumer performs the same transaction shortly afterward.

- An event with severity `error` or `critical` opens an incident when no nearby incident exists.
- An event arriving within the configured activity gap of an open incident for the same tenant, service, and environment enriches that incident's timeline.
- The new incident includes matching service events from the configured preceding-context window. This lets a deployment be visible beside the error that followed it.
- `info` and `warning` events do not open incidents by themselves. They can still enrich a nearby open incident.

Incident IDs begin with `auto_`. The timeline is ordered by its event occurrence time and is stored with the incident, along with the current evidence-based cause ranking.

Both windows default to ten minutes. Override them before starting the API:

```sh
export INCIDENTIQ_INCIDENT_GAP_MINUTES=10
```

```sh
export INCIDENTIQ_CONTEXT_LOOKBACK_MINUTES=10
```

Only positive numbers are accepted; invalid values stop the API instead of silently changing incident grouping. The context lookback is also used as the temporal correlation window.

## Local test

Complete the [getting-started setup](getting-started.md) first. The API must be running and you need an `iiq_...` ingestion key.

In a second terminal, set the values for your local API and key:

```sh
export INCIDENTIQ_API_URL=http://localhost:3000
```

```sh
export INCIDENTIQ_API_KEY='iiq_replace_with_your_key'
```

Create a unique test suffix and current timestamp:

```sh
export INCIDENTIQ_TEST_ID="$(uuidgen | tr '[:upper:]' '[:lower:]')"
```

```sh
export INCIDENTIQ_OCCURRED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
```

```sh
export INCIDENTIQ_SERVICE="orders-$INCIDENTIQ_TEST_ID"
```

Send a deployment and an application error for the same service. The deployment is context; the error opens the incident.

```sh
curl --fail-with-body "$INCIDENTIQ_API_URL/v1/events/batch" \
  --header "Authorization: Bearer $INCIDENTIQ_API_KEY" \
  --header 'Content-Type: application/json' \
  --data "{\"events\":[{\"event_id\":\"local-deployment-$INCIDENTIQ_TEST_ID\",\"occurred_at\":\"$INCIDENTIQ_OCCURRED_AT\",\"tenant_id\":\"local\",\"environment\":\"local\",\"service\":\"$INCIDENTIQ_SERVICE\",\"source\":\"github_actions\",\"event_type\":\"deployment\",\"severity\":\"info\",\"version\":\"local-test\",\"attributes\":{\"state\":\"success\"}},{\"event_id\":\"local-error-$INCIDENTIQ_TEST_ID\",\"occurred_at\":\"$INCIDENTIQ_OCCURRED_AT\",\"tenant_id\":\"local\",\"environment\":\"local\",\"service\":\"$INCIDENTIQ_SERVICE\",\"source\":\"node_sdk\",\"event_type\":\"exception\",\"severity\":\"error\",\"version\":\"local-test\",\"attributes\":{\"message\":\"local incident test\"}}]}"
```

Expected response:

```json
{"accepted":2,"duplicates":0}
```

List incidents from the repository root:

```sh
pnpm incidentiq incidents list
```

You should see a new `auto_...` incident for your unique `orders-...` service. Copy its ID, then see its saved timeline and cause ranking:

```sh
pnpm incidentiq incidents explain auto_replace_with_the_listed_id
```

The command prints the unified timeline, ranked causes, evidence factors, and suggested checks. You can also export the same stored investigation:

```sh
pnpm incidentiq incidents export auto_replace_with_the_listed_id --format json
```

## Rehearse a production-like investigation

The small request above proves live ingestion. To judge whether the dashboard is useful during a realistic investigation, use the included 20-event checkout scenario. It contains a production release, application exceptions, Prometheus alerts, unhealthy pods, a crash loop, a failed rollout, rollback, and recovery evidence.

Validate the fixture:

```sh
pnpm incidentiq fixture validate demo/fixtures/production-checkout-regression.json
```

Clear the fixed fixture IDs if you have run it before:

```sh
pnpm incidentiq data clear --tenant local --confirm
```

Send the fixture through the authenticated ingestion API so automatic detection creates the incident:

```sh
pnpm incidentiq fixture ingest demo/fixtures/production-checkout-regression.json
```

Open the dashboard, select **Investigations**, and inspect the `checkout-api` production incident. You should see a high-confidence release hypothesis, the factors and alternative candidates behind it, contextual validation steps, and all 20 events in order. The raw attributes remain expandable so you can verify every plain-language summary.

Unlike `fixture load`, `fixture ingest` exercises API-key authentication, schema validation, redaction, duplicate handling, automatic detection, and service-local incident storage.

## Current boundaries

- Automatic detection runs only for events received by the API. Use `fixture ingest` for an end-to-end test; `fixture load` intentionally writes demo events directly to PostgreSQL and does not create automatic incidents.
- Incidents remain stored per tenant, service, and environment. The dashboard now presents an evidence-backed cross-service investigation when nearby service-local incidents share traces or have an explicit dependency failure; it does not destructively merge stored incident records.
- Incidents stay `open`; the dashboard lists them with an evidence-backed brief, candidate ranking, validation plan, and linked timeline. Acknowledgement, resolution, and notification workflow remain future work.
