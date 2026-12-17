import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import type { BayCandidate, BookedSlot, TechnicianCandidate } from './domain/allocation.ts';
import type { DealershipCalendar } from './domain/calendar.ts';
import { MAX_APPOINTMENT_MS, type TimeRange } from './domain/time.ts';
import { addSampleData } from './seed.ts';

export interface Dealership extends DealershipCalendar {
  readonly id: string;
  readonly name: string;
}

export interface ServiceType {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly durationMinutes: number;
  readonly requiredSkill: string;
  readonly requiredBayCapability: string;
}

export interface Vehicle {
  readonly id: string;
  readonly customerId: string;
  readonly vin: string;
  readonly make: string;
  readonly model: string;
  readonly year: number;
}

export type AppointmentStatus = 'Confirmed' | 'Cancelled';

export interface Appointment {
  readonly id: string;
  readonly status: AppointmentStatus;
  readonly startUtc: number;
  readonly endUtc: number;
  readonly createdAtUtc: number;
  readonly cancelledAtUtc: number | null;
  readonly notes: string | null;
  readonly requestFingerprint: string | null;
  readonly dealership: Dealership;
  readonly customer: { readonly id: string; readonly fullName: string };
  readonly vehicle: Vehicle;
  readonly serviceType: { readonly id: string; readonly code: string; readonly name: string };
  readonly technician: { readonly id: string; readonly name: string };
  readonly serviceBay: { readonly id: string; readonly name: string };
}

export interface NewAppointment {
  readonly id: string;
  readonly dealershipId: string;
  readonly customerId: string;
  readonly vehicleId: string;
  readonly serviceTypeId: string;
  readonly technicianId: string;
  readonly serviceBayId: string;
  readonly startUtc: number;
  readonly endUtc: number;
  readonly createdAtUtc: number;
  readonly notes: string | null;
  readonly idempotencyKey: string | null;
  readonly requestFingerprint: string;
}

/**
 * An appointment overlaps the window when it starts before the window ends and ends after it starts. No appointment
 * is longer than MAX_APPOINTMENT_MS (a CHECK constraint), so it must also start after window start minus that bound:
 * the (x, start_utc) indexes then scan about one day of rows, however long the history grows.
 */
const overlapping = (alias: string) =>
  `${alias}start_utc > :windowStart - ${MAX_APPOINTMENT_MS} AND ${alias}start_utc < :windowEnd AND :windowStart < ${alias}end_utc`;

/** The trigger body, once per resource: no confirmed appointment may overlap another for the same resource. */
const overlapGuard = (column: string, resource: string) => `
    SELECT RAISE(ABORT, 'APPOINTMENT_OVERLAP: ${resource} is already booked for an overlapping time')
    WHERE EXISTS (
      SELECT 1 FROM appointments AS a
      WHERE a.${column} = NEW.${column} AND a.id <> NEW.id AND a.status = 'Confirmed'
        AND a.start_utc > NEW.start_utc - ${MAX_APPOINTMENT_MS} AND a.start_utc < NEW.end_utc AND NEW.start_utc < a.end_utc);`;

const overlapGuards = [
  overlapGuard('technician_id', 'technician'),
  overlapGuard('service_bay_id', 'service bay'),
  overlapGuard('vehicle_id', 'vehicle'),
].join('');

