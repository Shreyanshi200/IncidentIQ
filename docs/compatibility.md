# Compatibility and support boundaries

This document defines the combinations IncidentIQ v1.0.0 is tested against. A component may work outside these boundaries, but the project does not claim that combination is supported until CI or a documented release rehearsal verifies it.

## Supported runtime matrix

| Component | Supported or tested version | Notes |
| --- | --- | --- |
| Node.js | 24.x | Used by CI and the published API and collector images. Local development on newer Node releases is not a release guarantee. |
| pnpm | 11.6.0 | Pinned by `packageManager` and used by CI. |
| PostgreSQL | 18 | Mandatory operational store and the only required external data service. |
| Kafka | 4.4.0 | Optional streaming profile; CI verifies a real broker with KafkaJS. Managed Kafka must provide the documented protocol, TLS, SASL, topic, and ACL behavior. |
| ClickHouse | 26.8.40.7 | Optional analytics profile; CI verifies real table creation, insertion, and parameterized reads. |
| Docker Compose | v2 | Used by the local and single-host production guides. |
| OpenAI | Responses API with structured JSON output | Optional; the configured model must support the response format and limits in the AI guide. |

The checked-in Docker images are the reproducible reference environment. Patch updates should be proposed and verified through CI rather than changed only in a production host.

## Product and package versions

The IncidentIQ product release, public SDK, and event schema have independent versions:

| Artifact | v1.0.0 compatibility |
| --- | --- |
| IncidentIQ API, dashboard, CLI, GitHub Action, and Kubernetes collector | Product release `v1.0.0`; deploy these from the same release. |
| `@incidentiqhq/node-sdk` | `0.1.x` |
| `@incidentiqhq/event-schema` | `0.1.x` |
| HTTP ingestion contract | `/v1/events/batch` |
| Kafka envelope | Version `1`, accepted only through the IncidentIQ producer/consumer pair. |

The API and dashboard must come from the same product release. Do not independently mix dashboard assets, CLI migrations, or integration source from different tags. Public npm packages are published only when their package contents change, so their versions do not follow every product tag.

## Supported deployment profiles

| Profile | Required services | Support boundary |
| --- | --- | --- |
| Standard | One IncidentIQ API process + PostgreSQL | Default and recommended profile. |
| Analytics | Standard + ClickHouse | PostgreSQL remains authoritative; ClickHouse is a retryable historical archive. |
| Streaming | Standard + Kafka | Kafka buffers validated batches; the built-in consumer persists them to PostgreSQL. |
| Streaming + analytics | Standard + Kafka + ClickHouse | Kafka precedes PostgreSQL; ClickHouse remains downstream of the PostgreSQL outbox. |

v1.0.0 supports one API process. Kafka does not make multiple API replicas supported: dashboard sessions and limits are process-local, and incident grouping has not been certified for active-active writers. PostgreSQL, Kafka, and ClickHouse are operated, secured, backed up, and monitored by the self-hosting user.

## Integration contract

- All producers call the authenticated HTTPS API. Applications never receive PostgreSQL, Kafka, or ClickHouse credentials.
- Each ingestion key belongs to one tenant; an event whose `tenant_id` differs from the key is rejected.
- Event IDs are the idempotency boundary. A producer retry must reuse the same stable event ID.
- Integrations are fail-open for the observed workload: a reporting failure must not crash an application, fail a deployment, or mutate Kubernetes resources.
- The Kubernetes collector is namespaced and read-only. Cluster-wide and multi-cluster collection are outside the v1.0.0 boundary.
- Alertmanager webhook delivery is supported; IncidentIQ does not scrape Prometheus.

## Upgrade and downgrade policy

Database migrations are forward-only and idempotent. Before every product upgrade:

1. back up PostgreSQL and verify that the backup can be restored;
2. use an immutable API image tag;
3. run migrations once as a controlled deployment step;
4. deploy the API and dashboard from the same release; and
5. run the post-upgrade checks in the [release readiness guide](release-readiness.md).

An application image rollback is safe only when the new release did not apply an incompatible migration. Otherwise restore the matching database backup. ClickHouse snapshots and Kafka retention are not substitutes for the PostgreSQL backup because PostgreSQL owns keys, deduplication, and active incident state.

## Explicit non-guarantees

v1.0.0 does not claim a universal requests-per-second capacity, multi-region availability, zero data loss under incorrectly configured broker retention, automatic disaster recovery, or a formal RPO/RTO. Operators establish those values with their infrastructure and the repeatable load and recovery drills in the release checklist.
