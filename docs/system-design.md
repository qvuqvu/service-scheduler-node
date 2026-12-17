# Unified Service Scheduler: System Design

Keyloop technical assessment, **Scenario A: The Unified Service Scheduler**. Implemented layer: **backend**, a REST API
with a persistent database, in Node.js 26 and TypeScript with no runtime dependencies. The client side is stubbed with
a cURL walkthrough.

## 1. Problem and scope

Dealerships book workshop appointments by hand, which leads to double-booked technicians and bays. This service
confirms a booking only when **a qualified technician and a suitable service bay are both free for the whole service
duration**, and records the appointment.

| Brief requirement | How it is met | Tested in |
|---|---|---|
| 1. Request an appointment for a vehicle, service type and dealership at a desired time | `POST /api/v1/appointments` with an ISO 8601 start time | `booking.test.ts` |
| 2. Check that a ServiceBay and a qualified Technician are free for the entire duration | Inside one serialised transaction: load the qualified technicians, capable bays and the day's bookings, then allocate with half-open interval checks | `booking.test.ts`, `concurrency.test.ts`, `domain.test.ts` |
| 3. Persist an Appointment linking customer, vehicle, technician and bay | `appointments` table with foreign keys to all four, guarded by database triggers | `booking.test.ts`, `concurrency.test.ts` |

Beyond the brief, kept deliberately small: an availability endpoint, suggested times on a conflict, idempotent
retries, cancellation and time-zone-aware opening hours. Out of scope: authentication, managing reference data,
rescheduling (cancel and rebook instead), notifications and the frontend.

## 2. Assumptions

1. **Who books:** a customer portal or a service advisor. Callers send customer and vehicle ids; in production these
   would come from the authenticated identity.
2. **Service type:** a fixed duration, one required technician skill and one required bay capability. One technician
   and one bay are held for the whole duration.
3. **Technician hours:** technicians work whenever the dealership is open. Rosters and breaks would become extra busy
   intervals for the same allocator.
4. **Opening hours:** one window per open day in the dealership's IANA time zone. A service must fit inside one day,
   so no appointment is longer than 24 hours.
5. **Start times:** any time can be requested. Availability and suggestions use a 15-minute grid. Bookings need 30
   minutes' notice and can be made up to 90 days ahead.
6. **Resources:** the system assigns the technician and the bay; the customer chooses the time.
7. **Vehicles:** a vehicle cannot be in two overlapping appointments. A customer can book several vehicles at once.
8. **Back-to-back:** intervals are half-open, `[start, end)`, so 09:00-10:00 and 10:00-11:00 do not clash.
9. **Cancellation:** allowed until the appointment starts, and it releases the technician and bay at once.
10. **Idempotency:** only successful bookings are recorded against a key, so a failed attempt can be retried with the
    same key.

## 3. Architecture

### 3.1 Context and deployment

```mermaid
flowchart LR
    subgraph Clients
        portal["Customer portal / app"]
        advisor["Service advisor console"]
        dms["DMS integrations"]
    end

    gateway["API gateway / load balancer<br/>TLS, auth, rate limits"]

    subgraph service["Scheduler service (stateless, N instances)"]
        api["Scheduler API<br/>Node.js 26"]
    end

    db[("Database<br/>SQLite locally<br/>PostgreSQL in production")]
    obs["Log pipeline and Prometheus<br/>or CloudWatch"]
    bus["Event bus (future)<br/>appointment.booked"]

    portal --> gateway
    advisor --> gateway
    dms --> gateway
    gateway --> api
    api --> db
    api -- "JSON logs, /metrics" --> obs
    api -. "outbox (future)" .-> bus
```

### 3.2 Inside the service

```mermaid
flowchart TB
    subgraph http["HTTP layer (src/app.ts)"]
        routes["Routes on node:http<br/>request validation<br/>RFC 9457 problem details"]
    end

    subgraph app["Use cases (src/scheduler.ts)"]
        scheduler["Scheduler<br/>book (serialised, idempotent), availability,<br/>get, list, cancel, suggestions"]
    end

    subgraph domain["Domain (src/domain, pure, no I/O)"]
        allocation["allocation.ts<br/>technician + bay selection, slot search"]
        calendar["calendar.ts<br/>time zones, opening hours (Temporal)"]
        time["time.ts<br/>half-open intervals"]
    end

    subgraph persistence["Persistence (src/store.ts)"]
        store["Store on node:sqlite<br/>schema, queries, transactions"]
        triggers["Overlap triggers, CHECK constraints<br/>database-level invariant"]
    end

    telemetry["src/observability.ts<br/>JSON logs, Prometheus metrics"]

    routes --> scheduler
    scheduler --> allocation & calendar
    allocation --> time
    scheduler --> store
    store --> triggers
    routes & scheduler -.-> telemetry
```

