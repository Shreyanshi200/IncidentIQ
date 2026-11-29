import test from "node:test";
import assert from "node:assert/strict";
import type { NormalizedEvent } from "@incidentiqhq/event-schema";
import { KafkaIngestionService, kafkaIngestionConfig, parseKafkaEnvelope, type KafkaIngestionConfig } from "../src/kafka-ingestion.service.js";

const event = {
  event_id: "kafka-config-event",
  occurred_at: "2026-11-29T00:00:00.000Z",
  received_at: "2026-11-29T00:00:01.000Z",
  tenant_id: "tenant-a",
  environment: "production",
  service: "orders",
  source: "node_sdk",
  event_type: "database_timeout",
  severity: "error",
  attributes: { message: "database pool exhausted" }
} satisfies NormalizedEvent;

test("Kafka remains disabled until brokers are configured", () => {
  assert.equal(kafkaIngestionConfig({}), undefined);
  assert.throws(() => kafkaIngestionConfig({ KAFKA_BROKERS: "kafka" }), /host:port/);
  assert.throws(() => kafkaIngestionConfig({ KAFKA_BROKERS: "kafka:9092", INCIDENTIQ_KAFKA_SASL_USERNAME: "operator" }), /Kafka SASL requires/);
});

test("Kafka configuration validates broker, topic, and SASL settings", () => {
  const config = kafkaIngestionConfig({
    KAFKA_BROKERS: "broker-a:9092, broker-b:9093",
    INCIDENTIQ_KAFKA_TOPIC: "incidentiq.events.production",
    INCIDENTIQ_KAFKA_SSL: "true",
    INCIDENTIQ_KAFKA_SASL_MECHANISM: "plain",
    INCIDENTIQ_KAFKA_SASL_USERNAME: "operator",
    INCIDENTIQ_KAFKA_SASL_PASSWORD: "secret"
  });
  assert.deepEqual(config?.brokers, ["broker-a:9092", "broker-b:9093"]);
  assert.equal(config?.topic, "incidentiq.events.production");
  assert.equal(config?.deadLetterTopic, "incidentiq.events.production.dlq");
  assert.equal(config?.ssl, true);
  assert.equal(config?.sasl?.mechanism, "plain");
  assert.throws(() => kafkaIngestionConfig({ KAFKA_BROKERS: "broker:9092", INCIDENTIQ_KAFKA_TOPIC: "bad topic" }), /unsupported characters/);
});

test("Kafka envelopes require valid same-tenant normalized events", () => {
  assert.deepEqual(parseKafkaEnvelope(JSON.stringify({ version: 1, events: [event] }), "tenant-a"), { version: 1, events: [event] });
  assert.equal(parseKafkaEnvelope(JSON.stringify({ version: 1, events: [event] }), undefined), undefined);
  assert.equal(parseKafkaEnvelope(JSON.stringify({ version: 1, events: [event] }), "tenant-b"), undefined);
  assert.equal(parseKafkaEnvelope(JSON.stringify({ version: 1, events: [{ ...event, event_id: "other", tenant_id: "tenant-b" }, event] }), "tenant-a"), undefined);
  assert.equal(parseKafkaEnvelope(JSON.stringify({ version: 1, events: Array.from({ length: 101 }, (_, index) => ({ ...event, event_id: `event-${index}` })) }), "tenant-a"), undefined);
  assert.equal(parseKafkaEnvelope(JSON.stringify({ version: 1, events: [{}] }), "tenant-a"), undefined);
  assert.equal(parseKafkaEnvelope("not-json", "tenant-a"), undefined);
  const redacted = parseKafkaEnvelope(JSON.stringify({ version: 1, events: [{ ...event, attributes: { token: "secret", nested: { password: "hidden" } } }] }), "tenant-a");
  assert.deepEqual(redacted?.events[0]?.attributes, { token: "[REDACTED]", nested: { password: "[REDACTED]" } });
});

