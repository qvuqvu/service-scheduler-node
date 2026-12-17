import { createHash, randomUUID } from 'node:crypto';
import {
  allocate,
  findSlots,
  freeResources,
  type BayCandidate,
  type TechnicianCandidate,
  type UnavailableResource,
} from './domain/allocation.ts';
import { isOpenFor, localDate, localDay, openingWindow, toLocalIso } from './domain/calendar.ts';
import { MINUTE_MS, overlaps, timeRange, type TimeRange } from './domain/time.ts';
import { events, type Logger, type Metrics } from './observability.ts';
import { problems, type Problem } from './problems.ts';
import {
  isBusy,
  isOverlapViolation,
  type Appointment,
  type AppointmentStatus,
  type Dealership,
  type ServiceType,
  type Store,
} from './store.ts';

export interface SchedulingOptions {
  /** Notice needed before an appointment starts. */
  readonly minimumLeadTimeMinutes: number;
  /** How far ahead bookings are accepted. */
  readonly bookingHorizonDays: number;
  /** Grid for availability and suggestions. */
  readonly slotIntervalMinutes: number;
  /** Alternatives offered on a conflict, and how many days ahead to look for them. */
  readonly maxSuggestions: number;
  readonly suggestionSearchDays: number;
}

export const defaultSchedulingOptions: SchedulingOptions = {
  minimumLeadTimeMinutes: 30,
  bookingHorizonDays: 90,
  slotIntervalMinutes: 15,
  maxSuggestions: 3,
  suggestionSearchDays: 7,
};

export interface BookingCommand {
  readonly dealershipId: string;
  readonly customerId: string;
  readonly vehicleId: string;
  readonly serviceTypeId: string;
  readonly startUtc: number;
  readonly notes: string | null;
  readonly idempotencyKey: string | null;
}

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: Problem };

export interface Availability {
  readonly dealershipId: string;
  readonly serviceTypeId: string;
  readonly date: string;
  readonly timeZone: string;
  readonly isOpen: boolean;
  readonly isServiceSupported: boolean;
  readonly durationMinutes: number;
  readonly slots: readonly {
    readonly startTime: string;
    readonly endTime: string;
    readonly availableTechnicians: number;
    readonly availableServiceBays: number;
  }[];
}

/** A request that passed every check that does not depend on current availability. */
interface ValidatedBooking {
  readonly command: BookingCommand;
  readonly dealership: Dealership;
  readonly serviceType: ServiceType;
  readonly requested: TimeRange;
  readonly fingerprint: string;
  readonly now: number;
  readonly earliest: number;
  readonly latest: number;
}

type Attempt =
  | { readonly result: Result<{ appointment: Appointment; replayed: boolean }> }
  | {
      readonly unavailable: UnavailableResource;
      readonly technicians: TechnicianCandidate[];
      readonly bays: BayCandidate[];
    };

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = <T>(problem: Problem): Result<T> => ({ ok: false, problem });

export interface SchedulerDependencies {
  readonly store: Store;
  readonly now: () => number;
  readonly options: SchedulingOptions;
  readonly log: Logger;
  readonly metrics: Metrics;
}

/** The use cases: booking, availability, reading and cancelling appointments. */
export class Scheduler {
  private readonly store: Store;
  private readonly now: () => number;
  private readonly options: SchedulingOptions;
  private readonly log: Logger;
  private readonly metrics: Metrics;

  constructor(dependencies: SchedulerDependencies) {
    this.store = dependencies.store;
    this.now = dependencies.now;
    this.options = dependencies.options;
    this.log = dependencies.log;
    this.metrics = dependencies.metrics;
  }

  book(command: BookingCommand): Result<{ appointment: Appointment; replayed: boolean }> {
    const started = performance.now();
    let result: Result<{ appointment: Appointment; replayed: boolean }>;
    try {
      result = this.bookCore(command);
    } catch (error) {
      this.metrics.recordBooking('error', 'unhandled_exception', (performance.now() - started) / 1000);
      throw error;
    }

    const outcome = result.ok
      ? result.value.replayed ? 'replayed' : 'confirmed'
      : result.problem.status === 409 ? 'conflict' : result.problem.status === 503 ? 'busy' : 'rejected';
    this.metrics.recordBooking(outcome, result.ok ? 'none' : result.problem.code, (performance.now() - started) / 1000);
    if (!result.ok) {
      this.log({
        level: 'info',
        event: events.rejected,
        message: 'Booking rejected',
        reason: result.problem.code,
        dealershipId: command.dealershipId,
        serviceTypeId: command.serviceTypeId,
        startUtc: new Date(command.startUtc).toISOString(),
      });
    }
    return result;
  }

