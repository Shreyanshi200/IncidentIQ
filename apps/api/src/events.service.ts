import { BadRequestException, Injectable, UnauthorizedException } from "@nestjs/common";
import { type NormalizedEvent, validateEvent } from "@incidentiqhq/event-schema";
import { type ApiKeyRecord, ApiKeysService } from "./api-keys.service.js";
import { MAX_EVENTS_PER_BATCH, redactAttributes } from "./event-ingestion-policy.js";
import { EventPersistenceService, type IngestionResult } from "./event-persistence.service.js";
import { KafkaIngestionService } from "./kafka-ingestion.service.js";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

@Injectable()
export class EventsService {
  constructor(
    private readonly apiKeys: ApiKeysService,
    private readonly persistence: EventPersistenceService,
    private readonly kafka: KafkaIngestionService
  ) {}

  async authenticate(authorization: string | undefined): Promise<ApiKeyRecord> {
    const key = authorization?.replace(/^Bearer\s+/i, "");
    const apiKey = key ? await this.apiKeys.findActive(key) : undefined;
    if (!apiKey || apiKey.scope !== "ingest") throw new UnauthorizedException("A valid ingestion API key is required");
    return apiKey;
  }

  async ingest(authorization: string | undefined, payload: unknown): Promise<IngestionResult> {
    return this.ingestForApiKey(await this.authenticate(authorization), payload);
  }

  async ingestForApiKey(apiKey: ApiKeyRecord, payload: unknown): Promise<IngestionResult> {
    if (!isObject(payload) || !Array.isArray(payload.events) || payload.events.length === 0 || payload.events.length > MAX_EVENTS_PER_BATCH) {
      throw new BadRequestException(`events must contain between 1 and ${MAX_EVENTS_PER_BATCH} records`);
    }

    const receivedAt = new Date().toISOString();
    const events: NormalizedEvent[] = [];
    const errors: string[] = [];
    payload.events.forEach((input, index) => {
      const event = isObject(input) ? { ...input, received_at: receivedAt } : input;
      const result = validateEvent(event);
      if (!result.valid) errors.push(...result.errors.map((error) => `events[${index}]: ${error}`));
      else if ((event as NormalizedEvent).tenant_id !== apiKey.tenant_id) errors.push(`events[${index}]: tenant_id does not match API key`);
      else events.push({ ...(event as NormalizedEvent), attributes: redactAttributes((event as NormalizedEvent).attributes) });
    });
    if (errors.length > 0) throw new BadRequestException({ message: "Invalid event batch", errors });

    return this.kafka.enabled ? this.kafka.enqueue(events) : this.persistence.persist(events);
  }
}
