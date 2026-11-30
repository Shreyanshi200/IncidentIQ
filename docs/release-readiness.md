# v1.0 release readiness and recovery drills

Use this checklist before tagging a production release or upgrading a real installation. It separates automated repository checks from infrastructure-specific drills that CI cannot prove.

## 1. Automated release checks

Use Node.js 24 and start from a clean checkout with PostgreSQL running:

```sh
pnpm install --frozen-lockfile
```

```sh
docker compose up -d postgres
```

```sh
pnpm incidentiq:dev init
```

```sh
pnpm verify:release
```

This builds every workspace, runs the complete PostgreSQL-backed test suite, verifies installation from the packed public npm artifacts, and checks production dependencies for known advisories.

Exercise the optional infrastructure profiles separately:

```sh
docker compose --profile streaming --profile scale up -d kafka clickhouse
```

```sh
pnpm test:kafka
```

```sh
pnpm test:clickhouse
```

CI runs the same real-service tests on every pull request and `main` push.

## 2. Standard-profile acceptance

- [ ] `/v1/health/live` and `/v1/health/ready` return 200.
- [ ] An ingestion key accepts a valid event, rejects another tenant, and treats a repeated event ID as a duplicate.
- [ ] A read key opens the dashboard, survives refresh, and becomes invalid after revocation.
- [ ] The production-like fixture creates an investigation with ordered evidence and a downloadable PDF.
- [ ] GitHub Actions, the Node SDK, the Kubernetes collector, and Alertmanager each have a verified setup path or an explicitly recorded reason they are not enabled.
- [ ] Logs contain request IDs and status metadata but no authorization header, raw key, or request body.
- [ ] The API container runs as the unprivileged `node` user.

## 3. Bounded ingestion rehearsal

Create a disposable tenant and ingestion key; do not reuse a production tenant because this rehearsal intentionally stores evidence:

```sh
pnpm incidentiq keys create --scope ingest --tenant release-load --label release-rehearsal
```

Keep the printed key ID for revocation after the rehearsal. The raw key is shown only once.

Export the printed key without writing it into shell history:

```sh
read -rs INCIDENTIQ_LOAD_API_KEY
```

```sh
export INCIDENTIQ_LOAD_API_KEY
```

```sh
printf '\n'
```

```sh
export INCIDENTIQ_LOAD_API_URL=http://localhost:3000
```

```sh
export INCIDENTIQ_LOAD_TENANT=release-load
```

The default rehearsal sends 1,000 informational events in batches of 50 with concurrency 10. Informational probes do not open incidents.

```sh
pnpm rehearse:ingestion
```

For a larger bounded run, change the settings deliberately:

```sh
INCIDENTIQ_LOAD_EVENTS=10000 INCIDENTIQ_LOAD_CONCURRENCY=20 pnpm rehearse:ingestion
```

Record the JSON result, host size, PostgreSQL size, enabled profile, API CPU/memory, database connections, and—when enabled—Kafka lag and ClickHouse outbox depth. The result is an environment baseline, not a universal IncidentIQ capacity claim. A release fails this rehearsal if requests fail, acknowledged counts do not match, memory grows without stabilizing, or the downstream queues do not drain.

After verifying the result, delete only the disposable tenant:

```sh
pnpm incidentiq data clear --tenant release-load --confirm
```

List the disposable tenant's key metadata, then revoke the rehearsal key by its printed ID:

```sh
pnpm incidentiq keys list --tenant release-load
```

```sh
pnpm incidentiq keys revoke <release-rehearsal-key-id> --tenant release-load --confirm
```

## 4. PostgreSQL backup and restore drill

The following local drill restores into a separate database and never overwrites the active `incidentiq` database:

```sh
IIQ_BACKUP_FILE="$(mktemp /tmp/incidentiq-backup.XXXXXX.dump)"
```

```sh
docker compose exec -T postgres pg_dump --username incidentiq --dbname incidentiq --format custom > "$IIQ_BACKUP_FILE"
```

```sh
docker compose exec -T postgres dropdb --username incidentiq --if-exists incidentiq_restore_test
```

```sh
docker compose exec -T postgres createdb --username incidentiq incidentiq_restore_test
```

```sh
docker compose exec -T postgres pg_restore --username incidentiq --dbname incidentiq_restore_test --no-owner --no-privileges < "$IIQ_BACKUP_FILE"
```

Verify migrations and representative counts:

```sh
docker compose exec -T postgres psql --username incidentiq --dbname incidentiq_restore_test --command "select count(*) as migrations from schema_migrations; select count(*) as events from source_events; select count(*) as incidents from incidents;"
```

Remove only the restore-test database after recording the outcome:

```sh
docker compose exec -T postgres dropdb --username incidentiq incidentiq_restore_test
```

Remove the temporary backup after confirming a protected copy exists where required by the real backup policy:

```sh
rm "$IIQ_BACKUP_FILE"
```

For production, perform the equivalent drill in an isolated restore environment. Record restore duration and the newest recovered event to establish the actual RTO and RPO.

## 5. Kafka recovery drill

Run this only when the streaming profile is enabled.

1. Confirm readiness and record the consumer group's current lag.
2. Stop the IncidentIQ consumer/API, continue publishing a bounded test batch through an approved producer path, and confirm Kafka retains it.
3. Restart the API, wait for readiness, and verify lag returns to zero and every event appears once in PostgreSQL.
4. Interrupt the consumer after PostgreSQL persistence but before or near offset commit; verify redelivery does not duplicate stored event IDs.
5. Publish one deliberately invalid envelope from an authorized test principal; verify it reaches the dead-letter topic without blocking valid records behind it.

Use the platform's consumer-group command or managed-service dashboard to record `CURRENT-OFFSET`, `LOG-END-OFFSET`, and `LAG` for the configured group. IncidentIQ does not treat API readiness as a replacement for broker replication, disk, lag, or dead-letter monitoring.

## 6. ClickHouse recovery drill

Run this only when archival is enabled.

1. Confirm `pnpm incidentiq archive status` reports no unexpected backlog.
2. Stop ClickHouse and ingest a bounded fixture. PostgreSQL ingestion must continue and the outbox must grow.
3. Restart ClickHouse. Confirm the outbox drains, retry counts stop increasing, and representative events and incident snapshots are queryable in ClickHouse.
4. Verify PostgreSQL hot-window deletion never removes rows whose archive confirmation is absent.
5. Restore a ClickHouse backup into an isolated environment and query a representative archived investigation.

ClickHouse failure must never reject normal ingestion. A growing outbox is an operational alert, not permission to discard queued records.

## 7. Upgrade and rollback drill

- [ ] Back up and restore-test PostgreSQL before migration.
- [ ] Deploy an immutable `sha-<commit>` image, never `latest`.
- [ ] Run migrations once and record which migrations were applied.
- [ ] Deploy dashboard assets from the same release.
- [ ] Repeat health, ingestion, dashboard, PDF, and enabled-profile checks.
- [ ] Verify the previous image can be restored when no incompatible migration ran.
- [ ] Verify the documented database-restore path when rollback requires old data shape.

## 8. Release decision

Tag the release only when automated checks pass, enabled-profile queues drain, backup restoration succeeds, no unresolved critical/high security advisory remains, documentation matches the shipped configuration, and known limitations are written in the compatibility guide. Store the completed checklist with the release evidence; do not infer production capacity from CI alone.
