import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { toLocalIso } from './domain/calendar.ts';
import { MINUTE_MS } from './domain/time.ts';
import { jsonLogger, Metrics, type Logger } from './observability.ts';
import { problems, type Problem } from './problems.ts';
import { Scheduler, type BookingCommand, type Result } from './scheduler.ts';
import { Store, type Appointment, type AppointmentStatus } from './store.ts';

export interface AppOptions {
  /** SQLite file. It is created with the schema and the sample data on first use. */
  readonly dbPath: string;
  /** The clock; tests pass a fixed one. */
  readonly now?: () => number;
  readonly log?: Logger;
  readonly busyTimeoutMs?: number;
}

export interface App {
  readonly server: Server;
  readonly store: Store;
  close(): Promise<void>;
}

interface Reply {
  readonly status: number;
  readonly body?: unknown;
  readonly text?: string;
  readonly problem?: Problem;
  readonly headers?: Record<string, string>;
}

interface RequestContext {
  readonly request: IncomingMessage;
  readonly url: URL;
  readonly params: readonly string[];
}

type Handler = (context: RequestContext) => Reply | Promise<Reply>;

const ID = '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})';
const UUID = new RegExp(`^${ID}$`);
/** ISO 8601 date and time with an explicit offset: "09:00" alone is ambiguous, so the API never guesses a time zone. */
const ISO_WITH_OFFSET = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]{1,9})?)?(Z|[+-][0-9]{2}:[0-9]{2})$/;
const ISO_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_NOTES_LENGTH = 500;