  availability(dealershipId: string, serviceTypeId: string, date: Temporal.PlainDate): Result<Availability> {
    const dealership = this.store.dealership(dealershipId);
    if (!dealership) {
      return fail(problems.notFound('dealership', dealershipId, 404));
    }
    const serviceType = this.store.serviceType(serviceTypeId);
    if (!serviceType) {
      return fail(problems.notFound('service type', serviceTypeId));
    }

    const technicians = this.store.qualifiedTechnicians(dealership.id, serviceType.requiredSkill);
    const bays = this.store.capableBays(dealership.id, serviceType.requiredBayCapability);
    const window = openingWindow(dealership, date);
    const isServiceSupported = technicians.length > 0 && bays.length > 0;
    const summary = {
      dealershipId: dealership.id,
      serviceTypeId: serviceType.id,
      date: date.toString(),
      timeZone: dealership.timeZone,
      isOpen: window !== undefined,
      isServiceSupported,
      durationMinutes: serviceType.durationMinutes,
    };
    if (!window || !isServiceSupported) {
      return ok({ ...summary, slots: [] });
    }

    const bookings = this.store.confirmedBookings(dealership.id, localDay(dealership, date));
    const now = this.now();
    const latest = now + this.bookingHorizonMs;
    const slots = findSlots(
      window,
      serviceType.durationMinutes * MINUTE_MS,
      this.options.slotIntervalMinutes * MINUTE_MS,
      now + this.leadTimeMs,
      technicians,
      bays,
      bookings,
    )
      .filter((slot) => slot.start <= latest)
      .map((slot) => {
        const free = freeResources(slot, technicians, bays, bookings);
        return {
          startTime: toLocalIso(dealership, slot.start),
          endTime: toLocalIso(dealership, slot.end),
          availableTechnicians: free.technicians.length,
          availableServiceBays: free.bays.length,
        };
      });
    return ok({ ...summary, slots });
  }

  get(id: string): Result<Appointment> {
    const appointment = this.store.appointment(id);
    return appointment ? ok(appointment) : fail(problems.notFound('appointment', id, 404));
  }

  /** A dealership's appointments on a local date, ordered by start time. */
  list(dealershipId: string, date: Temporal.PlainDate, status: AppointmentStatus | undefined): Result<Appointment[]> {
    const dealership = this.store.dealership(dealershipId);
    if (!dealership) {
      return fail(problems.notFound('dealership', dealershipId));
    }
    return ok(this.store.appointments(dealership.id, localDay(dealership, date), status));
  }

  /** Cancels an appointment so its technician and bay are bookable again. Cancelling twice is harmless. */
  cancel(id: string): Result<Appointment> {
    try {
      const appointment = this.store.appointment(id);
      if (!appointment) {
        return fail(problems.notFound('appointment', id, 404));
      }
      if (appointment.status === 'Cancelled') {
        return ok(appointment);
      }
      const now = this.now();
      if (appointment.startUtc <= now) {
        return fail(problems.appointmentAlreadyStarted(id));
      }

      this.store.cancelAppointment(id, now);
      this.metrics.recordCancellation();
      this.log({ level: 'info', event: events.cancelled, message: 'Appointment cancelled', appointmentId: id });
      return ok(this.store.appointment(id)!);
    } catch (error) {
      if (isBusy(error)) {
        return fail(problems.busy());
      }
      throw error;
    }
  }

  private get leadTimeMs(): number {
    return this.options.minimumLeadTimeMinutes * MINUTE_MS;
  }

  private get bookingHorizonMs(): number {
    return this.options.bookingHorizonDays * 24 * 60 * MINUTE_MS;
  }

