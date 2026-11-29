import { Injectable, OnApplicationBootstrap, OnModuleDestroy, ServiceUnavailableException } from "@nestjs/common";
import { type NormalizedEvent, validateEvent } from "@incidentiqhq/event-schema";
import { Kafka, logLevel, type EachMessagePayload, type KafkaConfig as KafkaJsConfig, type SASLOptions } from "kafkajs";
import { MAX_EVENTS_PER_BATCH, redactAttributes } from "./event-ingestion-policy.js";
import { EventPersistenceService, type IngestionResult } from "./event-persistence.service.js";

const TOPIC_NAME = /^[A-Za-z0-9._-]{1,249}$/;
const CLIENT_ID = /^[A-Za-z0-9._-]{1,128}$/;
const BROKER = /^[A-Za-z0-9.-]+:[0-9]{1,5}$/;

export interface KafkaIngestionConfig {
  brokers: string[];
  clientId: string;
  topic: string;
  deadLetterTopic: string;
  consumerGroup: string;
  ssl: boolean;
  sasl?: SASLOptions;
}

interface KafkaEnvelope {
  version: 1;
  events: NormalizedEvent[];
}

function requiredIdentifier(value: string | undefined, fallback: string, name: string, expression = TOPIC_NAME): string {
  const result = value?.trim() || fallback;
  if (!expression.test(result)) throw new Error(`${name} contains unsupported characters`);
  return result;
}