const SCHEMA = `
  CREATE TABLE dealerships (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    time_zone TEXT NOT NULL,
    open_days TEXT NOT NULL,
    opens TEXT NOT NULL,
    closes TEXT NOT NULL
  );
  CREATE TABLE service_types (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    duration_minutes INTEGER NOT NULL CHECK (duration_minutes BETWEEN 1 AND 1440),
    required_skill TEXT NOT NULL,
    required_bay_capability TEXT NOT NULL
  );
  CREATE TABLE technicians (
    id TEXT PRIMARY KEY,
    dealership_id TEXT NOT NULL REFERENCES dealerships (id),
    name TEXT NOT NULL,
    skills TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE service_bays (
    id TEXT PRIMARY KEY,
    dealership_id TEXT NOT NULL REFERENCES dealerships (id),
    name TEXT NOT NULL,
    capabilities TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE customers (
    id TEXT PRIMARY KEY,
    full_name TEXT NOT NULL,
    email TEXT NOT NULL
  );
  CREATE TABLE vehicles (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers (id),
    vin TEXT NOT NULL UNIQUE,
    make TEXT NOT NULL,
    model TEXT NOT NULL,
    year INTEGER NOT NULL
  );
  CREATE TABLE appointments (
    id TEXT PRIMARY KEY,
    dealership_id TEXT NOT NULL REFERENCES dealerships (id),
    customer_id TEXT NOT NULL REFERENCES customers (id),
    vehicle_id TEXT NOT NULL REFERENCES vehicles (id),
    service_type_id TEXT NOT NULL REFERENCES service_types (id),
    technician_id TEXT NOT NULL REFERENCES technicians (id),
    service_bay_id TEXT NOT NULL REFERENCES service_bays (id),
    start_utc INTEGER NOT NULL,
    end_utc INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('Confirmed', 'Cancelled')),
    created_at_utc INTEGER NOT NULL,
    cancelled_at_utc INTEGER,
    notes TEXT,
    idempotency_key TEXT,
    request_fingerprint TEXT,
    CONSTRAINT ck_appointments_interval CHECK (end_utc > start_utc AND end_utc - start_utc <= ${MAX_APPOINTMENT_MS})
  );
  CREATE INDEX ix_appointments_dealership_start ON appointments (dealership_id, start_utc);
  CREATE INDEX ix_appointments_technician_start ON appointments (technician_id, start_utc);
  CREATE INDEX ix_appointments_bay_start ON appointments (service_bay_id, start_utc);
  CREATE INDEX ix_appointments_vehicle_start ON appointments (vehicle_id, start_utc);
  CREATE INDEX ix_appointments_customer ON appointments (customer_id);
  CREATE UNIQUE INDEX ux_appointments_idempotency_key ON appointments (customer_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

  -- The database-level backstop for the invariant, whoever writes: intervals are half-open, so back-to-back is fine.
  CREATE TRIGGER tr_appointments_prevent_overlap_insert
  BEFORE INSERT ON appointments FOR EACH ROW WHEN NEW.status = 'Confirmed'
  BEGIN${overlapGuards}
  END;
  CREATE TRIGGER tr_appointments_prevent_overlap_update
  BEFORE UPDATE OF status, start_utc, end_utc, technician_id, service_bay_id, vehicle_id ON appointments
  FOR EACH ROW WHEN NEW.status = 'Confirmed'
  BEGIN${overlapGuards}
  END;`;

const SCHEMA_VERSION = 1;

const APPOINTMENT_SELECT = `
  SELECT a.id, a.status, a.start_utc, a.end_utc, a.created_at_utc, a.cancelled_at_utc, a.notes, a.request_fingerprint,
         d.id AS d_id, d.name AS d_name, d.time_zone AS d_time_zone, d.open_days AS d_open_days,
         d.opens AS d_opens, d.closes AS d_closes,
         c.id AS c_id, c.full_name AS c_full_name,
         v.id AS v_id, v.customer_id AS v_customer_id, v.vin AS v_vin, v.make AS v_make, v.model AS v_model, v.year AS v_year,
         s.id AS s_id, s.code AS s_code, s.name AS s_name,
         t.id AS t_id, t.name AS t_name,
         b.id AS b_id, b.name AS b_name
  FROM appointments AS a
  JOIN dealerships AS d ON d.id = a.dealership_id
  JOIN customers AS c ON c.id = a.customer_id
  JOIN vehicles AS v ON v.id = a.vehicle_id
  JOIN service_types AS s ON s.id = a.service_type_id
  JOIN technicians AS t ON t.id = a.technician_id
  JOIN service_bays AS b ON b.id = a.service_bay_id`;