  private bookCore(command: BookingCommand): Result<{ appointment: Appointment; replayed: boolean }> {
    const fingerprint = fingerprintOf(command);
    if (command.idempotencyKey !== null) {
      const previous = this.store.appointmentByIdempotencyKey(command.customerId, command.idempotencyKey);
      if (previous) {
        return this.replayOrReject(previous, command.idempotencyKey, fingerprint);
      }
    }

    const dealership = this.store.dealership(command.dealershipId);
    if (!dealership) {
      return fail(problems.notFound('dealership', command.dealershipId));
    }
    const serviceType = this.store.serviceType(command.serviceTypeId);
    if (!serviceType) {
      return fail(problems.notFound('service type', command.serviceTypeId));
    }
    if (!this.store.customerExists(command.customerId)) {
      return fail(problems.notFound('customer', command.customerId));
    }
    const vehicle = this.store.vehicle(command.vehicleId);
    if (!vehicle) {
      return fail(problems.notFound('vehicle', command.vehicleId));
    }
    if (vehicle.customerId !== command.customerId) {
      return fail(problems.vehicleNotOwnedByCustomer(vehicle.id, command.customerId));
    }

    const now = this.now();
    const earliest = now + this.leadTimeMs;
    const latest = now + this.bookingHorizonMs;
    if (command.startUtc < earliest) {
      return fail(problems.startTooSoon(dealership, earliest));
    }
    if (command.startUtc > latest) {
      return fail(problems.startTooFarAhead(dealership, latest));
    }

    const requested = timeRange(command.startUtc, command.startUtc + serviceType.durationMinutes * MINUTE_MS);
    if (!isOpenFor(dealership, requested)) {
      return fail(problems.outsideOpeningHours(dealership));
    }

    const booking = { command, dealership, serviceType, requested, fingerprint, now, earliest, latest };
    const attempt = this.allocateAndInsert(booking);
    if ('unavailable' in attempt) {
      // A read-only search, so it runs after the transaction has released the write lock.
      const suggestions = this.suggestStartTimes(booking, attempt.technicians, attempt.bays);
      return fail(problems.noAvailability(attempt.unavailable, suggestions));
    }
    return attempt.result;
  }

  /**
   * The critical section. It is synchronous, so nothing else in this process runs until it returns. BEGIN IMMEDIATE
   * takes SQLite's write lock before the first read, so writers in other processes wait their turn too: nothing this
   * reads can go stale before the insert.
   */
  private allocateAndInsert(booking: ValidatedBooking): Attempt {
    const { command, dealership, serviceType, requested, fingerprint, now } = booking;
    try {
      this.store.beginImmediate();

      if (command.idempotencyKey !== null) {
        // A retry with the same key may have committed in another process while this one waited for the lock.
        const committed = this.store.appointmentByIdempotencyKey(command.customerId, command.idempotencyKey);
        if (committed) {
          this.store.rollbackIfActive();
          return { result: this.replayOrReject(committed, command.idempotencyKey, fingerprint) };
        }
      }

      const technicians = this.store.qualifiedTechnicians(dealership.id, serviceType.requiredSkill);
      const bays = this.store.capableBays(dealership.id, serviceType.requiredBayCapability);
      if (technicians.length === 0 || bays.length === 0) {
        this.store.rollbackIfActive();
        const missing = technicians.length === 0 ? 'technician' : 'service_bay';
        return { result: fail(problems.serviceNotSupported(dealership, serviceType, missing)) };
      }

      if (this.store.vehicleBookings(command.vehicleId, requested).length > 0) {
        this.store.rollbackIfActive();
        return { result: fail(problems.vehicleAlreadyBooked(command.vehicleId)) };
      }

      const bookings = this.store.confirmedBookings(dealership.id, localDay(dealership, localDate(dealership, requested.start)));
      const allocation = allocate(requested, technicians, bays, bookings);
      if ('unavailable' in allocation) {
        this.store.rollbackIfActive();
        return { unavailable: allocation.unavailable, technicians, bays };
      }

      const id = randomUUID();
      this.store.insertAppointment({
        id,
        dealershipId: dealership.id,
        customerId: command.customerId,
        vehicleId: command.vehicleId,
        serviceTypeId: serviceType.id,
        technicianId: allocation.technicianId,
        serviceBayId: allocation.bayId,
        startUtc: requested.start,
        endUtc: requested.end,
        createdAtUtc: now,
        notes: command.notes,
        idempotencyKey: command.idempotencyKey,
        requestFingerprint: fingerprint,
      });
      this.store.commit();

      this.log({
        level: 'info',
        event: events.booked,
        message: 'Appointment booked',
        appointmentId: id,
        serviceType: serviceType.code,
        dealershipId: dealership.id,
        startUtc: new Date(requested.start).toISOString(),
        technicianId: allocation.technicianId,
        serviceBayId: allocation.bayId,
      });
      return { result: ok({ appointment: this.store.appointment(id)!, replayed: false }) };
    } catch (error) {
      this.store.rollbackIfActive();
      if (isOverlapViolation(error)) {
        // The backstop fired, so a writer outside this serialised section took the resources. That should never
        // happen: report it loudly, and let the client retry.
        this.log({
          level: 'error',
          event: events.overlapBlockedByDatabase,
          message: 'The database rejected an overlapping booking: a writer outside the serialised section took the resources first',
          dealershipId: dealership.id,
          startUtc: new Date(requested.start).toISOString(),
        });
        return { result: fail(problems.busy()) };
      }
      if (isBusy(error)) {
        return { result: fail(problems.busy()) };
      }
      throw error;
    }
  }

