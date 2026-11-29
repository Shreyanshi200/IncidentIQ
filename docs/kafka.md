# Optional Kafka streaming ingestion

Kafka is an optional streaming buffer for sustained ingestion volume. It is not required for local development, the Node.js SDK, GitHub Actions, Kubernetes collection, Alertmanager, automatic incidents, the dashboard, or ClickHouse archival.

Without Kafka, the API validates, redacts, persists, detects incidents, and optionally queues ClickHouse archival in the request path. With Kafka configured, the API still authenticates, validates, checks the tenant, redacts attributes, and waits for Kafka's durable acknowledgement. A consumer in the API process then persists the normalized batch to PostgreSQL using the same transaction, incident detection, and ClickHouse outbox path.

```text
producer -> authenticated API -> Kafka topic -> IncidentIQ consumer -> PostgreSQL -> optional ClickHouse outbox
```

This changes the acceptance boundary: a streaming response with `{"accepted": 10, "duplicates": 0}` means Kafka accepted ten events. PostgreSQL duplicate counts and incident creation happen asynchronously in the consumer. Event IDs remain mandatory because PostgreSQL still makes retries idempotent.

## When to use it

Use Kafka only when measured producer volume, short traffic bursts, or database-maintenance isolation justify operating a broker. It adds topic retention, partitions, consumer-group monitoring, credentials, TLS, backups, and capacity responsibility. PostgreSQL-only remains the default and simpler installation.

## Local verification

Start PostgreSQL and the opt-in Kafka profile:

```sh
docker compose --profile streaming up -d
```

Create the main event topic and the dead-letter topic. Three partitions preserve ordering per tenant while allowing different tenants to be consumed in parallel.

```sh
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh \
  --bootstrap-server localhost:9092 \
  --create --if-not-exists \
  --topic incidentiq.events.v1 \
  --partitions 3 \
  --replication-factor 1
```

```sh
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh \
  --bootstrap-server localhost:9092 \
  --create --if-not-exists \
  --topic incidentiq.events.v1.dlq \
  --partitions 1 \
  --replication-factor 1
```

Add these values to `.env` before starting the API. ClickHouse is not needed for this first test, but an already configured ClickHouse archive may remain enabled.

```dotenv
KAFKA_BROKERS=localhost:9092
INCIDENTIQ_KAFKA_TOPIC=incidentiq.events.v1
INCIDENTIQ_KAFKA_DEAD_LETTER_TOPIC=incidentiq.events.v1.dlq
INCIDENTIQ_KAFKA_CONSUMER_GROUP=incidentiq-persistor-v1
INCIDENTIQ_KAFKA_CLIENT_ID=incidentiq-api
INCIDENTIQ_KAFKA_SSL=false
```

Apply migrations and start the API:

```sh
pnpm incidentiq init
```

```sh
pnpm api
```

In another terminal, confirm readiness before sending evidence. A new consumer group may take a few seconds to join, receive its partition assignment, and complete its first fetch.

```sh
curl --fail --silent http://localhost:3000/v1/health/ready
```

Create a fresh tenant's ingestion and read keys in another terminal:

```sh
export KAFKA_TEST_TENANT="kafka-test-$(date +%s)"
```

```sh
pnpm incidentiq keys create --scope ingest --tenant "$KAFKA_TEST_TENANT" --label kafka-test
```

Copy the displayed `iiq_...` value into this shell variable:

```sh
read -rs KAFKA_TEST_INGEST_KEY
export KAFKA_TEST_INGEST_KEY
printf '\n'
```

Send an error event through the unchanged HTTP endpoint. The response confirms Kafka acceptance; the consumer writes it to PostgreSQL shortly afterward.

```sh
curl --fail-with-body http://localhost:3000/v1/events/batch \
  --header "Authorization: Bearer $KAFKA_TEST_INGEST_KEY" \
  --header "Content-Type: application/json" \
  --data "{\"events\":[{\"event_id\":\"kafka-test-$(date +%s)\",\"occurred_at\":\"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)\",\"tenant_id\":\"$KAFKA_TEST_TENANT\",\"environment\":\"local\",\"service\":\"kafka-test-service\",\"source\":\"node_sdk\",\"event_type\":\"database_timeout\",\"severity\":\"error\",\"attributes\":{\"message\":\"Kafka streaming verification\"}}]}"
```

Verify the consumer committed the event by listing the tenant's automatic incident. It may take a few seconds after the HTTP response.

```sh
pnpm incidentiq incidents list --tenant "$KAFKA_TEST_TENANT"
```

## Full local verification

The smoke test proves one event crosses the broker boundary. For a realistic cross-service investigation, ingest the prepared 86-event commerce cascade through the same authenticated API. The CLI uses the tenant override only to make the fixture safe to reuse; it still sends every event to the API, which publishes each batch to Kafka.

```sh
export INCIDENTIQ_API_KEY="$KAFKA_TEST_INGEST_KEY"
```

```sh
pnpm incidentiq fixture ingest \
  demo/fixtures/production-commerce-platform-cascade.json \
  --tenant "$KAFKA_TEST_TENANT"
```

Wait a few seconds, then confirm that service-local incidents were created. A successful streaming response means Kafka accepted the batches; this command proves the consumer reached PostgreSQL and incident detection.

```sh
pnpm incidentiq incidents list --tenant "$KAFKA_TEST_TENANT"
```