type Row = Record<string, SQLOutputValue>;

export interface StoreOptions {
  /** Load the sample data into an empty database. */
  readonly seed?: boolean;
  /** How long a writer waits for another process to release the write lock before giving up. */
  readonly busyTimeoutMs?: number;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string, options: StoreOptions = {}) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path, { timeout: options.busyTimeoutMs ?? 5000 });
    this.db.exec('PRAGMA journal_mode = WAL');
    this.migrate(options.seed ?? true);
  }

  close(): void {
    this.db.close();
  }

  /** BEGIN IMMEDIATE takes the write lock before the first read, so what the booking reads cannot go stale. */
  beginImmediate(): void {
    this.db.exec('BEGIN IMMEDIATE');
  }

  commit(): void {
    this.db.exec('COMMIT');
  }

  rollbackIfActive(): void {
    if (this.db.isTransaction) {
      this.db.exec('ROLLBACK');
    }
  }

  isReady(): boolean {
    try {
      return this.db.prepare('SELECT 1 AS ok').get()?.['ok'] === 1;
    } catch {
      return false;
    }
  }

  dealership(id: string): Dealership | undefined {
    const row = this.db.prepare('SELECT * FROM dealerships WHERE id = ?').get(id);
    return row && toDealership(row);
  }

  dealerships(): Dealership[] {
    return this.db.prepare('SELECT * FROM dealerships ORDER BY name').all().map((row) => toDealership(row));
  }

  serviceType(id: string): ServiceType | undefined {
    const row = this.db.prepare('SELECT * FROM service_types WHERE id = ?').get(id);
    return row && toServiceType(row);
  }

  serviceTypes(): ServiceType[] {
    return this.db.prepare('SELECT * FROM service_types ORDER BY code').all().map(toServiceType);
  }

  customerExists(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM customers WHERE id = ?').get(id) !== undefined;
  }

  customers(): { id: string; fullName: string; email: string; vehicles: Vehicle[] }[] {
    const vehicles = this.db.prepare('SELECT * FROM vehicles ORDER BY vin').all().map((row) => toVehicle(row));
    return this.db.prepare('SELECT * FROM customers ORDER BY full_name').all().map((row) => ({
      id: text(row, 'id'),
      fullName: text(row, 'full_name'),
      email: text(row, 'email'),
      vehicles: vehicles.filter((vehicle) => vehicle.customerId === row['id']),
    }));
  }

  vehicle(id: string): Vehicle | undefined {
    const row = this.db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id);
    return row && toVehicle(row);
  }

  technicians(dealershipId: string): { id: string; name: string; skills: string[]; isActive: boolean }[] {
    return this.db.prepare('SELECT * FROM technicians WHERE dealership_id = ? ORDER BY name').all(dealershipId).map((row) => ({
      id: text(row, 'id'),
      name: text(row, 'name'),
      skills: JSON.parse(text(row, 'skills')) as string[],
      isActive: row['is_active'] === 1,
    }));
  }

  serviceBays(dealershipId: string): { id: string; name: string; capabilities: string[]; isActive: boolean }[] {
    return this.db.prepare('SELECT * FROM service_bays WHERE dealership_id = ? ORDER BY name').all(dealershipId).map((row) => ({
      id: text(row, 'id'),
      name: text(row, 'name'),
      capabilities: JSON.parse(text(row, 'capabilities')) as string[],
      isActive: row['is_active'] === 1,
    }));
  }

  qualifiedTechnicians(dealershipId: string, skill: string): TechnicianCandidate[] {
    return this.db
      .prepare(`
        SELECT id, json_array_length(skills) AS skill_count FROM technicians
        WHERE dealership_id = :dealershipId AND is_active = 1
          AND EXISTS (SELECT 1 FROM json_each(technicians.skills) WHERE value = :skill)`)
      .all({ dealershipId, skill })
      .map((row) => ({ id: text(row, 'id'), skillCount: int(row, 'skill_count') }));
  }

  capableBays(dealershipId: string, capability: string): BayCandidate[] {
    return this.db
      .prepare(`
        SELECT id, json_array_length(capabilities) AS capability_count FROM service_bays
        WHERE dealership_id = :dealershipId AND is_active = 1
          AND EXISTS (SELECT 1 FROM json_each(service_bays.capabilities) WHERE value = :capability)`)
      .all({ dealershipId, capability })
      .map((row) => ({ id: text(row, 'id'), capabilityCount: int(row, 'capability_count') }));
  }

  /** Confirmed appointments at the dealership that overlap the window. */
  confirmedBookings(dealershipId: string, window: TimeRange): BookedSlot[] {
    return this.db
      .prepare(`
        SELECT technician_id, service_bay_id, start_utc, end_utc FROM appointments
        WHERE dealership_id = :dealershipId AND status = 'Confirmed' AND ${overlapping('')}`)
      .all({ dealershipId, windowStart: window.start, windowEnd: window.end })
      .map((row) => ({
        technicianId: text(row, 'technician_id'),
        bayId: text(row, 'service_bay_id'),
        range: { start: int(row, 'start_utc'), end: int(row, 'end_utc') },
      }));
  }

  /** The vehicle's confirmed appointments that overlap the window, at any dealership. */
  vehicleBookings(vehicleId: string, window: TimeRange): TimeRange[] {
    return this.db
      .prepare(`
        SELECT start_utc, end_utc FROM appointments
        WHERE vehicle_id = :vehicleId AND status = 'Confirmed' AND ${overlapping('')}`)
      .all({ vehicleId, windowStart: window.start, windowEnd: window.end })
      .map((row) => ({ start: int(row, 'start_utc'), end: int(row, 'end_utc') }));
  }

  appointment(id: string): Appointment | undefined {
    const row = this.db.prepare(`${APPOINTMENT_SELECT} WHERE a.id = ?`).get(id);
    return row && toAppointment(row);
  }

  appointmentByIdempotencyKey(customerId: string, key: string): Appointment | undefined {
    const row = this.db.prepare(`${APPOINTMENT_SELECT} WHERE a.customer_id = ? AND a.idempotency_key = ?`).get(customerId, key);
    return row && toAppointment(row);
  }

  /** A dealership's appointments overlapping the window, in start order, capped at 500. */
  appointments(dealershipId: string, window: TimeRange, status: AppointmentStatus | undefined): Appointment[] {
    return this.db
      .prepare(`
        ${APPOINTMENT_SELECT}
        WHERE a.dealership_id = :dealershipId AND (:status IS NULL OR a.status = :status) AND ${overlapping('a.')}
        ORDER BY a.start_utc, a.id LIMIT 500`)
      .all({ dealershipId, status: status ?? null, windowStart: window.start, windowEnd: window.end })
      .map(toAppointment);
  }

  insertAppointment(appointment: NewAppointment): void {
    this.db
      .prepare(`
        INSERT INTO appointments (id, dealership_id, customer_id, vehicle_id, service_type_id, technician_id, service_bay_id,
          start_utc, end_utc, status, created_at_utc, notes, idempotency_key, request_fingerprint)
        VALUES (:id, :dealershipId, :customerId, :vehicleId, :serviceTypeId, :technicianId, :serviceBayId,
          :startUtc, :endUtc, 'Confirmed', :createdAtUtc, :notes, :idempotencyKey, :requestFingerprint)`)
      .run({ ...appointment });
  }

  /** Cancels a confirmed appointment. Cancelling one that is already cancelled changes nothing. */
  cancelAppointment(id: string, now: number): void {
    this.db
      .prepare(`UPDATE appointments SET status = 'Cancelled', cancelled_at_utc = :now WHERE id = :id AND status = 'Confirmed'`)
      .run({ id, now });
  }

  private migrate(seed: boolean): void {
    this.beginImmediate();
    try {
      if (this.db.prepare('PRAGMA user_version').get()?.['user_version'] === 0) {
        this.db.exec(SCHEMA);
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
      if (seed && this.db.prepare('SELECT COUNT(*) AS n FROM dealerships').get()?.['n'] === 0) {
        addSampleData(this.db);
      }
      this.commit();
    } catch (error) {
      this.rollbackIfActive();
      throw error;
    }
  }
}