### 3.3 Components

| Component | Role |
|---|---|
| **`app.ts`** | Maps HTTP to use cases, validates input, and turns business errors into problem details with a stable `code`. Gives each request a trace id that every log entry carries, logs each request, and serves the liveness probe and metrics. |
| **`Scheduler`** | Runs a booking: idempotency, reference and time checks, the serialised allocation, and suggestions on a conflict. Also availability, reading, listing and cancelling. |
| **`allocation.ts`** | Picks a free technician and bay for an interval, or says which resource is missing; balances technician workload (fewest booked minutes first) and preserves specialists and specialised bays (fewest skills / capabilities first, keeping EV and alignment resources free for jobs that need them). Also walks a day's opening window on the grid to find bookable starts. |
| **`calendar.ts`** | Converts between UTC and the dealership's local time, daylight saving included. |
| **`Store`** | Owns the SQLite schema, every query, the transactions and the classification of SQLite errors. |
| **Overlap triggers** | Reject any write that would overlap a confirmed appointment for the same technician, bay or vehicle. |
| **`observability.ts`** | Business event ids, the JSON logger and the metrics. |

## 4. Data model

```mermaid
erDiagram
    DEALERSHIP ||--o{ TECHNICIAN : employs
    DEALERSHIP ||--o{ SERVICE_BAY : has
    CUSTOMER ||--o{ VEHICLE : owns
    DEALERSHIP ||--o{ APPOINTMENT : hosts
    CUSTOMER ||--o{ APPOINTMENT : books
    VEHICLE ||--o{ APPOINTMENT : "is serviced in"
    SERVICE_TYPE ||--o{ APPOINTMENT : "is performed in"
    TECHNICIAN ||--o{ APPOINTMENT : "is assigned to"
    SERVICE_BAY ||--o{ APPOINTMENT : "is reserved for"

    DEALERSHIP {
        text id PK
        text name
        text time_zone "IANA, e.g. Asia/Ho_Chi_Minh"
        json open_days "ISO weekdays"
        text opens "HH:MM"
        text closes "HH:MM"
    }
    SERVICE_TYPE {
        text id PK
        text code UK
        int duration_minutes
        text required_skill
        text required_bay_capability
    }
    TECHNICIAN {
        text id PK
        text dealership_id FK
        json skills
        int is_active
    }
    SERVICE_BAY {
        text id PK
        text dealership_id FK
        json capabilities
        int is_active
    }
    APPOINTMENT {
        text id PK "UUID"
        text dealership_id FK
        text customer_id FK
        text vehicle_id FK
        text service_type_id FK
        text technician_id FK
        text service_bay_id FK
        int start_utc "Unix ms"
        int end_utc "Unix ms, at most 24 h after start_utc"
        text status "Confirmed or Cancelled"
        text idempotency_key "nullable, unique per customer"
        text request_fingerprint
    }
```

Times are stored as UTC Unix milliseconds, so overlap checks are integer comparisons. Indexes on
`(dealership_id, start_utc)`, `(technician_id, start_utc)`, `(service_bay_id, start_utc)` and
`(vehicle_id, start_utc)` serve those checks, and a partial unique index on `(customer_id, idempotency_key)` backs
idempotency. A CHECK constraint keeps every appointment a non-empty interval of at most 24 hours (assumption 4).
Because of that bound, every overlap check, in the queries and in the triggers, scans only appointments that start in
the preceding 24 hours instead of the whole history. The schema version lives in `PRAGMA user_version`.

## 5. Data flow