  private replayOrReject(previous: Appointment, key: string, fingerprint: string): Result<{ appointment: Appointment; replayed: boolean }> {
    if (previous.requestFingerprint !== fingerprint) {
      return fail(problems.idempotencyKeyReused(key));
    }
    this.log({
      level: 'info',
      event: events.idempotentReplay,
      message: 'Returned the existing appointment for a repeated request',
      appointmentId: previous.id,
    });
    return ok({ appointment: previous, replayed: true });
  }

  /**
   * The next start times, at or after the requested one, where the same service could be booked for the same vehicle:
   * a qualified technician and a capable bay are free, and the vehicle has no other appointment then.
   */
  private suggestStartTimes(booking: ValidatedBooking, technicians: TechnicianCandidate[], bays: BayCandidate[]): string[] {
    const { maxSuggestions, suggestionSearchDays, slotIntervalMinutes } = this.options;
    if (maxSuggestions === 0) {
      return [];
    }

    const { command, dealership, serviceType, requested, earliest, latest } = booking;
    const firstDay = localDate(dealership, requested.start);
    const lastDay = firstDay.add({ days: suggestionSearchDays - 1 });
    const searchWindow = timeRange(localDay(dealership, firstDay).start, localDay(dealership, lastDay).end);
    const bookings = this.store.confirmedBookings(dealership.id, searchWindow);
    const vehicleBookings = this.store.vehicleBookings(command.vehicleId, searchWindow);
    const notBefore = Math.max(requested.start, earliest);

    const suggestions: string[] = [];
    for (let day = firstDay; Temporal.PlainDate.compare(day, lastDay) <= 0; day = day.add({ days: 1 })) {
      const window = openingWindow(dealership, day);
      if (!window) {
        continue;
      }
      const dayBookings = bookings.filter((slot) => overlaps(slot.range, localDay(dealership, day)));
      const slots = findSlots(
        window,
        serviceType.durationMinutes * MINUTE_MS,
        slotIntervalMinutes * MINUTE_MS,
        notBefore,
        technicians,
        bays,
        dayBookings,
      );
      for (const slot of slots) {
        if (slot.start > latest || suggestions.length === maxSuggestions) {
          return suggestions;
        }
        if (!vehicleBookings.some((vehicleBooking) => overlaps(vehicleBooking, slot))) {
          suggestions.push(toLocalIso(dealership, slot.start));
        }
      }
    }
    return suggestions;
  }
}

/**
 * Stable hash of the booking intent. A retry with the same idempotency key must carry the same fingerprint;
 * otherwise the key is being reused for a different booking, and the request is rejected.
 */
function fingerprintOf(command: BookingCommand): string {
  const canonical = [
    command.dealershipId,
    command.customerId,
    command.vehicleId,
    command.serviceTypeId,
    command.startUtc,
    command.notes ?? '',
  ].join('|');
  return createHash('sha256').update(canonical).digest('hex');
}