export function createApp(options: AppOptions): App {
  const store = new Store(options.dbPath, options.busyTimeoutMs);
  const traces = new AsyncLocalStorage<string>();
  const writeLog = options.log ?? jsonLogger;
  // Everything logged while a request is handled carries its trace id, the business events included.
  const log: Logger = (entry) => {
    const traceId = traces.getStore();
    writeLog(traceId === undefined ? entry : { ...entry, traceId });
  };
  const logError = (error: unknown) =>
    log({ level: 'error', message: 'Unhandled exception', error: error instanceof Error ? error.stack : String(error) });
  const metrics = new Metrics();
  const scheduler = new Scheduler({ store, now: options.now ?? Date.now, log, metrics });

  const routes: [method: string, path: RegExp, handler: Handler][] = [
    ['POST', /^\/api\/v1\/appointments$/, ({ request }) => book(request)],
    ['GET', /^\/api\/v1\/appointments$/, ({ url }) => list(url)],
    ['GET', new RegExp(`^/api/v1/appointments/${ID}$`), ({ params }) => appointmentReply(scheduler.get(id(params)))],
    ['POST', new RegExp(`^/api/v1/appointments/${ID}/cancel$`), ({ params }) => appointmentReply(scheduler.cancel(id(params)))],
    ['GET', /^\/api\/v1\/dealerships$/, () => ok(store.dealerships())],
    ['GET', new RegExp(`^/api/v1/dealerships/${ID}/availability$`), ({ params, url }) => availability(id(params), url)],
    ['GET', new RegExp(`^/api/v1/dealerships/${ID}/technicians$`), ({ params }) => ofDealership(id(params), (dealershipId) => store.technicians(dealershipId))],
    ['GET', new RegExp(`^/api/v1/dealerships/${ID}/service-bays$`), ({ params }) => ofDealership(id(params), (dealershipId) => store.serviceBays(dealershipId))],
    ['GET', /^\/api\/v1\/service-types$/, () => ok(store.serviceTypes())],
    ['GET', /^\/api\/v1\/customers$/, () => ok(store.customers())],
    ['GET', /^\/health\/live$/, () => ({ status: 200, text: 'Healthy', headers: { 'Content-Type': 'text/plain; charset=utf-8' } })],
    ['GET', /^\/metrics$/, () => ({ status: 200, text: metrics.render(), headers: { 'Content-Type': 'text/plain; version=0.0.4' } })],
  ];

  async function book(request: IncomingMessage): Promise<Reply> {
    const body = await readJson(request);
    if ('error' in body) {
      return invalid({ body: [body.error] });
    }
    const parsed = parseBooking(body.value, header(request, 'idempotency-key'));
    if ('errors' in parsed) {
      return invalid(parsed.errors);
    }

    const result = scheduler.book(parsed.command);
    if (!result.ok) {
      return { status: result.problem.status, problem: result.problem };
    }
    const { appointment, replayed } = result.value;
    return {
      status: 201,
      body: toResponse(appointment),
      headers: {
        Location: `/api/v1/appointments/${appointment.id}`,
        ...(replayed ? { 'Idempotent-Replayed': 'true' } : {}),
      },
    };
  }

  function list(url: URL): Reply {
    const errors: Record<string, string[]> = {};
    const dealershipId = requiredId(url, 'dealershipId', errors);
    const date = requiredDate(url, errors);
    const status = url.searchParams.get('status') ?? undefined;
    if (status !== undefined && status !== 'Confirmed' && status !== 'Cancelled') {
      errors['status'] = ['status must be Confirmed or Cancelled.'];
    }
    if (!date || Object.keys(errors).length > 0) {
      return invalid(errors);
    }

    const result = scheduler.list(dealershipId, date, status as AppointmentStatus | undefined);
    return result.ok ? ok(result.value.map(toResponse)) : { status: result.problem.status, problem: result.problem };
  }

  function availability(dealershipId: string, url: URL): Reply {
    const errors: Record<string, string[]> = {};
    const serviceTypeId = requiredId(url, 'serviceTypeId', errors);
    const date = requiredDate(url, errors);
    if (!date || Object.keys(errors).length > 0) {
      return invalid(errors);
    }

    const result = scheduler.availability(dealershipId, serviceTypeId, date);
    return result.ok ? ok(result.value) : { status: result.problem.status, problem: result.problem };
  }

  function ofDealership(dealershipId: string, load: (dealershipId: string) => unknown): Reply {
    return store.dealership(dealershipId)
      ? ok(load(dealershipId))
      : { status: 404, problem: problems.notFound('dealership', dealershipId, 404) };
  }

  async function handle(request: IncomingMessage, response: ServerResponse, traceId: string): Promise<void> {
    const started = performance.now();
    // A request target such as "//host:99999/x" is not a valid URL. URL.parse returns null for it instead of throwing.
    const url = URL.parse(request.url ?? '/', 'http://localhost');
    let reply: Reply;
    try {
      reply = url ? await route(request, url) : invalid({ path: ['The request target must be a path.'] });
    } catch (error) {
      logError(error);
      reply = {
        status: 500,
        problem: { status: 500, code: 'internal_error', title: 'Something went wrong', detail: 'Quote the traceId when you report this.' },
      };
    }

    write(response, reply, traceId);
    const path = url?.pathname ?? request.url;
    if (!path?.startsWith('/health/') && path !== '/metrics') {
      log({
        level: reply.status >= 500 ? 'error' : 'info',
        message: 'HTTP request',
        method: request.method,
        path,
        status: reply.status,
        durationMs: Math.round((performance.now() - started) * 10) / 10,
      });
    }
  }

  function route(request: IncomingMessage, url: URL): Reply | Promise<Reply> {
    const allowed: string[] = [];
    for (const [method, path, handler] of routes) {
      const match = path.exec(url.pathname);
      if (match && method === request.method) {
        return handler({ request, url, params: match.slice(1) });
      }
      if (match) {
        allowed.push(method);
      }
    }
    return allowed.length > 0
      ? {
          status: 405,
          headers: { Allow: allowed.join(', ') },
          problem: { status: 405, code: 'method_not_allowed', title: 'Method not allowed', detail: `Use ${allowed.join(' or ')}.` },
        }
      : { status: 404, problem: { status: 404, code: 'not_found', title: 'Not found', detail: `No route for ${url.pathname}.` } };
  }

  const server = createServer((request, response) => {
    const traceId = traceIdOf(request);
    traces.run(traceId, () => {
      // The last line of defence: whatever throws, the process keeps serving other requests.
      handle(request, response, traceId).catch((error: unknown) => {
        logError(error);
        response.destroy();
      });
    });
  });

  return {
    server,
    store,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          store.close();
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}

function ok(body: unknown): Reply {
  return { status: 200, body };
}

function invalid(errors: Record<string, string[]>): Reply {
  return {
    status: 400,
    problem: { status: 400, code: 'invalid_request', title: 'The request is invalid', detail: 'See errors for what to fix.', extensions: { errors } },
  };
}

function appointmentReply(result: Result<Appointment>): Reply {
  return result.ok ? ok(toResponse(result.value)) : { status: result.problem.status, problem: result.problem };
}

function id(params: readonly string[]): string {
  return (params[0] ?? '').toLowerCase();
}

function requiredId(url: URL, name: string, errors: Record<string, string[]>): string {
  const value = url.searchParams.get(name) ?? '';
  if (!UUID.test(value)) {
    errors[name] = [`${name} is required and must be a UUID.`];
  }
  return value.toLowerCase();
}

function requiredDate(url: URL, errors: Record<string, string[]>): Temporal.PlainDate | undefined {
  const value = url.searchParams.get('date') ?? '';
  try {
    if (ISO_DATE.test(value)) {
      return Temporal.PlainDate.from(value);
    }
  } catch {
    // An impossible date such as 2026-02-30: reported below.
  }
  errors['date'] = ['date is required, as YYYY-MM-DD.'];
  return undefined;
}

/** RFC 9457 problem details, with the trace id so a support ticket leads straight to the logs. */
function write(response: ServerResponse, reply: Reply, traceId: string): void {
  const headers: Record<string, string> = { 'X-Trace-Id': traceId, ...reply.headers };
  if (reply.problem) {
    const { status, code, title, detail, extensions } = reply.problem;
    if (status === 503) {
      headers['Retry-After'] = '1';
    }
    response.writeHead(status, { ...headers, 'Content-Type': 'application/problem+json' });
    response.end(JSON.stringify({ title, status, detail, code, ...extensions, traceId }));
  } else if (reply.text !== undefined) {
    response.writeHead(reply.status, headers);
    response.end(reply.text);
  } else {
    response.writeHead(reply.status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(reply.body));
  }
}

function toResponse(appointment: Appointment) {
  const { dealership, vehicle } = appointment;
  return {
    id: appointment.id,
    status: appointment.status,
    startTime: toLocalIso(dealership, appointment.startUtc),
    endTime: toLocalIso(dealership, appointment.endUtc),
    durationMinutes: (appointment.endUtc - appointment.startUtc) / MINUTE_MS,
    dealership: { id: dealership.id, name: dealership.name, timeZone: dealership.timeZone },
    customer: appointment.customer,
    vehicle: { id: vehicle.id, vin: vehicle.vin, make: vehicle.make, model: vehicle.model, year: vehicle.year },
    serviceType: appointment.serviceType,
    technician: appointment.technician,
    serviceBay: appointment.serviceBay,
    notes: appointment.notes,
    createdAt: new Date(appointment.createdAtUtc).toISOString(),
    cancelledAt: appointment.cancelledAtUtc === null ? null : new Date(appointment.cancelledAtUtc).toISOString(),
  };
}

function parseBooking(
  body: unknown,
  idempotencyKey: string | undefined,
): { command: BookingCommand } | { errors: Record<string, string[]> } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { errors: { body: ['The body must be a JSON object.'] } };
  }

  const fields = body as Record<string, unknown>;
  const errors: Record<string, string[]> = {};
  const requiredField = (name: string): string => {
    const value = fields[name];
    if (typeof value === 'string' && UUID.test(value)) {
      return value.toLowerCase();
    }
    errors[name] = [`${name} is required and must be a UUID.`];
    return '';
  };

  const dealershipId = requiredField('dealershipId');
  const customerId = requiredField('customerId');
  const vehicleId = requiredField('vehicleId');
  const serviceTypeId = requiredField('serviceTypeId');

  let startUtc = 0;
  const startTime = fields['startTime'];
  try {
    if (typeof startTime !== 'string' || !ISO_WITH_OFFSET.test(startTime)) {
      throw new RangeError('Not an ISO 8601 date and time with an offset.');
    }
    startUtc = Temporal.Instant.from(startTime).epochMilliseconds;
  } catch {
    errors['startTime'] = ['startTime must be an ISO 8601 date and time with an explicit UTC offset, for example 2026-12-21T09:00:00+07:00.'];
  }

  const notes = fields['notes'];
  if (notes !== undefined && notes !== null && (typeof notes !== 'string' || notes.length > MAX_NOTES_LENGTH)) {
    errors['notes'] = [`notes must be text of at most ${MAX_NOTES_LENGTH} characters.`];
  }

  if (idempotencyKey !== undefined && !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) {
    errors['Idempotency-Key'] = ['The Idempotency-Key header must be 1 to 128 visible ASCII characters.'];
  }

  if (Object.keys(errors).length > 0) {
    return { errors };
  }
  return {
    command: {
      dealershipId,
      customerId,
      vehicleId,
      serviceTypeId,
      startUtc,
      notes: typeof notes === 'string' && notes.trim() !== '' ? notes.trim() : null,
      idempotencyKey: idempotencyKey ?? null,
    },
  };
}

/** Reads the whole body, keeping at most MAX_BODY_BYTES, so an oversized request still gets a response. */
async function readJson(request: IncomingMessage): Promise<{ value: unknown } | { error: string }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) {
      chunks.push(chunk);
    }
  }
  if (size > MAX_BODY_BYTES) {
    return { error: `The body must be at most ${MAX_BODY_BYTES} bytes.` };
  }
  try {
    return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown };
  } catch {
    return { error: 'The body must be valid JSON.' };
  }
}

function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value.join(', ') : value;
}

/** Continues the caller's W3C trace when there is one, so a request can be followed across services. */
function traceIdOf(request: IncomingMessage): string {
  const match = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(header(request, 'traceparent') ?? '');
  return match?.[1] ?? randomBytes(16).toString('hex');
}
