// Gate (M21) on the phone: arrival check-in and the visitor log go through the outbox (work offline; numbers come from the
// server on sync). Today's expected deliveries come from gate_expected_deliveries (no prices) and are cached for offline viewing.
// Server: 20261231000070_gate_control.sql — it re-checks every rule (roles, host, briefing) when the op syncs.
import type { ExpectedDelivery, GateArrival, GateCheckInPayload, SiteVisitor, VisitorInPayload, VisitorOutPayload } from './contract-handover';
import { get, kvGet, kvSet, list, putPending, type Row } from './db';
import { myId } from './me';
import { supabase } from './supabase';

export interface RpcMapGateApp {
  gate_check_in: GateCheckInPayload & { op_id: string };
  visitor_in: VisitorInPayload & { op_id: string };
  visitor_out: VisitorOutPayload & { op_id: string };
}
type Name = keyof RpcMapGateApp;
const NAMES: Record<Name, true> = { gate_check_in: true, visitor_in: true, visitor_out: true };
export const GATE_RPCS = new Set<string>(Object.keys(NAMES));
/** Pulled incrementally (absent before 20261231000070 → skipped). site_visitors: gate roles and the visitor's host only (RLS). */
export const SYNC_TABLES_GATE = [{ name: 'gate_arrivals', pk: ['id'] }, { name: 'site_visitors', pk: ['id'] }];

const PENDING_NO = 'pending';

export function applyOptimisticGate<N extends Name>(rpc: N, payload: RpcMapGateApp[N], op: string): void {
  const t = new Date().toISOString();
  switch (rpc) {
    case 'gate_check_in': {
      const x = payload as RpcMapGateApp['gate_check_in'];
      if (get<GateArrival>('gate_arrivals', x.id)) return;
      const row: GateArrival = {
        id: x.id, project_id: x.project_id, number: PENDING_NO, kind: x.kind, po_id: x.po_id ?? null, transfer_id: x.transfer_id ?? null,
        supplier_id: null, supplier_name: x.supplier_name ?? null, vehicle_plate: x.vehicle_plate ?? null, driver_name: x.driver_name ?? null,
        driver_phone: x.driver_phone ?? null, delivery_note_no: x.delivery_note_no ?? null, note: x.note ?? null, arrived_at: x.at ?? t,
        after_hours: false, status: 'waiting', grn_id: null, received_at: null, turned_away_reason: null, recorded_by: myId(), created_at: t,
      };
      putPending('gate_arrivals', { ...row, updated_at: t } as unknown as Row, op);
      break;
    }
    case 'visitor_in': {
      const x = payload as RpcMapGateApp['visitor_in'];
      if (get<SiteVisitor>('site_visitors', x.id)) return;
      const row: SiteVisitor = {
        id: x.id, project_id: x.project_id, number: PENDING_NO, name: x.name, company: x.company ?? null, host_id: x.host_id ?? null,
        host_name: x.host_name ?? null, purpose: x.purpose, id_number: x.id_number ?? null, phone: x.phone ?? null, vehicle_plate: x.vehicle_plate ?? null,
        badge_no: x.badge_no ?? null, induction_done: !!x.induction_done, briefing_ack: x.briefing_ack, ppe_issued: x.ppe_issued ?? null,
        time_in: x.at ?? t, time_out: null, status: 'on_site', after_hours: false, signed_in_by: myId(), out_note: null,
      };
      putPending('site_visitors', { ...row, created_at: t, updated_at: t } as unknown as Row, op);
      break;
    }
    case 'visitor_out': {
      const x = payload as RpcMapGateApp['visitor_out'];
      const v = get<SiteVisitor>('site_visitors', x.visitor_id);
      if (!v || v.status === 'left') return;
      const { _pending: _, ...rest } = v;
      putPending('site_visitors', { ...rest, status: 'left', time_out: x.at ?? t, out_note: x.note ?? null, updated_at: t } as unknown as Row, op);
      break;
    }
  }
}

// ---------------------------------------------------------------- exit pass: single use + validity window
export type PassRefusal = 'used' | 'early' | 'expired';
/** Why the gate must refuse this exit now (mirrors verify_gate_pass), or null. */
export function passRefusalKind(
  g: { status: string; valid_from?: string | null; valid_until?: string | null }, at: string = new Date().toISOString(),
): PassRefusal | null {
  if (['exited', 'partially_returned', 'returned'].includes(g.status)) return 'used';
  if (g.status !== 'approved') return null;
  const ms = new Date(at).getTime();
  if (g.valid_from && ms < new Date(g.valid_from).getTime() - 5 * 60e3) return 'early';
  if (g.valid_until && ms > new Date(g.valid_until).getTime()) return 'expired';
  return null;
}
/** English note stored on the local refused event (the server's own wording replaces it on sync). */
export function gatePassRefusal(g: { number: string; status: string; valid_from?: string | null; valid_until?: string | null }, at: string): string | null {
  const k = passRefusalKind(g, at);
  if (!k) return null;
  return k === 'used' ? `Gate pass ${g.number} was already used — a pass is valid for one exit only.`
    : k === 'early' ? `Gate pass ${g.number} is not valid yet.` : `Gate pass ${g.number} has expired — ask for a new pass.`;
}

// ---------------------------------------------------------------- reads
export const visitorsOnSite = (projectId: string) =>
  list<SiteVisitor>('site_visitors', { project: projectId }).filter((v) => v.status === 'on_site').sort((a, b) => b.time_in.localeCompare(a.time_in));
export const visitorsToday = (projectId: string, day: string) =>
  list<SiteVisitor>('site_visitors', { project: projectId }).filter((v) => v.status === 'left' && (v.time_out ?? '').slice(0, 10) === day)
    .sort((a, b) => (b.time_out ?? '').localeCompare(a.time_out ?? ''));
export const arrivalsSince = (projectId: string, day: string) =>
  list<GateArrival>('gate_arrivals', { project: projectId }).filter((a) => a.status === 'waiting' || a.arrived_at.slice(0, 10) >= day)
    .sort((a, b) => b.arrived_at.localeCompare(a.arrived_at));

const cacheKey = (projectId: string) => `gate:expected:${projectId}`;
/** Last fetched list (for offline use) and when it was fetched. */
export function cachedExpected(projectId: string): { at: string | null; rows: ExpectedDelivery[] } {
  try { return JSON.parse(kvGet(cacheKey(projectId)) ?? '') as { at: string; rows: ExpectedDelivery[] }; } catch { return { at: null, rows: [] }; }
}
/** Fetch today's expected deliveries (online); keeps the cached copy when offline. */
export async function refreshExpected(projectId: string): Promise<{ at: string | null; rows: ExpectedDelivery[] }> {
  const { data, error } = await supabase.rpc('gate_expected_deliveries', { p_project: projectId, p_date: null });
  if (error) throw new Error(error.message);
  const v = { at: new Date().toISOString(), rows: (data ?? []) as ExpectedDelivery[] };
  kvSet(cacheKey(projectId), JSON.stringify(v));
  return v;
}