/** SQLite result codes, from https://www.sqlite.org/rescode.html. */
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CONSTRAINT_TRIGGER = 1811;

/** Another process held the write lock for longer than the busy timeout. */
export function isBusy(error: unknown): boolean {
  const code = sqliteErrorCode(error);
  return code !== undefined && ((code & 0xff) === SQLITE_BUSY || (code & 0xff) === SQLITE_LOCKED);
}

/** The overlap trigger rejected a write. */
export function isOverlapViolation(error: unknown): boolean {
  return sqliteErrorCode(error) === SQLITE_CONSTRAINT_TRIGGER
    && error instanceof Error && error.message.startsWith('APPOINTMENT_OVERLAP');
}

function sqliteErrorCode(error: unknown): number | undefined {
  return error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' ? error.errcode : undefined;
}

function text(row: Row, column: string): string {
  return String(row[column]);
}

function int(row: Row, column: string): number {
  return Number(row[column]);
}

function toDealership(row: Row, prefix = ''): Dealership {
  return {
    id: text(row, `${prefix}id`),
    name: text(row, `${prefix}name`),
    timeZone: text(row, `${prefix}time_zone`),
    openingHours: {
      days: JSON.parse(text(row, `${prefix}open_days`)) as number[],
      opens: text(row, `${prefix}opens`),
      closes: text(row, `${prefix}closes`),
    },
  };
}

