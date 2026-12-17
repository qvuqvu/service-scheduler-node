import { overlaps, type TimeRange } from './time.ts';

export interface TechnicianCandidate {
  readonly id: string;
  readonly skillCount: number;
}

export interface BayCandidate {
  readonly id: string;
  readonly capabilityCount: number;
}

/** A confirmed appointment, as far as allocation is concerned. */
export interface BookedSlot {
  readonly technicianId: string;
  readonly bayId: string;
  readonly range: TimeRange;
}

export type UnavailableResource = 'technician' | 'service_bay' | 'technician_and_service_bay';

export type Allocation =
  | { readonly technicianId: string; readonly bayId: string }
  | { readonly unavailable: UnavailableResource };

/** The candidates that have no booking overlapping the range. */
export function freeResources(
  range: TimeRange,
  technicians: readonly TechnicianCandidate[],
  bays: readonly BayCandidate[],
  bookings: readonly BookedSlot[],
): { technicians: TechnicianCandidate[]; bays: BayCandidate[] } {
  const clashing = bookings.filter((booking) => overlaps(booking.range, range));
  const busyTechnicians = new Set(clashing.map((booking) => booking.technicianId));
  const busyBays = new Set(clashing.map((booking) => booking.bayId));
  return {
    technicians: technicians.filter((technician) => !busyTechnicians.has(technician.id)),
    bays: bays.filter((bay) => !busyBays.has(bay.id)),
  };
}

/**
 * Chooses a technician and a bay that are both free for the whole range, or says which resource is missing.
 * Technicians with the fewest booked minutes that day go first, then those with the fewest skills, so specialists
 * stay free. Bays with the fewest capabilities go first, so the alignment and EV bays stay free. Ids break ties.
 */
export function allocate(
  range: TimeRange,
  technicians: readonly TechnicianCandidate[],
  bays: readonly BayCandidate[],
  bookings: readonly BookedSlot[],
): Allocation {
  const free = freeResources(range, technicians, bays, bookings);
  const bookedMs = new Map<string, number>();
  for (const booking of bookings) {
    bookedMs.set(booking.technicianId, (bookedMs.get(booking.technicianId) ?? 0) + booking.range.end - booking.range.start);
  }

  const technician = free.technicians.sort(
    (a, b) => (bookedMs.get(a.id) ?? 0) - (bookedMs.get(b.id) ?? 0) || a.skillCount - b.skillCount || byId(a, b),
  )[0];
  const bay = free.bays.sort((a, b) => a.capabilityCount - b.capabilityCount || byId(a, b))[0];

  if (technician && bay) {
    return { technicianId: technician.id, bayId: bay.id };
  }
  return { unavailable: !technician && !bay ? 'technician_and_service_bay' : technician ? 'service_bay' : 'technician' };
}

/** Start times on the grid, at or after notBefore, where the whole service fits the window and can be allocated. */
export function findSlots(
  window: TimeRange,
  durationMs: number,
  stepMs: number,
  notBefore: number,
  technicians: readonly TechnicianCandidate[],
  bays: readonly BayCandidate[],
  bookings: readonly BookedSlot[],
): TimeRange[] {
  const slots: TimeRange[] = [];
  for (let start = window.start; start + durationMs <= window.end; start += stepMs) {
    const range = { start, end: start + durationMs };
    if (start >= notBefore && 'technicianId' in allocate(range, technicians, bays, bookings)) {
      slots.push(range);
    }
  }
  return slots;
}

function byId(a: { id: string }, b: { id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
