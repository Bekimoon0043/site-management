// Primavera P6 XER reader → the same ParsedSchedule shape as the MS Project and Excel readers.
//
// XER is tab-separated text: `ERMHDR` header, then per table `%T <name>`, `%F <fields…>`, `%R <values…>` rows, `%E` end.
// Read: PROJECT, CALENDAR, PROJWBS (→ summary tasks), TASK, TASKPRED (FS/SS/FF/SF + lag), RSRC, TASKRSRC.
//
// Task identity: the activity ID (task_code) is hashed to a stable 31-bit uid, so re-importing an update matches
// activities by activity ID even when the export comes from another P6 database. WBS nodes get uids above 2·10⁹.
// Dates: early start/finish (current plan; falls back to planned), planned (target) start/finish as the baseline.
// Everything that cannot be carried over is listed in `warnings` with a prefix the preview groups by:
//   "Unmatched:", "Unsupported:", "Duplicate:", "Note:".
import { assignParents, expandSummaryLinks } from './common';
import { round2 } from './units';
import type { ImportAssignment, ImportCalendar, ImportCalendarException, ImportLink, ImportResource, ImportTask, LinkType, ParsedSchedule } from './types';

export class XerError extends Error {}

type Row = Record<string, string>;
export type XerTables = Map<string, Row[]>;

/** Splits an XER file into tables of rows keyed by field name. */
export function readXerTables(text: string): XerTables {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (!lines[0]?.startsWith('ERMHDR')) throw new XerError('Not a Primavera XER file (missing ERMHDR header).');
  const tables: XerTables = new Map();
  let name = '', fields: string[] = [], rows: Row[] = [];
  for (const line of lines) {
    if (line.startsWith('%T')) { name = line.split('\t')[1]?.trim() ?? ''; fields = []; rows = []; tables.set(name, rows); }
    else if (line.startsWith('%F')) fields = line.split('\t').slice(1).map((f) => f.trim());
    else if (line.startsWith('%R') && name) {
      const vals = line.split('\t').slice(1);
      const r: Row = {};
      fields.forEach((f, i) => { r[f] = (vals[i] ?? '').trim(); });
      rows.push(r);
    }
  }
  return tables;
}

/** FNV-1a 31-bit hash of an activity ID (never 0, below 2·10⁹ so WBS uids above it cannot clash). */
export function activityUid(code: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < code.length; i++) { h ^= code.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return (h % 1_999_999_999) + 1;
}

const day = (v: string | undefined) => (v ? v.slice(0, 10) : '');
const num = (v: string | undefined) => (v == null || v === '' ? null : Number(v));

const LINK: Record<string, LinkType> = { PR_FS: 'FS', PR_SS: 'SS', PR_FF: 'FF', PR_SF: 'SF' };
// P6 constraint → MSPDI ConstraintType (0 ASAP, 1 ALAP, 2 MSO, 3 MFO, 4 SNET, 5 SNLT, 6 FNET, 7 FNLT).
const CONSTRAINT: Record<string, { code: number; note?: string }> = {
  CS_ALAP: { code: 1 },
  CS_MSO: { code: 2 }, CS_MANDSTART: { code: 2, note: 'mandatory start imported as "must start on"' },
  CS_MEO: { code: 3 }, CS_MANDFIN: { code: 3, note: 'mandatory finish imported as "must finish on"' },
  CS_MSOA: { code: 4 }, CS_MSOB: { code: 5 }, CS_MEOA: { code: 6 }, CS_MEOB: { code: 7 },
};
const RSRC_TYPE: Record<string, ImportResource['type']> = { RT_Labor: 'work', RT_Equip: 'work', RT_Mat: 'material' };