You can inspect the complete tenant-scoped investigation in the dashboard. Create a read key in the same terminal, copy the displayed `iiq_...` secret, then start the dashboard in a separate terminal.

```sh
pnpm incidentiq keys create --scope read --tenant "$KAFKA_TEST_TENANT" --label kafka-dashboard-test
```

```sh
pnpm dashboard
```

Open `http://localhost:5173`, enter `http://localhost:3000` as the API URL, and use the read-key secret. The **Overview** page should show **Kafka streaming enabled** and **Consumer active**. The fixture's service-local incidents should be visible in **Investigations**, with a cross-service propagation path based only on recorded traces and dependency evidence.

To verify idempotency, repeat the same fixture-ingest command. It may be accepted by Kafka again, but PostgreSQL must not create additional source events or duplicate incident timeline evidence because every event ID is unchanged.

The repository also includes an opt-in real-broker regression test. Run it while the local Kafka container is available; it creates and removes isolated temporary topics.

```sh
pnpm test:kafka
```

To inspect invalid messages that could not satisfy IncidentIQ's normalized-event contract, read the dead-letter topic. A database or ClickHouse failure is **not** dead-lettered: Kafka retries it until PostgreSQL persistence succeeds.

```sh
docker compose exec kafka /opt/kafka/bin/kafka-console-consumer.sh \
  --bootstrap-server localhost:9092 \
  --topic incidentiq.events.v1.dlq \
  --from-beginning
```

Stop the local Kafka profile when finished:

```sh
docker compose --profile streaming stop kafka
```

## Production configuration

Set `KAFKA_BROKERS` to a comma-separated list of `host:port` broker addresses. Topic creation is intentionally not performed by IncidentIQ: create and govern topics through the Kafka platform so partitions, replication, retention, ACLs, and quota policies are explicit. Use a dedicated IncidentIQ principal that can write the main topic, read it through the configured consumer group, and write the dead-letter topic; topic administration should remain a separate operator permission. Do not grant other applications write access to either topic.

| Variable | Required when Kafka is enabled | Meaning |
| --- | --- | --- |
| `KAFKA_BROKERS` | Yes | Comma-separated bootstrap broker addresses, such as `broker-1.example:9093,broker-2.example:9093` |
| `INCIDENTIQ_KAFKA_TOPIC` | No | Main event topic; defaults to `incidentiq.events.v1` |
| `INCIDENTIQ_KAFKA_DEAD_LETTER_TOPIC` | No | Invalid-envelope topic; defaults to `<topic>.dlq` |
| `INCIDENTIQ_KAFKA_CONSUMER_GROUP` | No | Consumer group; defaults to `incidentiq-persistor-v1` |
| `INCIDENTIQ_KAFKA_CLIENT_ID` | No | Broker client identifier; defaults to `incidentiq-api` |
| `INCIDENTIQ_KAFKA_SSL` | No | `true` for TLS broker connections; defaults to `false` for local development |
| `INCIDENTIQ_KAFKA_SASL_MECHANISM` | Conditional | `plain`, `scram-sha-256`, or `scram-sha-512` |
| `INCIDENTIQ_KAFKA_SASL_USERNAME` | Conditional | SASL username; required with any SASL setting |
| `INCIDENTIQ_KAFKA_SASL_PASSWORD` | Conditional | SASL password; required with any SASL setting |

For a managed Kafka provider, enable TLS and provide all three SASL values through the API's secret manager. Do not place Kafka credentials in the dashboard, SDK configuration, source code, browser environment variables, or repository files.

The supported v0.9.1 deployment uses one API process with its built-in consumer. Every record is keyed by tenant ID, so one tenant's records retain their Kafka partition order. The consumer commits its offset only after PostgreSQL commits the event, incident update, and optional ClickHouse outbox record. Delivery is therefore at-least-once, while PostgreSQL event-ID uniqueness provides effective-once stored evidence. Multiple API consumers require the future distributed session and rate-limit work described in the production guide; do not use Kafka partitions as a reason to deploy an unsupported active-active API topology.

Monitor consumer lag, under-replicated partitions, topic disk usage, dead-letter rate, and broker availability in the Kafka platform. IncidentIQ does not yet expose broker lag metrics in the dashboard. Keep the dead-letter topic protected and retained long enough for investigation. The API redacts records before publication, and the consumer verifies the Kafka key matches the event tenant and reapplies secret-field redaction before PostgreSQL persistence.

## Failure behavior

| Failure | Result |
| --- | --- |
| Kafka disabled | Current direct PostgreSQL ingestion behavior remains unchanged. |
| API cannot reach configured Kafka at startup | The API does not become available; fix broker connectivity or remove Kafka configuration to return to PostgreSQL-only mode. |
| Kafka is available but PostgreSQL is temporarily unavailable | The consumer does not commit the offset; Kafka retains and retries the record. |
| Consumer receives malformed or cross-tenant data from the topic | It copies the record to the dead-letter topic, then commits the source offset so one bad record cannot block the partition. |
| API or consumer restarts after a database commit but before Kafka offset commit | Kafka redelivers; PostgreSQL event-ID uniqueness makes the repeat a safe duplicate. |

Kafka stores redacted normalized evidence, not API keys, dashboard session secrets, or raw request headers. Configure broker retention and deletion policies according to your organisation's operational-data policy.
