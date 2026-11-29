import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import type { NormalizedEvent } from "@incidentiqhq/event-schema";
import { Kafka, logLevel } from "kafkajs";
import { KafkaIngestionService } from "../src/kafka-ingestion.service.js";

async function eventually(check: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await setTimeout(50);
  }
}

test("Kafka publishes and consumes a tenant-keyed event through a real broker", { skip: process.env.INCIDENTIQ_KAFKA_INTEGRATION !== "true", timeout: 45_000 }, async () => {
  const suffix = randomUUID();
  const topic = `incidentiq.integration.${suffix}`;
  const deadLetterTopic = `${topic}.dlq`;
  const consumerGroup = `incidentiq-integration-${suffix}`;
  const brokers = (process.env.KAFKA_BROKERS ?? "localhost:9092").split(",");
  const admin = new Kafka({ clientId: `incidentiq-test-admin-${suffix}`, brokers, logLevel: logLevel.ERROR }).admin();
  await admin.connect();
  await admin.createTopics({ topics: [{ topic, numPartitions: 1, replicationFactor: 1 }, { topic: deadLetterTopic, numPartitions: 1, replicationFactor: 1 }] });

  const settings = ["INCIDENTIQ_KAFKA_TOPIC", "INCIDENTIQ_KAFKA_DEAD_LETTER_TOPIC", "INCIDENTIQ_KAFKA_CONSUMER_GROUP", "INCIDENTIQ_KAFKA_CLIENT_ID", "INCIDENTIQ_KAFKA_SSL"] as const;
  const previous = new Map(settings.map((name) => [name, process.env[name]]));
  process.env.INCIDENTIQ_KAFKA_TOPIC = topic;
  process.env.INCIDENTIQ_KAFKA_DEAD_LETTER_TOPIC = deadLetterTopic;
  process.env.INCIDENTIQ_KAFKA_CONSUMER_GROUP = consumerGroup;
  process.env.INCIDENTIQ_KAFKA_CLIENT_ID = `incidentiq-integration-${suffix}`;
  process.env.INCIDENTIQ_KAFKA_SSL = "false";

  const persisted: NormalizedEvent[] = [];
  const service = new KafkaIngestionService({ persist: async (events: NormalizedEvent[], afterEach?: () => Promise<void>) => {
    for (const event of events) {
      persisted.push(event);
      await afterEach?.();
    }
    return { accepted: events.length, duplicates: 0 };
  } } as never);
  const event = {
    event_id: `kafka-integration-${suffix}`,
    occurred_at: new Date().toISOString(),
    received_at: new Date().toISOString(),
    tenant_id: "kafka-integration-tenant",
    environment: "test",
    service: "checkout-api",
    source: "node_sdk",
    event_type: "database_timeout",
    severity: "error",
    attributes: { message: "real broker integration test", token: "must-not-persist" }
  } satisfies NormalizedEvent;

  try {
    await service.onApplicationBootstrap();
    await eventually(() => service.ready, "Kafka consumer did not join its group");
    assert.deepEqual(await service.enqueue([event]), { accepted: 1, duplicates: 0 });
    try {
      await eventually(() => persisted.length === 1, "Kafka consumer did not receive the event");
    } catch (error) {
      console.error(JSON.stringify({ topic_offsets: await admin.fetchTopicOffsets(topic), dead_letter_offsets: await admin.fetchTopicOffsets(deadLetterTopic), group_offsets: await admin.fetchOffsets({ groupId: consumerGroup, topics: [topic] }) }));
      throw error;
    }
    assert.deepEqual(persisted[0]?.attributes, { message: "real broker integration test", token: "[REDACTED]" });
  } finally {
    await service.onModuleDestroy();
    await admin.deleteTopics({ topics: [topic, deadLetterTopic] });
    await admin.disconnect();
    for (const name of settings) {
      const value = previous.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
