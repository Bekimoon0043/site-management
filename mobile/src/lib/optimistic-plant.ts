// Optimistic local apply for the plant outbox RPCs (contract-plant.ts, 20261230000050_plant_equipment.sql):
// fuel given to a machine, recorded offline. Rows are replaced by the server copies on pull.
import type { FuelIssue, IssuePlantFuelPayload } from './contract-plant';
import type { PlantItem } from './contract-site';
import { get, putPending, type Row } from './db';
import { myId } from './me';

/** Plant RPCs the phone queues (the rest are web-only: prices, hire, posting). */
export interface RpcMapPlantApp { issue_plant_fuel: IssuePlantFuelPayload }
export const PLANT_RPCS = new Set<string>(['issue_plant_fuel']);

export function applyOptimisticPlant<N extends keyof RpcMapPlantApp>(rpc: N, payload: RpcMapPlantApp[N], op: string): void {
  const t = new Date().toISOString();
  if (rpc === 'issue_plant_fuel') {
    const x = payload as IssuePlantFuelPayload;
    const plant = get<PlantItem>('plant_items', x.plant_id);
    if (!plant) return;
    const cur = get<FuelIssue>('plant_fuel_issues', x.id);
    const row: FuelIssue = {
      id: x.id, project_id: plant.project_id, plant_id: x.plant_id, issue_date: x.issue_date ?? t.slice(0, 10), litres: x.litres,
      meter_reading: x.meter_reading ?? null, note: x.note ?? null, issued_by: cur?.issued_by ?? myId(), created_at: cur?.created_at ?? t, updated_at: t,
    };
    putPending('plant_fuel_issues', row as unknown as Row, op);
  }
}
