# Unified Service Scheduler (Node.js)

Keyloop technical assessment, **Scenario A: The Unified Service Scheduler** (Ownership domain), backend layer.

A REST API that books a dealership service appointment **only when a qualified technician and a suitable service bay
are both free for the whole service duration**, persists it, and never double-books either of them, even under
concurrent requests from several processes.

| Deliverable | Where |
|---|---|
| System design document | [docs/system-design.md](docs/system-design.md) |
| Working code | This repository: a Node.js 26 REST API in TypeScript, with a persistent SQLite database and **no runtime dependencies** |
| Client stub | A cURL walkthrough in [scripts/demo.sh](scripts/demo.sh) and the request examples below |
| Tests | 56 automated tests: `npm test` |
| AI collaboration narrative | [Below](#ai-collaboration-narrative) |

## What it does

- **Books** an appointment for a customer's vehicle, a service type and a dealership at a requested time, after
  checking that a technician with the required skill and a bay with the required capability are both free for the
  entire duration. It assigns them and persists the appointment with the customer, vehicle, technician and bay.
- **Explains conflicts:** a `409` says which resource is missing and suggests the next available start times.
- **Lists bookable start times** for a date, in the dealership's time zone and opening hours.
- **Makes retries safe** with an `Idempotency-Key` header, and supports idempotent **cancellation**.
- **Never double-books** a technician, a bay or a vehicle: bookings are serialised, and database triggers reject any
  overlapping write ([design, section 6](docs/system-design.md#6-consistency-under-concurrency)).
- **Is observable:** JSON logs correlated by trace id, Prometheus metrics and a liveness probe.

## Build, run and test

Prerequisite: [Node.js 26](https://nodejs.org) or newer (required for built-in `Temporal`, `node:sqlite`, and direct
TypeScript execution — e.g. `nvm install 26`), so nothing else is needed to run the API or its tests.

```bash
npm start            # the API on http://localhost:5080
npm test             # 56 tests
npm ci && npm run typecheck   # strict type-check; installs the two dev dependencies, TypeScript and Node's types
```

| URL | What |
|---|---|
| http://localhost:5080/api/v1/... | The API, below |
| http://localhost:5080/health/live | Liveness probe |
| http://localhost:5080/metrics | Prometheus metrics |

The first start creates `data/scheduler.db`, creates the schema and loads the [sample data](#sample-data). Delete
`data/` to start from scratch.

With the API running, `./scripts/demo.sh` (bash and curl: Linux, macOS or Git Bash) walks through the whole story:
availability, a booking, an idempotent retry, a conflict with suggestions, a cancellation, a rebooking and the
resulting metrics. It books tomorrow in Ho Chi Minh City and cancels what it booked, so it can run again at any time.

The **56 tests** are 9 unit tests of the pure scheduling rules (intervals, opening hours across time zones and
daylight saving, allocation policy, slot search) and 47 tests that start the real HTTP server against a temporary
SQLite database with a controllable clock. Among them:

- a **race test** that fires 12 parallel bookings at a slot where only 3 technician-and-bay pairs exist, and expects
  exactly 3 successes with no help from the database triggers;
- the same kind of race across **two processes sharing one database file**, and a test that pins down why it holds:
  while a booking reads what is free, no other connection can write;
- tests that write straight to the database to prove the triggers and CHECK constraints reject bad rows.

CI runs the type-check and the tests on every push to `main` and on pull requests
([.github/workflows/ci.yml](.github/workflows/ci.yml)).

## API

| Method and path | Purpose | Responses |
|---|---|---|
| `POST /api/v1/appointments` | Book. Optional `Idempotency-Key` header | `201`, `400`, `409`, `422`, `503` |
| `GET /api/v1/appointments/{id}` | Read one appointment | `200`, `404` |
| `GET /api/v1/appointments?dealershipId=&date=&status=` | A dealership's appointments on a local date | `200`, `400`, `422` |
| `POST /api/v1/appointments/{id}/cancel` | Cancel. Repeating it returns `200` | `200`, `404`, `422`, `503` |
| `GET /api/v1/dealerships/{id}/availability?serviceTypeId=&date=` | Bookable start times on a local date | `200`, `400`, `404`, `422` |
| `GET /api/v1/dealerships`, `/service-types`, `/customers`, `/dealerships/{id}/technicians`, `/dealerships/{id}/service-bays` | Reference data | `200`, `404` |

Errors are [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details with a stable `code`, for example
`no_availability`, `vehicle_already_booked`, `outside_opening_hours`, `start_too_soon`, `idempotency_key_reused` or
`busy` (`503` with `Retry-After`; safe to retry with the same `Idempotency-Key`). Start times must be ISO 8601 with an
explicit offset, such as `2027-01-12T09:00:00+07:00`, and responses use the dealership's local offset.

```bash
curl -s "http://localhost:5080/api/v1/dealerships/d0000000-0000-0000-0000-000000000001/availability?serviceTypeId=5e000000-0000-0000-0000-000000000004&date=2027-01-12"
```

```json
{ "dealershipId": "d0000000-...", "serviceTypeId": "5e000000-...", "date": "2027-01-12",
  "timeZone": "Asia/Ho_Chi_Minh", "isOpen": true, "isServiceSupported": true, "durationMinutes": 120,
  "slots": [{ "startTime": "2027-01-12T08:00:00+07:00", "endTime": "2027-01-12T10:00:00+07:00",
              "availableTechnicians": 1, "availableServiceBays": 1 }, "..."] }
```

```bash
curl -i -X POST http://localhost:5080/api/v1/appointments \
  -H "Content-Type: application/json" -H "Idempotency-Key: 6f1c2a" \
  -d '{ "dealershipId": "d0000000-0000-0000-0000-000000000001",
        "customerId":   "c0000000-0000-0000-0000-000000000001",
        "vehicleId":    "ae000000-0000-0000-0000-000000000001",
        "serviceTypeId":"5e000000-0000-0000-0000-000000000004",
        "startTime":    "2027-01-12T09:00:00+07:00" }'
```

```http
HTTP/1.1 201 Created
Location: /api/v1/appointments/7aa1a0b5-f8c4-47b9-8be4-3d6390afb535
X-Trace-Id: aebd501b4e1117cf025daa85cde2791e

{ "id": "7aa1a0b5-...", "status": "Confirmed",
  "startTime": "2027-01-12T09:00:00+07:00", "endTime": "2027-01-12T11:00:00+07:00", "durationMinutes": 120,
  "technician": { "name": "Le Minh Chau", ... }, "serviceBay": { "name": "Bay 4 (EV)", ... }, ... }
```

The same time for another vehicle returns a problem a client can act on:

```json
{ "status": 409, "code": "no_availability", "unavailableResource": "technician_and_service_bay",
  "suggestedStartTimes": ["2027-01-12T11:00:00+07:00", "2027-01-12T11:15:00+07:00", "2027-01-12T11:30:00+07:00"],
  "traceId": "45f5284b2d5c14938f5246e2b9a008ec" }
```

## Sample data

Fixed ids, so the examples, the demo and the tests all refer to the same records.

| Kind | Id | Details |
|---|---|---|
| Dealership | `d0000000-0000-0000-0000-000000000001` | Keyloop Motors Saigon, `Asia/Ho_Chi_Minh`, Mon-Sat 08:00-17:30 |
| Dealership | `d0000000-0000-0000-0000-000000000002` | Keyloop Motors London, `Europe/London`, Mon-Fri 08:00-18:00 (no EV technician or bay) |
| Service type | `5e000000-0000-0000-0000-000000000001` | Oil and filter change, 60 min, skill `general-maintenance`, bay `lift` |
| Service type | `5e000000-0000-0000-0000-000000000002` | Brake pad replacement, 90 min, `brakes`, `lift` |
| Service type | `5e000000-0000-0000-0000-000000000003` | Four-wheel alignment, 60 min, `alignment`, `alignment-rig` |
| Service type | `5e000000-0000-0000-0000-000000000004` | EV battery health check, 120 min, `ev-high-voltage`, `ev-isolation` |
| Service type | `5e000000-0000-0000-0000-000000000005` | Annual service, 180 min, `general-maintenance`, `lift` |
| Customer | `c0000000-0000-0000-0000-000000000001` | Pham Quoc Huy: VinFast VF 8 `ae000000-...-000000000001`, Toyota Camry `...0002` |
| Customer | `c0000000-0000-0000-0000-000000000002` | Vo Thuy Linh: Toyota Vios `...0003`, VinFast VF 6 `...0004` |
| Customer | `c0000000-0000-0000-0000-000000000003` | Emily Clarke: Ford Focus `...0005` |

Saigon has three technicians (one EV-certified) and four bays: two plain lifts, an alignment bay and an EV bay.

## Configuration

| Environment variable | Default | Meaning |
|---|---|---|
| `PORT` | `5080` | HTTP port |
| `DB_PATH` | `data/scheduler.db` | SQLite file; created, given the schema and seeded with the sample data on first use |

The scheduling rules are constants at the top of [src/scheduler.ts](src/scheduler.ts): 30 minutes' notice, bookings
up to 90 days ahead, a 15-minute grid, and up to three suggestions from the next seven days. A booking waits up to 5
seconds for another process's write lock before the API answers `503`.

## Observability

- **Logs:** one JSON object per line on stdout. Every entry written while a request is handled carries its `traceId`,
  the business events included. Those have stable ids: 1001 booked, 1002 rejected (with reason), 1003 idempotent
  replay, 1004 the database backstop rejected an overlap (an error worth paging on), 1005 cancelled. No personal data.
- **Metrics** at `/metrics`, in the Prometheus text format: `scheduler_bookings_total{outcome,reason}`, the
  `scheduler_booking_duration_seconds` histogram and `scheduler_cancellations_total`.
- **Correlation:** a W3C `traceparent` header is continued; otherwise each request gets a new trace id. Every response
  has an `X-Trace-Id` header, and every problem response has the same id as `traceId`.

## Assumptions and limitations

The main assumptions: the system assigns the technician and bay; technicians work the dealership's opening hours; a
service fits inside one day; intervals are half-open, so back-to-back bookings are allowed. All ten are in
[the design, section 2](docs/system-design.md#2-assumptions).

Not built: authentication, management APIs for reference data, rescheduling (cancel and rebook instead), a frontend,
an OpenAPI document, and the PostgreSQL store, which is designed in section 6. Node's SQLite driver is synchronous:
that is what makes a booking atomic within a process, but a process waiting for another process's write lock cannot
serve other requests meanwhile (section 6). Idempotency keys never expire; in production they would expire after a
day or two.

## AI collaboration narrative

### Strategy

I treated the AI agent (GitHub Copilot in agent mode, with Claude Opus 5.5) as a fast implementer whose work has to be
proven, not trusted.

1. **Invariant first.** Before any code, the core rule became one testable sentence: *no technician, bay or vehicle is
   ever in two overlapping confirmed appointments.* Every design choice was judged against it.
2. **Design reviewed hard.** The architecture was reviewed in multiple passes by independent agents, including a
   dedicated pass to strip out over-engineering, keeping the Node.js implementation small, self-contained, and free of
   runtime dependencies so it runs anywhere Node.js 26 does.
3. **Small, verifiable increments:** pure domain rules, then the store, the use cases, the HTTP layer and the tests,
   each type-checked under strict settings before the next began.
4. **Evidence over assertion.** Nothing is documented as done unless a test or a recorded run backs it.

### How the work was directed

- **Grounding:** I chose Scenario A because resource-constrained booking under concurrency is the hardest correctness
  problem of the four scenarios, and grounded the agent directly in the assessment brief and explicit engineering
  constraints.
- **Constraints:** no runtime dependencies, so a reviewer needs only Node.js; no I/O in the domain; one set of queries
  shared by availability and booking, so they cannot drift apart; low-cardinality metric labels; no personal data in
  logs.
- **Platform decisions made explicitly:** Node's synchronous SQLite driver makes a booking atomic within a single
  process without an in-process write queue, while `BEGIN IMMEDIATE` still serialises separate processes.

### Verifying and refining the output

| Check | What it caught or proved |
|---|---|
| Strict type-check | A real bug before any test reached it: passing a row mapper with an optional `prefix` parameter straight to `Array.map` fed it the array index, so the dealership and customer lists would have read columns that do not exist |
| First full test run | It hung. Node's default test discovery also ran the fixture that starts a second server process, which never exits. The test script now names its test files |
| **Mutation runs** | The first two-process race caught a deferred `BEGIN` (instead of `BEGIN IMMEDIATE`) in only 2 of 3 runs, because whether two processes' bookings overlap is down to timing. I widened the race and added a deterministic test of the lock itself, which fails in 5 of 5 runs for both a deferred transaction and no transaction (section 6) |
| Live demo run | The whole cURL story against a running server: `201`, an idempotent replay, a `409` with suggestions, cancellation, rebooking and metrics |
| **Independent review** (a review agent told to find problems, not approve) | One request such as `GET //host:99999/x` crashed the whole server: the URL was parsed outside the error handling, so the rejection went unhandled. Business-event logs, including the paging one, had no trace id. The idempotency re-check inside the transaction, which matters across processes, ran in no test. And four things nothing needed: a scheduling override, a seeding switch, an index and a readiness probe that could not fail. All fixed or deleted. Each new test was checked to fail with its bug put back |

### Ensuring final quality

- 56 automated tests, including both race tests, the lock test and the tests that bypass the application to exercise
  the triggers.
- A clean strict type-check (`strict`, `noUncheckedIndexedAccess`). CI runs the same commands on every push to `main`
  and on pull requests.
- Before submitting, I reviewed the design in [docs/system-design.md](docs/system-design.md), re-ran the tests and the
  demo myself, and walked through `Scheduler.allocateAndInsert` (the critical section) and the idempotency checks, so
  that I can explain and defend every line in the video and the interview.