function toServiceType(row: Row): ServiceType {
  return {
    id: text(row, 'id'),
    code: text(row, 'code'),
    name: text(row, 'name'),
    durationMinutes: int(row, 'duration_minutes'),
    requiredSkill: text(row, 'required_skill'),
    requiredBayCapability: text(row, 'required_bay_capability'),
  };
}

function toVehicle(row: Row, prefix = ''): Vehicle {
  return {
    id: text(row, `${prefix}id`),
    customerId: text(row, `${prefix}customer_id`),
    vin: text(row, `${prefix}vin`),
    make: text(row, `${prefix}make`),
    model: text(row, `${prefix}model`),
    year: int(row, `${prefix}year`),
  };
}

function toAppointment(row: Row): Appointment {
  return {
    id: text(row, 'id'),
    status: text(row, 'status') as AppointmentStatus,
    startUtc: int(row, 'start_utc'),
    endUtc: int(row, 'end_utc'),
    createdAtUtc: int(row, 'created_at_utc'),
    cancelledAtUtc: row['cancelled_at_utc'] === null ? null : int(row, 'cancelled_at_utc'),
    notes: row['notes'] === null ? null : text(row, 'notes'),
    requestFingerprint: row['request_fingerprint'] === null ? null : text(row, 'request_fingerprint'),
    dealership: toDealership(row, 'd_'),
    customer: { id: text(row, 'c_id'), fullName: text(row, 'c_full_name') },
    vehicle: toVehicle(row, 'v_'),
    serviceType: { id: text(row, 's_id'), code: text(row, 's_code'), name: text(row, 's_name') },
    technician: { id: text(row, 't_id'), name: text(row, 't_name') },
    serviceBay: { id: text(row, 'b_id'), name: text(row, 'b_name') },
  };
}
