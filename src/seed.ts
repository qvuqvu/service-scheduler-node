import type { DatabaseSync } from 'node:sqlite';

/**
 * Deterministic sample data, with the same ids as the README, the demo and the tests. Saigon is set up so every
 * availability outcome can be shown: oil changes are limited by technicians (3 qualified, 4 lift bays), alignments by
 * the single rig, and EV checks by the one EV technician and the one EV bay. London has nothing EV-capable.
 */
export const ids = {
  saigon: 'd0000000-0000-0000-0000-000000000001',
  london: 'd0000000-0000-0000-0000-000000000002',
  oilChange: '5e000000-0000-0000-0000-000000000001',
  brakePads: '5e000000-0000-0000-0000-000000000002',
  wheelAlignment: '5e000000-0000-0000-0000-000000000003',
  evBatteryCheck: '5e000000-0000-0000-0000-000000000004',
  annualService: '5e000000-0000-0000-0000-000000000005',
  technicianAn: '7e000000-0000-0000-0000-000000000001',
  technicianBinh: '7e000000-0000-0000-0000-000000000002',
  technicianChau: '7e000000-0000-0000-0000-000000000003',
  technicianOliver: '7e000000-0000-0000-0000-000000000011',
  technicianAmelia: '7e000000-0000-0000-0000-000000000012',
  saigonBay1: 'ba000000-0000-0000-0000-000000000001',
  saigonBay2: 'ba000000-0000-0000-0000-000000000002',
  saigonAlignmentBay: 'ba000000-0000-0000-0000-000000000003',
  saigonEvBay: 'ba000000-0000-0000-0000-000000000004',
  londonBayA: 'ba000000-0000-0000-0000-000000000011',
  londonAlignmentBay: 'ba000000-0000-0000-0000-000000000012',
  customerHuy: 'c0000000-0000-0000-0000-000000000001',
  customerLinh: 'c0000000-0000-0000-0000-000000000002',
  customerEmily: 'c0000000-0000-0000-0000-000000000003',
  huyVinFastVf8: 'ae000000-0000-0000-0000-000000000001',
  huyToyotaCamry: 'ae000000-0000-0000-0000-000000000002',
  linhToyotaVios: 'ae000000-0000-0000-0000-000000000003',
  linhVinFastVf6: 'ae000000-0000-0000-0000-000000000004',
  emilyFordFocus: 'ae000000-0000-0000-0000-000000000005',
} as const;

export function addSampleData(db: DatabaseSync): void {
  const dealership = db.prepare(
    'INSERT INTO dealerships (id, name, time_zone, open_days, opens, closes) VALUES (?, ?, ?, ?, ?, ?)',
  );
  dealership.run(ids.saigon, 'Keyloop Motors Saigon', 'Asia/Ho_Chi_Minh', '[1,2,3,4,5,6]', '08:00', '17:30');
  dealership.run(ids.london, 'Keyloop Motors London', 'Europe/London', '[1,2,3,4,5]', '08:00', '18:00');

  const service = db.prepare(
    'INSERT INTO service_types (id, code, name, duration_minutes, required_skill, required_bay_capability) VALUES (?, ?, ?, ?, ?, ?)',
  );
  service.run(ids.oilChange, 'OIL_CHANGE', 'Oil and filter change', 60, 'general-maintenance', 'lift');
  service.run(ids.brakePads, 'BRAKE_PADS', 'Brake pad replacement', 90, 'brakes', 'lift');
  service.run(ids.wheelAlignment, 'WHEEL_ALIGNMENT', 'Four-wheel alignment', 60, 'alignment', 'alignment-rig');
  service.run(ids.evBatteryCheck, 'EV_BATTERY_CHECK', 'EV high-voltage battery health check', 120, 'ev-high-voltage', 'ev-isolation');
  service.run(ids.annualService, 'ANNUAL_SERVICE', 'Annual service', 180, 'general-maintenance', 'lift');

  const technician = db.prepare('INSERT INTO technicians (id, dealership_id, name, skills) VALUES (?, ?, ?, ?)');
  technician.run(ids.technicianAn, ids.saigon, 'Nguyen Van An', '["general-maintenance","brakes","alignment"]');
  technician.run(ids.technicianBinh, ids.saigon, 'Tran Thi Binh', '["general-maintenance","alignment"]');
  technician.run(ids.technicianChau, ids.saigon, 'Le Minh Chau', '["general-maintenance","brakes","ev-high-voltage"]');
  technician.run(ids.technicianOliver, ids.london, 'Oliver Smith', '["general-maintenance","brakes","alignment"]');
  technician.run(ids.technicianAmelia, ids.london, 'Amelia Jones', '["general-maintenance"]');

  const bay = db.prepare('INSERT INTO service_bays (id, dealership_id, name, capabilities) VALUES (?, ?, ?, ?)');
  bay.run(ids.saigonBay1, ids.saigon, 'Bay 1', '["lift"]');
  bay.run(ids.saigonBay2, ids.saigon, 'Bay 2', '["lift"]');
  bay.run(ids.saigonAlignmentBay, ids.saigon, 'Bay 3 (alignment)', '["lift","alignment-rig"]');
  bay.run(ids.saigonEvBay, ids.saigon, 'Bay 4 (EV)', '["lift","ev-isolation"]');
  bay.run(ids.londonBayA, ids.london, 'Bay A', '["lift"]');
  bay.run(ids.londonAlignmentBay, ids.london, 'Bay B (alignment)', '["lift","alignment-rig"]');

  const customer = db.prepare('INSERT INTO customers (id, full_name, email) VALUES (?, ?, ?)');
  customer.run(ids.customerHuy, 'Pham Quoc Huy', 'huy.pham@example.com');
  customer.run(ids.customerLinh, 'Vo Thuy Linh', 'linh.vo@example.com');
  customer.run(ids.customerEmily, 'Emily Clarke', 'emily.clarke@example.com');

  const vehicle = db.prepare('INSERT INTO vehicles (id, customer_id, vin, make, model, year) VALUES (?, ?, ?, ?, ?, ?)');
  vehicle.run(ids.huyVinFastVf8, ids.customerHuy, 'RLLVF8AE5RH000101', 'VinFast', 'VF 8', 2024);
  vehicle.run(ids.huyToyotaCamry, ids.customerHuy, 'MR053REH5N4012345', 'Toyota', 'Camry', 2022);
  vehicle.run(ids.linhToyotaVios, ids.customerLinh, 'RL4BT9F38N9012345', 'Toyota', 'Vios', 2023);
  vehicle.run(ids.linhVinFastVf6, ids.customerLinh, 'RLLVF6AE1RH000202', 'VinFast', 'VF 6', 2025);
  vehicle.run(ids.emilyFordFocus, ids.customerEmily, 'WF0FXXGCDFKA12345', 'Ford', 'Focus', 2021);
}