/** Working weekdays (ISO 1 = Mon … 7 = Sun) and exceptions from P6's clndr_data blob. Best effort. */
export function parseCalendarData(data: string, fallbackDays: number[]): { weekdays: number[]; exceptions: ImportCalendarException[] } {
  const working = (chunk: string) => /s\|\d{1,2}:\d{2}/.test(chunk);
  const weekdays: number[] = [];
  const dowStart = data.indexOf('DaysOfWeek()');
  const excStart = data.indexOf('Exceptions()');
  if (dowStart >= 0) {
    const dow = data.slice(dowStart, excStart > dowStart ? excStart : undefined);
    // Each day starts with (0||N()( where N = 1 Sunday … 7 Saturday; a working day lists hours like (s|08:00|f|17:00).
    const marks = [...dow.matchAll(/\(0\|\|([1-7])\(\)\(/g)];
    marks.forEach((m, k) => {
      const chunk = dow.slice(m.index! + m[0].length, marks[k + 1]?.index ?? dow.length);
      if (working(chunk)) weekdays.push(((Number(m[1]) + 5) % 7) + 1);
    });
  }
  const exceptions: ImportCalendarException[] = [];
  if (excStart >= 0) {
    const exc = data.slice(excStart);
    const marks = [...exc.matchAll(/\(0\|\|\d+\(d\|(\d+)\)\(/g)];
    marks.forEach((m, k) => {
      const serial = Number(m[1]);
      if (!Number.isFinite(serial)) return;
      const chunk = exc.slice(m.index! + m[0].length, marks[k + 1]?.index ?? exc.length);
      const d = new Date(Date.UTC(1899, 11, 30) + serial * 86_400_000).toISOString().slice(0, 10);
      exceptions.push({ from: d, to: d, is_working: working(chunk), name: null });
    });
  }
  return { weekdays: weekdays.length ? [...new Set(weekdays)].sort((a, b) => a - b) : fallbackDays, exceptions };
}

type P6ParseOpts = { onProgress?: (p: { stage: string; done?: number; total?: number }) => void };

export function parseXer(text: string, fileName: string, opts: P6ParseOpts = {}): ParsedSchedule {
  const t = readXerTables(text);
  if (!(t.get('TASK') ?? []).length) throw new XerError('The XER file has no activities (TASK table is empty).');
  return scheduleFromP6Tables(t, fileName, { saveVersion: text.split(/\r?\n/)[0].split('\t')[1] || null }, opts);
}

/** Calendar work week / exceptions read elsewhere (P6 XML); `weekdays: null` falls back to hours per week. */
export type P6CalendarDetail = { weekdays: number[] | null; exceptions: ImportCalendarException[] };

/**
 * Shared P6 → ParsedSchedule builder. Takes XER-shaped tables (PROJECT, CALENDAR, PROJWBS, TASK, TASKPRED, RSRC,
 * TASKRSRC with XER field names) so the XER and P6 XML readers produce identical output.
 */
export function scheduleFromP6Tables(
  t: XerTables, fileName: string,
  meta: { saveVersion: string | null; calendarDetail?: Map<string, P6CalendarDetail> },
  opts: P6ParseOpts = {},
): ParsedSchedule {
  const warnings: string[] = [];
  const projects = t.get('PROJECT') ?? [];
  const allTasks = t.get('TASK') ?? [];
  if (!allTasks.length) throw new XerError('The file has no activities.');
  // One project per import: the first project that has activities.
  const projId = projects.find((p) => allTasks.some((a) => a.proj_id === p.proj_id))?.proj_id ?? allTasks[0].proj_id;
  const proj = projects.find((p) => p.proj_id === projId);
  if (projects.filter((p) => allTasks.some((a) => a.proj_id === p.proj_id)).length > 1) {
    warnings.push(`Note: the file holds several projects — only "${proj?.proj_short_name ?? projId}" is imported.`);
  }
  const rawTasks = allTasks.filter((a) => a.proj_id === projId);

  // Calendars.
  const calRows = t.get('CALENDAR') ?? [];
  const calendars: ImportCalendar[] = [];
  const calUid = new Map<string, number>();
  const hpd = new Map<string, number>();
  calRows.forEach((c, i) => {
    const hours = num(c.day_hr_cnt) || 8;
    const perWeek = num(c.week_hr_cnt) || hours * 6;
    const fallback = [1, 2, 3, 4, 5, 6, 7].slice(0, Math.max(1, Math.min(7, Math.round(perWeek / hours))));
    const detail = meta.calendarDetail?.get(c.clndr_id);
    const { weekdays, exceptions } = detail
      ? { weekdays: detail.weekdays?.length ? detail.weekdays : fallback, exceptions: detail.exceptions }
      : parseCalendarData(c.clndr_data ?? '', fallback);
    const uid = i + 1;
    calUid.set(c.clndr_id, uid);
    hpd.set(c.clndr_id, hours);
    calendars.push({ uid, name: c.clndr_name || `Calendar ${uid}`, base_uid: null, working_weekdays: weekdays, hours_per_day: hours, exceptions });
  });
  const projCal = proj?.clndr_id ?? calRows.find((c) => c.default_flag === 'Y')?.clndr_id ?? calRows[0]?.clndr_id;
  if (!calendars.length) {
    calendars.push({ uid: 1, name: 'Standard (Mon–Sat)', base_uid: null, working_weekdays: [1, 2, 3, 4, 5, 6], hours_per_day: 8, exceptions: [] });
    warnings.push('Note: no calendar in the file — a Monday–Saturday 8-hour calendar is used.');
  }
  const hoursPerDay = (projCal && hpd.get(projCal)) || calendars[0].hours_per_day;

  // WBS → summary tasks (uids above 2·10⁹ so they never clash with activity uids).
  const wbs = (t.get('PROJWBS') ?? []).filter((w) => w.proj_id === projId && w.proj_node_flag !== 'Y');
  const wbsUid = new Map<string, number>();
  wbs.forEach((w, i) => wbsUid.set(w.wbs_id, 2_000_000_000 + i + 1));
  const wbsById = new Map(wbs.map((w) => [w.wbs_id, w]));
  const wbsPath = (id: string | undefined): string[] => {
    const out: string[] = [];
    for (let w = id ? wbsById.get(id) : undefined, n = 0; w && n < 50; w = wbsById.get(w.parent_wbs_id), n++) out.unshift(w.wbs_short_name || w.wbs_name);
    return out;
  };

  const tasks: ImportTask[] = [];
  const blank = (o: Partial<ImportTask>): ImportTask => ({
    uid: 0, guid: null, id: 0, wbs: null, outline_level: 1, outline_number: null, parent_uid: null, name: '', is_summary: false, is_milestone: false,
    start: '', finish: '', duration_days: 0, baseline_start: null, baseline_finish: null, baseline_duration_days: null, baseline_cost: null,
    cost: null, pct_complete: null, physical_pct: null, actual_start: null, actual_finish: null, is_critical: false, total_float_days: null,
    free_float_days: null, constraint_type: null, constraint_date: null, calendar_uid: null, notes: null, custom: {}, boq_code: null, ...o,
  });

  // Order: depth-first through the WBS so outline levels follow the tree; activities sit under their WBS node.
  const kids = new Map<string, typeof wbs>();
  for (const w of wbs) { const p = wbsById.has(w.parent_wbs_id) ? w.parent_wbs_id : ''; kids.set(p, [...(kids.get(p) ?? []), w]); }
  const actsByWbs = new Map<string, Row[]>();
  for (const a of rawTasks) { const k = wbsById.has(a.wbs_id) ? a.wbs_id : ''; actsByWbs.set(k, [...(actsByWbs.get(k) ?? []), a]); }
  const seenCode = new Map<string, string>();
  const uidByTaskId = new Map<string, number>();
  let order = 0;
  const pushActivity = (a: Row, level: number) => {
    const code = a.task_code || a.task_id;
    if (seenCode.has(code)) { warnings.push(`Duplicate: activity ID ${code} appears more than once — the second one ("${a.task_name}") is skipped.`); return; }
    const uid = activityUid(code);
    if ([...uidByTaskId.values()].includes(uid)) { warnings.push(`Duplicate: activity ID ${code} clashes with another ID after conversion — skipped.`); return; }
    seenCode.set(code, a.task_id);
    uidByTaskId.set(a.task_id, uid);
    const hrs = (a.clndr_id && hpd.get(a.clndr_id)) || hoursPerDay;
    const type = a.task_type;
    const isMile = type === 'TT_Mile' || type === 'TT_FinMile';
    if (type === 'TT_LOE' || type === 'TT_WBS') warnings.push(`Unsupported: ${code} is a ${type === 'TT_LOE' ? 'level-of-effort' : 'WBS summary'} activity — imported as a normal task.`);
    const start = day(a.early_start_date || a.act_start_date || a.target_start_date || a.restart_date);
    const finish = day(a.early_end_date || a.act_end_date || a.target_end_date || a.reend_date) || start;
    const dur = isMile ? 0 : round2((num(a.target_drtn_hr_cnt) ?? num(a.remain_drtn_hr_cnt) ?? 0) / hrs);
    let constraint_type: number | null = null, constraint_date: string | null = null;
    if (a.cstr_type) {
      const c = CONSTRAINT[a.cstr_type];
      if (c) { constraint_type = c.code; constraint_date = day(a.cstr_date) || null; if (c.note) warnings.push(`Unsupported: ${code} ${c.note}.`); }
      else warnings.push(`Unsupported: ${code} constraint ${a.cstr_type} is not carried over.`);
    }
    if (a.cstr_type2) warnings.push(`Unsupported: ${code} secondary constraint ${a.cstr_type2} is not carried over.`);
    const pct = a.status_code === 'TK_Complete' ? 100 : num(a.phys_complete_pct);
    tasks.push(blank({
      uid, id: ++order, wbs: [...wbsPath(a.wbs_id), code].join('.'), outline_level: level, name: a.task_name || code,
      is_milestone: isMile, start, finish, duration_days: dur,
      baseline_start: day(a.target_start_date) || null, baseline_finish: day(a.target_end_date) || null,
      baseline_duration_days: isMile ? 0 : num(a.target_drtn_hr_cnt) == null ? null : round2(Number(a.target_drtn_hr_cnt) / hrs),
      pct_complete: pct, physical_pct: num(a.phys_complete_pct),
      actual_start: day(a.act_start_date) || null, actual_finish: day(a.act_end_date) || null,
      is_critical: a.driving_path_flag === 'Y' || (num(a.total_float_hr_cnt) != null && Number(a.total_float_hr_cnt) <= 0),
      total_float_days: num(a.total_float_hr_cnt) == null ? null : round2(Number(a.total_float_hr_cnt) / hrs),
      free_float_days: num(a.free_float_hr_cnt) == null ? null : round2(Number(a.free_float_hr_cnt) / hrs),
      constraint_type, constraint_date,
      calendar_uid: a.clndr_id && a.clndr_id !== projCal ? calUid.get(a.clndr_id) ?? null : null,
      custom: { 'Activity ID': code, ...(a.task_id ? { 'P6 task_id': a.task_id } : {}) },
    }));
  };
  const walk = (parent: string, level: number) => {
    for (const w of kids.get(parent) ?? []) {
      tasks.push(blank({ uid: wbsUid.get(w.wbs_id)!, id: ++order, wbs: wbsPath(w.wbs_id).join('.'), outline_level: level, name: w.wbs_name || w.wbs_short_name,
        is_summary: true, custom: { 'WBS code': w.wbs_short_name ?? '' } }));
      for (const a of actsByWbs.get(w.wbs_id) ?? []) pushActivity(a, level + 1);
      walk(w.wbs_id, level + 1);
    }
  };
  for (const a of actsByWbs.get('') ?? []) pushActivity(a, 1);
  walk('', 1);
  opts.onProgress?.({ stage: 'tasks', done: tasks.length, total: tasks.length });

  assignParents(tasks);
  // Summary dates from their children (P6 WBS rows carry none).
  for (let i = tasks.length - 1; i >= 0; i--) {
    const s = tasks[i];
    if (!s.is_summary) continue;
    const ch = tasks.filter((c) => c.parent_uid === s.uid && c.start);
    if (!ch.length) continue;
    s.start = ch.map((c) => c.start).sort()[0];
    s.finish = ch.map((c) => c.finish).sort().slice(-1)[0];
  }
  const emptyWbs = tasks.filter((s) => s.is_summary && !s.start);
  if (emptyWbs.length) warnings.push(`Note: ${emptyWbs.length} WBS node(s) have no activities and are left out.`);
  const keep = tasks.filter((s) => !(s.is_summary && !s.start));
  assignParents(keep);

  // Relationships.
  const links: ImportLink[] = [];
  for (const r of t.get('TASKPRED') ?? []) {
    const succ = uidByTaskId.get(r.task_id), pred = uidByTaskId.get(r.pred_task_id);
    if (succ == null && pred == null) continue; // both outside this project
    if (succ == null || pred == null) {
      warnings.push(`Unmatched: relationship ${r.pred_task_id} → ${r.task_id} points to an activity outside this project — dropped.`);
      continue;
    }
    const type = LINK[r.pred_type];
    if (!type) { warnings.push(`Unsupported: relationship type ${r.pred_type} (${r.pred_task_id} → ${r.task_id}) — dropped.`); continue; }
    const succTask = rawTasks.find((a) => a.task_id === r.task_id);
    const hrs = (succTask?.clndr_id && hpd.get(succTask.clndr_id)) || hoursPerDay;
    links.push({ pred_uid: pred, succ_uid: succ, type, lag_days: round2((num(r.lag_hr_cnt) ?? 0) / hrs) });
  }

  // Resources and assignments.
  const resources: ImportResource[] = [];
  const rsrcUid = new Map<string, number>();
  (t.get('RSRC') ?? []).forEach((r, i) => {
    rsrcUid.set(r.rsrc_id, i + 1);
    resources.push({ uid: i + 1, name: r.rsrc_name || r.rsrc_short_name || `Resource ${i + 1}`, type: RSRC_TYPE[r.rsrc_type] ?? 'work' });
  });
  const assignments: ImportAssignment[] = [];
  for (const a of t.get('TASKRSRC') ?? []) {
    const task = uidByTaskId.get(a.task_id), res = rsrcUid.get(a.rsrc_id);
    if (task == null) continue;
    if (res == null) { warnings.push(`Unmatched: assignment ${a.taskrsrc_id} names a resource not in the file — dropped.`); continue; }
    assignments.push({ uid: assignments.length + 1, task_uid: task, resource_uid: res, units: null,
      cost: num(a.target_cost), baseline_cost: num(a.target_cost), work_hours: num(a.target_qty) });
  }

  const starts = keep.map((x) => x.start).filter(Boolean).sort();
  const finishes = keep.map((x) => x.finish).filter(Boolean).sort();
  const expanded = expandSummaryLinks(keep, links);
  return {
    name: proj?.proj_short_name || fileName.replace(/\.[^.]+$/, ''),
    source: 'p6',
    file_name: fileName,
    file_sha256: null,
    project_start: day(proj?.plan_start_date) || starts[0] || '',
    project_finish: day(proj?.scd_end_date) || finishes[finishes.length - 1] || null,
    status_date: day(proj?.last_recalc_date) || null,
    currency: null,
    minutes_per_day: Math.round(hoursPerDay * 60),
    minutes_per_week: Math.round(hoursPerDay * 60 * (calendars.find((c) => projCal && c.uid === calUid.get(projCal))?.working_weekdays.length ?? 6)),
    project_calendar_uid: (projCal && calUid.get(projCal)) || calendars[0].uid,
    baseline_number: 0,
    save_version: meta.saveVersion,
    calendars,
    tasks: keep,
    links: expanded.links,
    source_links: expanded.source,
    resources,
    assignments,
    custom_fields: [{ field_id: null, field_name: 'Activity ID', alias: 'Activity ID' }],
    boq_field: null,
    project_cost: null,
    warnings,
  };
}
