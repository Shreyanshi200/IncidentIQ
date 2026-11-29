import { Body, Controller, Get, Headers, Post, ServiceUnavailableException } from "@nestjs/common";
import { sql } from "kysely";
import { AlertmanagerService } from "./alertmanager.service.js";
import { DatabaseService } from "./database.js";
import { EventsService } from "./events.service.js";
import { KafkaIngestionService } from "./kafka-ingestion.service.js";

@Controller("v1")
export class AppController {
  constructor(private readonly events: EventsService, private readonly alerts: AlertmanagerService, private readonly database: DatabaseService, private readonly kafka: KafkaIngestionService) {}

  @Post("events/batch")
  ingest(@Headers("authorization") authorization: string | undefined, @Body() body: unknown): Promise<{ accepted: number; duplicates: number }> {
    return this.events.ingest(authorization, body);
  }

  @Post("integrations/alertmanager")
  ingestAlertmanager(@Headers("authorization") authorization: string | undefined, @Body() body: unknown): Promise<{ accepted: number; duplicates: number }> {
    return this.alerts.ingest(authorization, body);
  }

  @Get("health")
  async health(): Promise<{ status: "ok" }> {
    return this.ready();
  }

  @Get("health/live")
  live(): { status: "ok" } {
    return { status: "ok" };
  }

  @Get("health/ready")
  async ready(): Promise<{ status: "ok" }> {
    await sql`select 1`.execute(this.database.db);
    if (!this.kafka.ready) throw new ServiceUnavailableException("Kafka streaming consumer is not ready");
    return { status: "ok" };
  }
}
