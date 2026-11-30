# IncidentIQ

[![CI](https://github.com/Shreyanshi200/IncidentIQ/actions/workflows/ci.yml/badge.svg)](https://github.com/Shreyanshi200/IncidentIQ/actions/workflows/ci.yml)
[![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-339933.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6.svg)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-4169E1.svg)](https://www.postgresql.org/)
[![npm node SDK](https://img.shields.io/npm/v/%40incidentiqhq%2Fnode-sdk?label=node-sdk&color=CB3837)](https://www.npmjs.com/package/@incidentiqhq/node-sdk)
[![npm event schema](https://img.shields.io/npm/v/%40incidentiqhq%2Fevent-schema?label=event-schema&color=CB3837)](https://www.npmjs.com/package/@incidentiqhq/event-schema)

<p align="center">
  <img src="assets/incidentiq-iq.png" alt="Application, deployment, and infrastructure signals flowing into an IncidentIQ evidence graph" width="960">
</p>

**IncidentIQ is an evidence-first incident intelligence platform.** It brings application failures, deployments, Kubernetes workload signals, and Prometheus alerts into one time-ordered investigation.

## Table of contents

- [The problem](#the-problem)
- [Quick start](#quick-start)
  - [Prerequisites](#prerequisites)
  - [Installation](#installation)
  - [Configuration](#configuration)
  - [Initialization](#initialization)
  - [Run and verify](#run-and-verify)
- [Features](#features)
- [Architecture and integrations](#architecture-and-integrations)
- [Product tour](#product-tour)
- [Documentation](#documentation)
- [Development](#development)
- [Releases and roadmap](#releases-and-roadmap)

## The problem

When a production service breaks, its clues are usually scattered across application logs, deployment workflows, Kubernetes, and monitoring tools. Engineers lose time rebuilding the sequence of events before they can test a likely cause.

IncidentIQ accepts those signals, validates and redacts them, stores them in PostgreSQL, groups related evidence into incidents, and presents an explainable investigation. Its rankings are deterministic hypotheses backed by recorded evidence—not claims of proven root cause.

## Quick start

This starts PostgreSQL, the API, and the dashboard locally. For explanations and troubleshooting, use the [complete getting-started guide](docs/getting-started.md).

### Prerequisites

- Git
- Node.js 24 or newer
- pnpm 11.6
- Docker Desktop, running locally

Install the repository-pinned pnpm version if needed:

```sh
npm install --global pnpm@11.6.0
```

### Installation

```sh
git clone https://github.com/Shreyanshi200/IncidentIQ.git
```

```sh
cd IncidentIQ
```

```sh
pnpm install --frozen-lockfile
```

Build the workspace once after installation:

```sh
pnpm build
```

After this, `pnpm incidentiq ...` commands start the compiled CLI directly. Run `pnpm incidentiq:dev ...` instead when you want to rebuild the CLI and its dependencies after changing source code.

### Configuration

```sh
cp .env.example .env
```

The supplied local configuration points to PostgreSQL at `localhost:5432`. Start it with Docker:

```sh
docker compose up -d postgres
```

### Initialization

Apply the database migrations:

```sh
pnpm incidentiq init
```

Create an ingestion key for SDKs and integrations:

```sh
pnpm incidentiq keys create --scope ingest --tenant local --label local-ingestion
```

Save the printed `iiq_...` value immediately. IncidentIQ stores only its hash and cannot show the raw key again.

Create a separate read key for the dashboard:

```sh
pnpm incidentiq keys create --scope read --tenant local --label local-dashboard
```

### Run and verify

Start the API in one terminal:

```sh
pnpm api
```

Confirm the API can reach PostgreSQL from another terminal:

```sh
pnpm incidentiq api health
```

Expected response:

```json
{"status":"ok"}
```

Start the dashboard:

```sh
pnpm dashboard
```

Open `http://localhost:5173`, paste the read key, and select **Open dashboard**. To create a realistic investigation, follow the [production-like fixture walkthrough](docs/automatic-incidents.md#rehearse-a-production-like-investigation).

## Features

- Authenticated, tenant-scoped event ingestion with shared schema validation and configured secret-field redaction.
- PostgreSQL storage with migrations, idempotent event IDs, and duplicate-delivery protection.
- Automatic incident creation and configurable time-window grouping for error and critical signals.
- Evidence-backed cross-service investigations that link service-local incidents only through shared traces or declared dependency failures.
- Deterministic candidate ranking with supporting evidence, counterevidence, confidence, and contextual next checks.
- Optional, operator-requested AI explanations with strict structured output, event-ID citations, cached results, and deterministic fallback.
- React dashboard with Overview, active Investigations, and optional read-only Archived views, filtering, cursor pagination, readable timelines, and secure read-key sessions.
- Optional ClickHouse hot/cold tiering with transactional outbox delivery, explicit archive confirmation, and tenant-scoped historical investigation access.
- Optional Kafka streaming ingestion with tenant-keyed, at-least-once delivery before PostgreSQL persistence.
- Navigable PDF incident reports containing the investigation summary, ranked candidates, compact service propagation, optional AI summary, validation plan, and complete chronological timeline.
- Fail-open Node.js SDK and GitHub Action, plus a read-only Kubernetes collector and Alertmanager webhook integration.
- CLI workflows for setup, evidence inspection, fixtures, correlation, and saved incidents.

Current boundaries include a single-operator workflow, namespace-scoped Kubernetes collection, and no acknowledgement or resolution workflow. See the [roadmap](docs/roadmap.md) for planned work.

## Architecture and integrations

```mermaid
flowchart LR
  SDK[Node.js SDK]
  GHA[GitHub Actions]
  K8S[Kubernetes collector]
  AM[Prometheus / Alertmanager]

  API[IncidentIQ API<br/>authentication · validation · redaction]
  ENGINE[Incident engine<br/>grouping · deterministic ranking]
  KAFKA[(Kafka<br/>optional streaming buffer)]
  DB[(PostgreSQL<br/>events · incidents · key hashes)]
  CH[(ClickHouse<br/>optional historical archive)]
  DASH[Dashboard<br/>investigations · PDF reports]
  CLI[CLI<br/>setup · inspection]

  SDK --> API
  GHA --> API
  K8S --> API
  AM --> API
  API -->|direct default| ENGINE
  API -->|optional validated + redacted batches| KAFKA
  KAFKA -->|at-least-once consumer| ENGINE
  ENGINE --> DB
  DB -.->|transactional outbox| CH
  CH -->|archived investigations| API
  DASH -->|session-cookie request| API
  API -->|tenant-scoped data| DASH
  CLI -->|operator query| DB
  DB -->|events and incidents| CLI
```

| Evidence source | What it contributes | Setup guide |
| --- | --- | --- |
| [`@incidentiqhq/node-sdk`](https://www.npmjs.com/package/@incidentiqhq/node-sdk) | Application errors and safe diagnostic context | [Node.js SDK guide](docs/integrations/node-sdk.md) |
| GitHub Actions | Deployment status, commit, workflow, actor, and run metadata | [GitHub Actions](docs/integrations/github-actions.md) |
| Kubernetes collector | Pod, Deployment, Job, and Kubernetes Event failures | [Kubernetes collector](docs/integrations/kubernetes-collector.md) |
| Prometheus Alertmanager | CPU, memory, latency, error-rate, and other alert lifecycle events | [Alertmanager](docs/integrations/alertmanager.md) |

See [Architecture](docs/architecture.md) for component responsibilities, data flow, security boundaries, and infrastructure ownership.

## Product tour

The gallery follows the operator journey from secure login to a cited investigation. The focused investigation views use the larger commerce cascade fixture to show how IncidentIQ keeps multi-service evidence readable.

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>1. Start a secure session</strong><br><br>
      <a href="assets/screenshots/dashboard-login.png"><img src="assets/screenshots/dashboard-login.png" alt="Dashboard login requesting a read-only API key" width="100%"></a><br>
      <sub>Exchange a read-only key for an eight-hour browser session without storing the raw key.</sub>
    </td>
    <td width="50%" valign="top">
      <strong>2. Review operational coverage</strong><br><br>
      <a href="assets/screenshots/dashboard-overview.png"><img src="assets/screenshots/dashboard-overview.png" alt="Operational coverage showing services, environments, and evidence-source activity" width="100%"></a><br>
      <sub>See which services, environments, and integrations are contributing evidence.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>3. Browse investigations</strong><br><br>
      <a href="assets/screenshots/investigations.png"><img src="assets/screenshots/investigations.png" alt="Investigation list with filters, confidence, and evidence counts" width="100%"></a><br>
      <sub>Filter saved incidents and select one for deeper inspection.</sub>
    </td>
    <td width="50%" valign="top">
      <strong>4. Inspect the hypothesis</strong><br><br>
      <a href="assets/screenshots/investigation-detail-highlights.png"><img src="assets/screenshots/investigation-detail-highlights.png" alt="Incident brief with leading hypothesis, scope, and evidence highlights" width="100%"></a><br>
      <sub>Review the leading hypothesis, observed scope, alternatives, and evidence highlights.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>5. Trace cross-service propagation</strong><br><br>
      <a href="assets/screenshots/cross-service-analysis.png"><img src="assets/screenshots/cross-service-analysis.png" alt="Compact cross-service propagation view with six services and evidence-backed relationships" width="100%"></a><br>
      <sub>See the affected services and summarized trace or dependency links; expand a relationship only when you need its exact citations.</sub>
    </td>
    <td width="50%" valign="top">
      <strong>6. Review the optional AI explanation</strong><br><br>
      <a href="assets/screenshots/ai-evidence-review.png"><img src="assets/screenshots/ai-evidence-review.png" alt="Evidence-bounded AI review with cited observations and suggested checks" width="100%"></a><br>
      <sub>Request a second opinion grounded in stored evidence while the deterministic ranking remains the source of truth.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>7. Follow recommended checks</strong><br><br>
      <a href="assets/screenshots/recommended-next-steps.png"><img src="assets/screenshots/recommended-next-steps.png" alt="Evidence-based validation plan with recommended next checks" width="100%"></a><br>
      <sub>Use the incident-specific validation plan before choosing a remediation.</sub>
    </td>
    <td width="50%" valign="top">
      <strong>8. Read the evidence timeline</strong><br><br>
      <a href="assets/screenshots/evidence-timeline.png"><img src="assets/screenshots/evidence-timeline.png" alt="Ordered deployment, Kubernetes, application, and Alertmanager evidence" width="100%"></a><br>
      <sub>Follow readable events in time order and expand their original attributes.</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center" valign="top">
      <strong>9. Download the incident report</strong><br><br>
      <a href="assets/screenshots/incident-report-cover.png"><img src="assets/screenshots/incident-report-cover.png" alt="First page of the IncidentIQ PDF incident report" width="42%"></a><br>
      <sub>Export a concise, navigable PDF with summarized reasoning and one complete chronological timeline; exact citations and raw attributes stay in the dashboard.</sub>
    </td>
  </tr>
</table>

## Documentation

| Guide | Use it for |
| --- | --- |
| [Getting started](docs/getting-started.md) | Detailed local setup, keys, integrations, and production pointers |
| [Architecture](docs/architecture.md) | Components, end-to-end data flow, security boundaries, and infrastructure ownership |
| [Dashboard](docs/dashboard.md) | Local or hosted dashboard setup and investigation workflow |
| [AI explanations](docs/ai-explanations.md) | Optional OpenAI setup, evidence boundary, data handling, and production guidance |
| [AI deep-dive test](docs/ai-deep-dive.md) | Rigorous 40-event, multi-service investigation and AI validation workflow |
| [Cross-service correlation](docs/cross-service-correlation.md) | How IncidentIQ links service-local incidents through traces and declared dependencies |
| [Optional ClickHouse archive](docs/clickhouse.md) | Durable historical event and incident archival for higher-volume installations |
| [Optional Kafka streaming](docs/kafka.md) | Durable ingestion buffering for sustained producer volume and bursts |
| [Automatic incidents](docs/automatic-incidents.md) | Incident opening, grouping, realistic fixtures, and current boundaries |
| [Production deployment](docs/deployment/api-production.md) | HTTPS, PostgreSQL, static dashboard hosting, backups, upgrades, and rollback |
| [Operations and guardrails](docs/operations.md) | API-key rotation, evidence retention, health probes, request limits, and AI budgets |
| [Compatibility and support](docs/compatibility.md) | Tested runtimes, deployment profiles, integration contracts, and explicit v1 boundaries |
| [Release readiness](docs/release-readiness.md) | Automated verification, bounded load rehearsal, backup restore, failure recovery, and upgrade checks |
| [Event data](docs/event-data.md) | Which event fields are generated, configured, or supplied by integrations |
| [Changelog](CHANGELOG.md) | Completed releases and notable changes |
| [Roadmap](docs/roadmap.md) | Planned releases and future extensibility |

## Development

Build every workspace package:

```sh
pnpm build
```

Run the complete automated test suite:

```sh
pnpm test
```

Tests require PostgreSQL. The local Docker database from Quick start is sufficient.

## Releases and roadmap

See [CHANGELOG.md](CHANGELOG.md) for completed work and [the release roadmap](docs/roadmap.md) for planned versions. Production deployments should use immutable `sha-<commit-sha>` container tags as described in the [production deployment guide](docs/deployment/api-production.md).