### 5.1 Booking

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant A as app.ts
    participant S as Scheduler
    participant D as SQLite

    C->>A: POST /api/v1/appointments (Idempotency-Key)
    A->>A: Validate shape, offset, key format
    A->>S: book(command)
    S->>D: Has this customer used the key? (fast path)
    alt same key and same payload
        S-->>C: 201 original appointment, Idempotent-Replayed: true
    end
    S->>D: Load dealership, service type, customer, vehicle
    S->>S: Lead time, horizon, opening hours (dealership time zone)
    S->>D: BEGIN IMMEDIATE (write lock; waits up to 5 s for another process, else 503 busy)
    S->>D: Re-check key, load qualified technicians, capable bays,<br/>vehicle overlap, the day's confirmed bookings
    S->>S: allocate()
    alt nothing free
        S->>D: ROLLBACK
        S->>D: Read bookings for the next 7 days, and the vehicle's own
        S-->>C: 409 no_availability + unavailableResource + suggestedStartTimes
    else technician and bay free
        S->>D: INSERT appointment (triggers re-check the invariant)
        S->>D: COMMIT
        S-->>C: 201 Created, Location
    end
```

### 5.2 Availability

`GET /dealerships/{id}/availability?serviceTypeId&date` loads the qualified technicians, capable bays and that day's
confirmed bookings, then runs the slot search in memory. It is a snapshot, not a hold: a booking re-checks inside its
transaction.

### 5.3 Cancellation

`POST /appointments/{id}/cancel` marks the appointment `Cancelled`. That frees its technician and bay at once, because
every query and trigger considers only confirmed appointments. Cancelling twice returns `200` both times.

## 6. Consistency under concurrency

**Invariant:** no technician, service bay or vehicle is ever in two overlapping confirmed appointments.

A check-then-insert is a race: two requests can both see a bay free and both insert. Three things prevent that.

1. **A synchronous critical section.** `node:sqlite` is synchronous, and the booking runs from `BEGIN IMMEDIATE` to
   `COMMIT` without awaiting anything. Node runs one piece of JavaScript at a time, so no other request in the same
   process can interleave with it, and no in-process lock is needed.
2. **`BEGIN IMMEDIATE` across processes.** Several instances can share one database file. `BEGIN IMMEDIATE` takes
   SQLite's write lock before the availability read, so nothing that was read can go stale before the insert. A
   process that finds the lock taken waits up to 5 seconds, then answers `503 busy`. Suggestions are computed after
   the lock is released.
3. **Database backstop.** `BEFORE INSERT` and `BEFORE UPDATE` triggers reject any write that overlaps a confirmed
   appointment for the same technician, bay or vehicle, and CHECK constraints reject impossible intervals. They
   protect against writers that skip the service, such as scripts. If a trigger fires during a booking, the service
   answers `503 busy` and logs event 1004 at error level. That event should page, because it means something bypassed
   the serialised section.

Retries are safe. A repeated `Idempotency-Key` returns the original appointment, and reusing a key for a different
request returns `422`. The key is checked again inside the transaction, so a retry that waited for the lock while
another process committed the first attempt still gets that appointment back, not a `409`. A test simulates exactly
that.

**The cost of the synchronous driver:** while a process waits for another process's write lock, its event loop is
blocked, so it serves nothing else. With one instance this never happens. With several instances on one file, a wait
lasts as long as another booking's critical section, a few milliseconds (section 9). PostgreSQL with an asynchronous
driver removes it (below).

### Evidence

`concurrency.test.ts` fires 12 parallel bookings at a slot where only 3 technician-and-bay pairs exist, and expects
exactly 3 successes, 9 conflicts and no trigger rejections. Within one process that guards the allocation logic; it
cannot test the lock, because one process never interleaves bookings. So two more tests cover the lock:

- **The two-process race:** a second server process opens the same database file, and 48 bookings for 8 start times
  are split between the two processes. Exactly 24 must succeed, with no trigger rejections.
- **The lock test:** while a booking reads which technicians it could assign, another connection tries to start a
  write without waiting. It must be locked out.

To check that these tests can fail, the transaction was weakened and the tests re-run:

| Variant | Lock test | Two-process race |
|---|---|---|
| Deferred `BEGIN` instead of `BEGIN IMMEDIATE` | **Fails**, 5 of 5 runs | **Fails**, 8 of 10 runs |
| No transaction at all | **Fails**, 5 of 5 runs | **Fails**, 8 of 10 runs |
| As shipped | Passes in every run | Passes in every run |

The race test depends on two processes' bookings overlapping in time, which is down to chance; the lock test does not.
A further test makes a writer take the chosen technician and bay inside the booking's transaction, just before its
insert, and checks that the trigger turns that into `503 busy`, logs event 1004, and leaves no row behind.

### Production path on PostgreSQL

- **Exclusion constraints** replace the triggers:
  `EXCLUDE USING gist (technician_id WITH =, tstzrange(start_utc, end_utc, '[)') WITH &&) WHERE (status = 'Confirmed')`,
  and the same for bays and vehicles.
- **Per-dealership serialisation:** `pg_advisory_xact_lock(hashtext(dealership_id))` inside the booking transaction,
  so dealerships never wait for each other.
- An asynchronous driver, so waiting for a lock never blocks the event loop. The critical section then contains
  `await`s, so it needs that lock even within one process.
- An `exclusion_violation` (`23P01`) maps to the same `503 busy` as a trigger rejection.

## 7. API design

The endpoints are listed in the [README](../README.md#api).

- **Status codes:**
  - `400`: a malformed request.
  - `422`: well-formed, but it breaks a business rule.
  - `409`: a conflict with the current state (no availability, vehicle already booked).
  - `503 busy` with `Retry-After`: a write could not get its turn. It is safe to retry with the same
    `Idempotency-Key`.
- **Errors** are RFC 9457 problem details with a stable `code`, context such as `suggestedStartTimes` and
  `unavailableResource`, and a `traceId`.
- **Time:** requests carry ISO 8601 with an explicit offset, because "09:00" alone is ambiguous. Responses use the
  dealership's local offset and name its IANA time zone.
- **Versioning:** a `/api/v1` prefix; additive changes stay in v1.

## 8. Technology choices

| Choice | Why |
|---|---|
| **Node.js 26, TypeScript run directly** | Node strips the types at load time, so there is no build step. `tsc` only type-checks, under `strict` and `noUncheckedIndexedAccess`. |
| **No framework, no ORM: `node:http` and `node:sqlite`** | Zero runtime dependencies: nothing to install to run it and no supply chain to audit. Twelve routes and a dozen queries do not need more. |
| **SQLite (WAL mode)** | A real, persistent, transactional database with zero setup for reviewers. `BEGIN IMMEDIATE` and triggers make the concurrency design testable. PostgreSQL is the production target. |
| **Temporal** | Time zones and daylight saving from the platform, for opening hours and local dates. |
| **`node:test`** | The built-in runner. Tests start the real HTTP server on a free port against a temporary database, with a controllable clock. |
| **RFC 9457 problem details** | An error shape that clients and gateways already understand. |
| **Prometheus text and W3C `traceparent`** | Metrics and correlation without an SDK. OpenTelemetry is the production path. |

## 9. Quality attributes

- **Scalability:** the API is stateless and scales horizontally. Contention is per dealership by nature, and on
  PostgreSQL the advisory lock keeps any waiting within one dealership. Availability is read-heavy and can use a
  replica or a short cache, since a booking always re-checks.
- **Performance:** overlap checks are bounded index range scans, and the write lock covers only the allocation queries
  and the insert. In a demo run on a laptop, each request took 2 to 11 ms; the slowest was the first booking, and a
  `409` with suggestions took 7 ms. The service was not load-tested. A single writer is the throughput ceiling, which
  PostgreSQL removes.
- **Reliability:** idempotent retries, `503` with `Retry-After` when the lock cannot be had, a liveness probe, problem
  details for unhandled errors, and a request that cannot even be parsed gets a `400` instead of taking the process
  down.
- **Maintainability:** a pure domain with no I/O, one use-case module, typed errors with stable codes, a strict
  type-check and 56 tests.
- **Security (next steps):** OIDC/JWT authentication with authorisation scoped to the caller's dealerships, and rate
  limiting on bookings. Input is already validated at the edge, bodies are capped at 64 KB, SQL is parameterised, and
  logs carry no personal data.

## 10. Observability strategy

**Goal:** answer "can customers book, how fast, and if not, why?" without logging into a server.

- **Logs:** JSON on stdout. Every entry written while a request is handled carries its `traceId`, through Node's
  `AsyncLocalStorage`, so a business event can be traced back to its request. Business events have stable ids:
  - 1001 booked
  - 1002 rejected, with the reason
  - 1003 idempotent replay
  - 1004 the database backstop fired
  - 1005 cancelled

  Logs carry ids and codes only, never names or emails.
- **Metrics:**
  - `scheduler_bookings_total`, labelled by `outcome` (confirmed, replayed, conflict, rejected, busy, error) and
    `reason`
  - `scheduler_booking_duration_seconds`, a latency histogram
  - `scheduler_cancellations_total`

  Labels stay low-cardinality: dealership and appointment ids go in logs instead.
- **Correlation:** a W3C `traceparent` header is continued, so a request can be followed across services. Every
  response carries `X-Trace-Id`, and every problem response carries the same `traceId`.
- **Health:** `/health/live` says the process is up. The SQLite database is inside the process, so there is no
  separate readiness check; on PostgreSQL, a readiness probe would check the connection.

| Signal | SLO or alert |
|---|---|
| Booking availability | 99.9% of `POST /appointments` are not `5xx` over 30 days; page on a fast error-budget burn |
| Booking latency | p95 under 300 ms; warn when it is breached for 10 minutes |
| Write contention | Alert on a sustained rate of `outcome="busy"`: the single writer has become the bottleneck |
| Invariant guard | Page on any event 1004 |
| Conflict rate | Alert on an unusual rise in `outcome="conflict"`: a capacity or UX problem, not a fault |

## 11. Trade-offs and alternatives

| Decision | Alternative | Why this one |
|---|---|---|
| Interval overlap checks | Pre-generated slot rows with unique constraints | No slot-generation job, any duration or grid, and a direct mapping to PostgreSQL exclusion constraints. |
| A serialised check, with triggers as the backstop | Optimistic inserts that rely on the triggers | Triggers alone keep the invariant, but a rejected request is then a `503` instead of a booking that could have been served. |
| A synchronous SQLite driver | An asynchronous one | The booking is atomic within a process with no lock code. The price is a blocked event loop while waiting for another process, which PostgreSQL removes. |
| No web framework or ORM | Express or Fastify, Prisma or Drizzle | Nothing to install; the routing and validation are small and fully tested. |
| A 24-hour maximum appointment length | Unbounded intervals | The bound limits every overlap scan, and it costs nothing, because a service already fits in one day. |
| The system assigns the resources | The customer picks a technician | A simpler UX and better utilisation; a preference can become a filter later. |
| SQLite for the assessment | PostgreSQL in Docker | No setup for reviewers, and every test runs against a real database. |

## 12. Risks and future work

- Technician rosters, breaks and absences, as extra busy intervals for the allocator.
- Rescheduling as one atomic operation (today it is cancel and rebook).
- Management APIs for dealerships, technicians, bays and service types.
- An outbox with `appointment.booked` and `appointment.cancelled` events, for notifications and DMS sync.
- The PostgreSQL store, with exclusion constraints and per-dealership locks (section 6).
- An OpenAPI document, and OpenTelemetry traces.
- Expiry for idempotency keys, scoped to the API client once there is authentication.
- Pagination for the appointment list, which is capped at 500 per day.

## 13. How GenAI was used in the design phase

I used an AI coding agent (GitHub Copilot in agent mode, with Claude Opus 5.5) as a design partner, grounded in the
assessment brief and explicit engineering constraints.

1. **Choosing the scenario.** I selected Scenario A because resource-constrained booking under concurrency is the
   hardest correctness problem of the four scenarios, and used the agent to pressure-test the scope and edge cases
   against the evaluation criteria.
2. **Stating the invariant first.** The design was pinned to one testable sentence (section 6). Every later decision
   was judged by whether it kept that sentence true under concurrency.
3. **Comparing alternatives:**
   - slot tables against interval checks;
   - serialisable transactions against advisory locks against exclusion constraints;
   - SQLite against PostgreSQL for a reviewer-friendly assessment.

   Section 11 records the result.
4. **Matching the design to the runtime.** Each concurrency mechanism was justified for Node.js rather than added by
   habit: the synchronous SQLite driver makes an in-process write queue unnecessary, while `BEGIN IMMEDIATE` is still
   required to serialise separate processes, and a test now proves that directly.
5. **Trying to break the design.** Weakening the transaction showed which tests can fail and which cannot, and led to
   the deterministic lock test in section 6.

The README's AI collaboration narrative covers how the implementation was directed and verified.
