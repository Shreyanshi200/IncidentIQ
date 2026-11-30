# Release roadmap

IncidentIQ is a stable single-operator, self-hosted incident intelligence platform. Version 1.0.0 is the latest completed product release. Completed changes are listed in the [changelog](../CHANGELOG.md).

## Current release

| Version | Outcome |
| --- | --- |
| 1.0.0 | Stable single-operator release with clear setup, verified integrations, recovery guidance, and documented compatibility boundaries |

No later product version is committed yet. PostgreSQL remains the default path. ClickHouse and Kafka are optional measured scale choices; neither is mandatory for a production installation.

## Recently completed

### v1.0.0 — Stable single-operator release

- Added an explicit compatibility matrix for runtimes, packages, integrations, deployment profiles, and upgrade boundaries.
- Added automated release verification, a bounded ingestion rehearsal, backup-restore and enabled-profile recovery drills, and a final release decision checklist.
- Added real Kafka and ClickHouse integration coverage and production dependency auditing to CI.
- Verified a 1,000-event standard-profile ingestion rehearsal and documented how operators establish their own capacity baseline without treating it as a universal claim.
- Removed root runtime privileges from the API image and aligned product components at version 1.0.0.

### v0.9.1 — Kafka streaming ingestion

- Kept the authenticated API as the producer-facing boundary so integrations and SDKs need no Kafka credentials or code changes.
- Added an optional tenant-keyed Kafka buffer, an at-least-once consumer, per-event heartbeats, and PostgreSQL event-ID deduplication for safe redelivery.
- Persisted consumed events through the existing transaction, automatic incident detection, and optional ClickHouse outbox flow.
- Added consumer-side tenant-key validation and repeat redaction, a separate dead-letter topic, Kafka-aware readiness, actionable failure logs, and dashboard ingestion-path status.
- Added local Docker and real-broker verification plus TLS, SASL, topic ACL, retention, failure-recovery, and Kafka-platform monitoring guidance.

### v0.9.0 — ClickHouse hot/cold tiering

- Kept PostgreSQL as the transactional operational store and default deployment.
- Added an optional ClickHouse archive for redacted source events and current incident snapshots.
- Delivered archive work through a durable PostgreSQL outbox so ClickHouse downtime does not reject ingestion or lose accepted evidence.
- Added positive archive confirmation before deletion, configurable automatic PostgreSQL hot retention, and archive/tiering state in the dashboard.
- Added a tenant-scoped, read-only dashboard for filtering and inspecting archived ClickHouse incident snapshots without mixing them into active PostgreSQL results.
- Added explicit backfill, queue-status, local testing, retention-boundary, and production configuration guidance.

## Future extensibility

These are possible expansion areas rather than commitments to the v1 single-operator product:

- multi-user authentication, organizations, roles, and audit history;
- incident acknowledgement, assignment, resolution, and time-bounded suppression;
- notifications and workflow integrations such as Slack, PagerDuty, and Jira;
- managed collector configuration and organization-wide policies;
- cluster-wide and multi-cluster Kubernetes collection;
- a managed IncidentIQ offering alongside self-hosted deployment.

## Product principles

- Preserve raw source evidence and make every conclusion traceable.
- Keep deterministic behavior available even when AI explanations are added.
- Require explicit infrastructure choices only when user scale justifies them.
- Keep integrations fail-open so observability failures do not break production workloads or deployments.
- Treat rankings and AI output as investigation guidance, not proof of root cause.