test("Kafka keys batches by tenant and commits only after persistence", async () => {
  const persisted: unknown[] = [];
  const sent: unknown[] = [];
  const committed: unknown[] = [];
  const heartbeats: string[] = [];
  const service = new KafkaIngestionService({ persist: async (events: unknown[], afterEach?: () => Promise<void>) => {
    persisted.push(events);
    for (const _event of events) await afterEach?.();
    return { accepted: events.length, duplicates: 0 };
  } } as never);
  const internal = service as unknown as {
    config: KafkaIngestionConfig;
    producer: { send(value: unknown): Promise<void> };
    consumer: { commitOffsets(value: unknown): Promise<void> };
    started: boolean;
    handleMessage(payload: unknown): Promise<void>;
  };
  internal.config = kafkaIngestionConfig({ KAFKA_BROKERS: "kafka:9092" })!;
  internal.producer = { send: async (value) => { sent.push(value); } };
  internal.consumer = { commitOffsets: async (value) => { committed.push(value); } };
  internal.started = true;

  assert.deepEqual(await service.enqueue([event]), { accepted: 1, duplicates: 0 });
  assert.deepEqual(sent, [{ topic: "incidentiq.events.v1", acks: -1, messages: [{ key: "tenant-a", value: JSON.stringify({ version: 1, events: [event] }) }] }]);

  const secondEvent = { ...event, event_id: "kafka-config-event-2" };
  await internal.handleMessage({
    topic: "incidentiq.events.v1",
    partition: 2,
    message: { key: Buffer.from("tenant-a"), value: Buffer.from(JSON.stringify({ version: 1, events: [event, secondEvent] })), offset: "41" },
    heartbeat: async () => { heartbeats.push("heartbeat"); }
  });
  assert.deepEqual(persisted, [[event, secondEvent]]);
  assert.deepEqual(committed, [[{ topic: "incidentiq.events.v1", partition: 2, offset: "42" }]]);
  assert.equal(heartbeats.length, 3);

  await internal.handleMessage({
    topic: "incidentiq.events.v1",
    partition: 2,
    message: { key: Buffer.from("tenant-a"), value: Buffer.from("invalid"), offset: "42" },
    heartbeat: async () => undefined
  });
  assert.deepEqual(sent[1], { topic: "incidentiq.events.v1.dlq", acks: -1, messages: [{ key: "tenant-a", value: "invalid", headers: { "incidentiq-dead-letter-reason": "invalid IncidentIQ Kafka envelope" } }] });
  assert.deepEqual(committed[1], [{ topic: "incidentiq.events.v1", partition: 2, offset: "43" }]);
});

test("Kafka leaves offsets uncommitted when PostgreSQL persistence fails", async () => {
  const committed: unknown[] = [];
  const service = new KafkaIngestionService({ persist: async () => { throw new Error("PostgreSQL unavailable"); } } as never);
  const internal = service as unknown as {
    config: KafkaIngestionConfig;
    consumer: { commitOffsets(value: unknown): Promise<void> };
    handleMessage(payload: unknown): Promise<void>;
  };
  internal.config = kafkaIngestionConfig({ KAFKA_BROKERS: "kafka:9092" })!;
  internal.consumer = { commitOffsets: async (value) => { committed.push(value); } };

  await assert.rejects(internal.handleMessage({
    topic: "incidentiq.events.v1",
    partition: 0,
    message: { key: Buffer.from("tenant-a"), value: Buffer.from(JSON.stringify({ version: 1, events: [event] })), offset: "7" },
    heartbeat: async () => undefined
  }), /PostgreSQL unavailable/);
  assert.deepEqual(committed, []);
});

test("Kafka reports broker publishing failures as a retryable API outage", async () => {
  const service = new KafkaIngestionService({} as never);
  const internal = service as unknown as {
    config: KafkaIngestionConfig;
    producer: { send(value: unknown): Promise<void> };
    started: boolean;
  };
  internal.config = kafkaIngestionConfig({ KAFKA_BROKERS: "kafka:9092" })!;
  internal.producer = { send: async () => { throw new Error("broker disconnected"); } };
  internal.started = true;
  await assert.rejects(service.enqueue([event]), /Kafka streaming ingestion is unavailable/);
});