function booleanSetting(value: string | undefined, fallback: boolean, name: string): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} must be true or false`);
}

function brokers(value: string): string[] {
  const configured = value.split(",").map((broker) => broker.trim()).filter(Boolean);
  if (configured.length === 0 || configured.length > 20 || configured.some((broker) => !BROKER.test(broker) || Number(broker.slice(broker.lastIndexOf(":") + 1)) > 65_535)) {
    throw new Error("KAFKA_BROKERS must be a comma-separated list of host:port addresses");
  }
  return configured;
}

export function kafkaIngestionConfig(environment: NodeJS.ProcessEnv = process.env): KafkaIngestionConfig | undefined {
  if (environment.INCIDENTIQ_TEST_DISABLE_EXTERNAL_SERVICES === "true") return undefined;
  const configuredBrokers = environment.KAFKA_BROKERS?.trim();
  if (!configuredBrokers) return undefined;
  const topic = requiredIdentifier(environment.INCIDENTIQ_KAFKA_TOPIC, "incidentiq.events.v1", "INCIDENTIQ_KAFKA_TOPIC");
  const deadLetterTopic = requiredIdentifier(environment.INCIDENTIQ_KAFKA_DEAD_LETTER_TOPIC, `${topic}.dlq`, "INCIDENTIQ_KAFKA_DEAD_LETTER_TOPIC");
  if (topic === deadLetterTopic) throw new Error("INCIDENTIQ_KAFKA_DEAD_LETTER_TOPIC must differ from INCIDENTIQ_KAFKA_TOPIC");
  const username = environment.INCIDENTIQ_KAFKA_SASL_USERNAME?.trim();
  const password = environment.INCIDENTIQ_KAFKA_SASL_PASSWORD;
  const mechanism = environment.INCIDENTIQ_KAFKA_SASL_MECHANISM?.trim();
  if ((username || password || mechanism) && (!username || !password || !mechanism)) {
    throw new Error("Kafka SASL requires INCIDENTIQ_KAFKA_SASL_MECHANISM, INCIDENTIQ_KAFKA_SASL_USERNAME, and INCIDENTIQ_KAFKA_SASL_PASSWORD");
  }
  if (mechanism && mechanism !== "plain" && mechanism !== "scram-sha-256" && mechanism !== "scram-sha-512") {
    throw new Error("INCIDENTIQ_KAFKA_SASL_MECHANISM must be plain, scram-sha-256, or scram-sha-512");
  }
  return {
    brokers: brokers(configuredBrokers),
    clientId: requiredIdentifier(environment.INCIDENTIQ_KAFKA_CLIENT_ID, "incidentiq-api", "INCIDENTIQ_KAFKA_CLIENT_ID", CLIENT_ID),
    topic,
    deadLetterTopic,
    consumerGroup: requiredIdentifier(environment.INCIDENTIQ_KAFKA_CONSUMER_GROUP, "incidentiq-persistor-v1", "INCIDENTIQ_KAFKA_CONSUMER_GROUP", CLIENT_ID),
    ssl: booleanSetting(environment.INCIDENTIQ_KAFKA_SSL, false, "INCIDENTIQ_KAFKA_SSL"),
    ...(mechanism ? { sasl: { mechanism, username: username!, password: password! } as SASLOptions } : {})
  };
}

export function parseKafkaEnvelope(value: string, partitionKey: string | undefined): KafkaEnvelope | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || (parsed as { version?: unknown }).version !== 1 || !Array.isArray((parsed as { events?: unknown }).events)) return undefined;
    const events = (parsed as { events: unknown[] }).events;
    if (events.length === 0 || events.length > MAX_EVENTS_PER_BATCH || events.some((event) => !validateEvent(event).valid)) return undefined;
    const tenantId = (events[0] as NormalizedEvent).tenant_id;
    if (!partitionKey || partitionKey !== tenantId || events.some((event) => (event as NormalizedEvent).tenant_id !== tenantId)) return undefined;
    return { version: 1, events: events.map((event) => ({ ...(event as NormalizedEvent), attributes: redactAttributes((event as NormalizedEvent).attributes) })) };
  } catch {
    return undefined;
  }
}

@Injectable()
export class KafkaIngestionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly config = kafkaIngestionConfig();
  private readonly kafka = this.config ? new Kafka(this.kafkaOptions(this.config)) : undefined;
  private readonly producer = this.kafka?.producer({ allowAutoTopicCreation: false });
  private readonly consumer = this.kafka?.consumer({ groupId: this.config?.consumerGroup ?? "incidentiq-disabled", allowAutoTopicCreation: false });
  private assigned = false;
  private started = false;

  constructor(private readonly persistence: EventPersistenceService) {}

  get enabled(): boolean {
    return Boolean(this.config);
  }

  get ready(): boolean {
    return !this.config || this.started;
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.config || !this.producer || !this.consumer) return;
    this.consumer.on(this.consumer.events.GROUP_JOIN, ({ payload }) => {
      this.assigned = (payload.memberAssignment[this.config!.topic]?.length ?? 0) > 0;
      this.started = false;
    });
    this.consumer.on(this.consumer.events.FETCH, () => { this.started = this.assigned; });
    this.consumer.on(this.consumer.events.CRASH, ({ payload }) => {
      this.assigned = false;
      this.started = false;
      console.error(JSON.stringify({ level: "error", message: "kafka_consumer_crash", group_id: this.config!.consumerGroup, error: payload.error.message, restart: payload.restart }));
    });
    this.consumer.on(this.consumer.events.DISCONNECT, () => { this.assigned = false; this.started = false; });
    try {
      await this.producer.connect();
      await this.consumer.connect();
      await this.consumer.subscribe({ topic: this.config.topic, fromBeginning: false });
      await this.consumer.run({ autoCommit: false, eachMessage: (payload) => this.handleMessage(payload) });
    } catch (error) {
      console.error(JSON.stringify({ level: "error", message: "kafka_startup_failed", group_id: this.config.consumerGroup, error: error instanceof Error ? error.message : "unknown Kafka startup failure" }));
      throw error;
    }
  }

  async enqueue(events: NormalizedEvent[]): Promise<IngestionResult> {
    if (!this.config || !this.producer || !this.started) throw new ServiceUnavailableException("Kafka streaming ingestion is not ready");
    try {
      await this.producer.send({
        topic: this.config.topic,
        acks: -1,
        messages: [{ key: events[0]!.tenant_id, value: JSON.stringify({ version: 1, events } satisfies KafkaEnvelope) }]
      });
    } catch {
      throw new ServiceUnavailableException("Kafka streaming ingestion is unavailable");
    }
    // Kafka acknowledgement is the acceptance boundary in streaming mode; PostgreSQL deduplicates during consumption.
    return { accepted: events.length, duplicates: 0 };
  }

  async onModuleDestroy(): Promise<void> {
    this.assigned = false;
    this.started = false;
    await this.consumer?.disconnect();
    await this.producer?.disconnect();
  }

  private kafkaOptions(config: KafkaIngestionConfig): KafkaJsConfig {
    return {
      clientId: config.clientId,
      brokers: config.brokers,
      ssl: config.ssl,
      ...(config.sasl ? { sasl: config.sasl } : {}),
      logLevel: logLevel.NOTHING,
      retry: { retries: 8, initialRetryTime: 300, maxRetryTime: 10_000 }
    };
  }

  private async deadLetter(key: string | null, value: string, reason: string): Promise<void> {
    if (!this.producer || !this.config) throw new Error(reason);
    await this.producer.send({ topic: this.config.deadLetterTopic, acks: -1, messages: [{ key, value, headers: { "incidentiq-dead-letter-reason": reason } }] });
  }

  private async handleMessage({ topic, partition, message, heartbeat }: EachMessagePayload): Promise<void> {
    const body = message.value?.toString();
    const partitionKey = message.key?.toString();
    const envelope = body ? parseKafkaEnvelope(body, partitionKey) : undefined;
    if (!envelope) await this.deadLetter(message.key?.toString() ?? null, body ?? "", "invalid IncidentIQ Kafka envelope");
    else await this.persistence.persist(envelope.events, heartbeat);
    await this.consumer!.commitOffsets([{ topic, partition, offset: (BigInt(message.offset) + 1n).toString() }]);
    await heartbeat();
  }
}
