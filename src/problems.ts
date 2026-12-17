import { toLocalIso } from './domain/calendar.ts';
import type { UnavailableResource } from './domain/allocation.ts';
import type { Dealership, ServiceType } from './store.ts';

/**
 * A business outcome that is not a success, rendered as an RFC 9457 problem. `code` is the stable identifier clients
 * branch on; the title and detail are for humans.
 */
export interface Problem {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail: string;
  readonly extensions?: Record<string, unknown>;
}

const WEEKDAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export const problems = {
  notFound: (kind: string, id: string, status = 422): Problem => ({
    status,
    code: `${kind.replace(/ /g, '_')}_not_found`,
    title: `${kind[0]?.toUpperCase()}${kind.slice(1)} not found`,
    detail: `No ${kind} exists with id '${id}'.`,
  }),

  vehicleNotOwnedByCustomer: (vehicleId: string, customerId: string): Problem => ({
    status: 422,
    code: 'vehicle_not_owned_by_customer',
    title: 'Vehicle does not belong to the customer',
    detail: `Vehicle '${vehicleId}' is not registered to customer '${customerId}'.`,
  }),

  startTooSoon: (dealership: Dealership, earliest: number): Problem => ({
    status: 422,
    code: 'start_too_soon',
    title: 'Start time is too soon',
    detail: `Appointments must start at or after ${toLocalIso(dealership, earliest)}.`,
    extensions: { earliestStartTime: toLocalIso(dealership, earliest) },
  }),

  startTooFarAhead: (dealership: Dealership, latest: number): Problem => ({
    status: 422,
    code: 'start_too_far_ahead',
    title: 'Start time is too far ahead',
    detail: `Appointments can be booked up to ${toLocalIso(dealership, latest)}.`,
    extensions: { latestStartTime: toLocalIso(dealership, latest) },
  }),

  outsideOpeningHours: (dealership: Dealership): Problem => {
    const { days, opens, closes } = dealership.openingHours;
    return {
      status: 422,
      code: 'outside_opening_hours',
      title: 'Outside opening hours',
      detail: `${dealership.name} is open ${days.map((day) => WEEKDAYS[day]).join(', ')}, ${opens}-${closes} `
        + `(${dealership.timeZone}). The whole service must fit inside those hours.`,
      extensions: { openingHours: dealership.openingHours },
    };
  },

  serviceNotSupported: (dealership: Dealership, serviceType: ServiceType, missing: 'technician' | 'service_bay'): Problem => ({
    status: 422,
    code: 'service_not_supported',
    title: 'Service not offered at this dealership',
    detail: `${dealership.name} has no active ${missing.replace('_', ' ')} for ${serviceType.name} `
      + `(needs skill '${serviceType.requiredSkill}' and bay capability '${serviceType.requiredBayCapability}').`,
    extensions: { missingResource: missing },
  }),

  vehicleAlreadyBooked: (vehicleId: string): Problem => ({
    status: 409,
    code: 'vehicle_already_booked',
    title: 'Vehicle already booked',
    detail: `Vehicle '${vehicleId}' already has a confirmed appointment that overlaps this time.`,
  }),

  noAvailability: (unavailable: UnavailableResource, suggestedStartTimes: string[]): Problem => ({
    status: 409,
    code: 'no_availability',
    title: 'No availability for the requested time',
    detail: {
      technician: 'Every qualified technician is busy for at least part of the requested time.',
      service_bay: 'Every suitable service bay is occupied for at least part of the requested time.',
      technician_and_service_bay: 'No qualified technician and no suitable service bay are free for the requested time.',
    }[unavailable] + (suggestedStartTimes.length > 0 ? ' See suggestedStartTimes for the next available start times.' : ''),
    extensions: { unavailableResource: unavailable, suggestedStartTimes },
  }),

  idempotencyKeyReused: (key: string): Problem => ({
    status: 422,
    code: 'idempotency_key_reused',
    title: 'Idempotency key already used',
    detail: `Idempotency key '${key}' was already used for a different booking request.`,
  }),

  appointmentAlreadyStarted: (id: string): Problem => ({
    status: 422,
    code: 'appointment_already_started',
    title: 'Appointment already started',
    detail: `Appointment '${id}' has already started, so it can no longer be cancelled.`,
  }),

  busy: (): Problem => ({
    status: 503,
    code: 'busy',
    title: 'Too many concurrent changes',
    detail: 'The scheduler is handling other bookings for the same database. Retry after the number of seconds in Retry-After.',
  }),
};
