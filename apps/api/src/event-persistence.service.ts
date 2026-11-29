import { Injectable } from "@nestjs/common";
import type { NormalizedEvent } from "@incidentiqhq/event-schema";
import { ClickHouseArchiveService } from "./clickhouse-archive.service.js";
import { DatabaseService } from "./database.js";
import { IncidentDetectionService } from "./incident-detection.service.js";

export interface IngestionResult {
  accepted: number;
  duplicates: number;
}

@Injectable()
export class EventPersistenceService {
  constructor(
    private readonly database: DatabaseService,
    private readonly incidents: IncidentDetectionService,
    private readonly archive: ClickHouseArchiveService
  ) {}

  async persist(events: NormalizedEvent[], afterEach?: () => Promise<void>): Promise<IngestionResult> {
    let accepted = 0;
    for (const event of events) {
      const inserted = await this.database.db.transaction().execute(async (transaction) => {
        const saved = await transaction
          .insertInto("source_events")
          .values({ ...event, version: event.version ?? null, trace_id: event.trace_id ?? null, resource: event.resource ?? null })
          .onConflict((conflict) => conflict.column("event_id").doNothing())
          .returning("event_id")
          .executeTakeFirst();
        if (saved) {
          const incidentId = await this.incidents.detect(event, transaction);
          await this.archive.enqueue(transaction, event.event_id, event.tenant_id, incidentId);
        }
        return Boolean(saved);
      });
      if (inserted) accepted += 1;
      await afterEach?.();
    }
    if (accepted > 0) this.archive.wake();
    return { accepted, duplicates: events.length - accepted };
  }
}
