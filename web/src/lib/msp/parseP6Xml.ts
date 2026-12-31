// Primavera P6 XML (PMXML) reader → the same ParsedSchedule shape as the XER reader.
//
// PMXML is P6's "Primavera PM — (XML)" export: root <APIBusinessObjects> holding <Project> elements (each with
// <WBS>, <Activity>, <Relationship>, <ResourceAssignment> and project <Calendar> children) plus global <Calendar>,
// <Resource> and sometimes <Relationship> elements at the top level. Durations, float and lag are in hours,
// percentages are fractions (0.4 = 40 %), enums are words ("Finish to Start", "Start On or After").
//
// The elements are mapped onto XER-shaped tables and run through the same builder as parseXer, so activity uids
// (hashed Activity ID), WBS summaries, warnings and every other field come out exactly as for an XER of the same plan.
// Works with the browser DOMParser (main thread) or @xmldom/xmldom (Web Worker / Node) via `opts.DOMParser`.
import { XerError, scheduleFromP6Tables, type P6CalendarDetail, type XerTables } from './parseXer';
import type { ImportCalendarException, ParseOptions, ParsedSchedule } from './types';

export class P6XmlError extends XerError {}

// Minimal structural DOM types (satisfied by both lib.dom and xmldom).
interface XNode { nodeType: number; localName?: string | null; nodeName: string; textContent: string | null; childNodes: ArrayLike<XNode>; namespaceURI?: string | null }

const nameOf = (n: XNode) => n.localName ?? n.nodeName.replace(/^.*:/, '');
const kids = (el: XNode | null | undefined, n: string): XNode[] => {
  const out: XNode[] = [];
  if (!el) return out;
  const cn = el.childNodes;
  for (let i = 0; i < cn.length; i++) { const c = cn[i]; if (c.nodeType === 1 && nameOf(c) === n) out.push(c); }
  return out;
};
const kid = (el: XNode | null | undefined, n: string) => kids(el, n)[0] ?? null;
const txt = (el: XNode | null | undefined, n: string) => kid(el, n)?.textContent?.trim() ?? '';

/** "Finish to Start" / "FinishToStart" / "finish_to_start" → "finishtostart". */
const key = (v: string) => v.toLowerCase().replace(/[^a-z]/g, '');

const LINK: Record<string, string> = { finishtostart: 'PR_FS', starttostart: 'PR_SS', finishtofinish: 'PR_FF', starttofinish: 'PR_SF' };
const TYPE: Record<string, string> = {
  taskdependent: 'TT_Task', resourcedependent: 'TT_Rsrc', levelofeffort: 'TT_LOE',
  startmilestone: 'TT_Mile', finishmilestone: 'TT_FinMile', wbssummary: 'TT_WBS',
};
const STATUS: Record<string, string> = { notstarted: 'TK_NotStart', inprogress: 'TK_Active', completed: 'TK_Complete' };
const CONSTRAINT: Record<string, string> = {
  startonorafter: 'CS_MSOA', starton: 'CS_MSO', startonorbefore: 'CS_MSOB',
  finishonorafter: 'CS_MEOA', finishon: 'CS_MEO', finishonorbefore: 'CS_MEOB',
  aslateaspossible: 'CS_ALAP', mandatorystart: 'CS_MANDSTART', mandatoryfinish: 'CS_MANDFIN',
};
const RSRC: Record<string, string> = { labor: 'RT_Labor', nonlabor: 'RT_Equip', material: 'RT_Mat' };
const DOW: Record<string, number> = { monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 7 };

/** Constraint word → XER code; '' for none; unknown values pass through so the builder reports them. */
const constraint = (v: string) => (!v || /^<?none>?$/i.test(v) ? '' : CONSTRAINT[key(v)] ?? v);
/** PMXML percentages are fractions; values above 1 are taken as already in percent. */
const pct = (v: string) => {
  if (!v) return '';
  const n = Number(v);
  return Number.isFinite(n) ? String(n > 1 ? n : Math.round(n * 10000) / 100) : '';
};
const flag = (v: string) => (v === 'true' || v === '1' ? 'Y' : 'N');

/** A day/exception is working when it lists at least one WorkTime with a start. */
const working = (el: XNode) => kids(el, 'WorkTime').some((w) => !!txt(w, 'Start'));

function calendarDetail(c: XNode): P6CalendarDetail {
  const week = kid(c, 'StandardWorkWeek');
  let weekdays: number[] | null = null;
  if (week) {
    weekdays = kids(week, 'StandardWorkHours')
      .filter(working).map((d) => DOW[key(txt(d, 'DayOfWeek'))]).filter((d): d is number => d != null);
    weekdays = [...new Set(weekdays)].sort((a, b) => a - b);
  }
  const exceptions: ImportCalendarException[] = [];
  for (const h of kids(kid(c, 'HolidayOrExceptions'), 'HolidayOrException')) {
    const d = txt(h, 'Date').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) exceptions.push({ from: d, to: d, is_working: working(h), name: null });
  }
  return { weekdays, exceptions };
}

/** True when the text looks like a P6 XML export (root element APIBusinessObjects). */
export function isP6Xml(head: string): boolean {
  const s = head.replace(/^\uFEFF/, '').replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->/g, '').trimStart();
  return /^<(?:[\w.-]+:)?APIBusinessObjects[\s>/]/.test(s);
}

export function parseP6Xml(text: string, fileName: string, opts: Pick<ParseOptions, 'DOMParser' | 'onProgress'> = {}): ParsedSchedule {
  const DP = opts.DOMParser ?? (globalThis as { DOMParser?: ParseOptions['DOMParser'] }).DOMParser;
  if (!DP) throw new P6XmlError('No XML parser available (pass opts.DOMParser in a worker)');
  let doc: { documentElement: XNode | null; getElementsByTagName?: (n: string) => ArrayLike<unknown> };
  try {
    doc = new DP().parseFromString(text.replace(/^\uFEFF/, ''), 'text/xml') as typeof doc;
  } catch (e) {
    throw new P6XmlError(`Not a valid XML file: ${(e as Error).message.split('\n')[0]}`);
  }
  const root = doc.documentElement;
  if (!root || (doc.getElementsByTagName && doc.getElementsByTagName('parsererror').length)) throw new P6XmlError('Not a valid XML file');
  if (nameOf(root) !== 'APIBusinessObjects') {
    throw new P6XmlError('This is not a Primavera P6 XML file. In P6 use File › Export › “Primavera PM — (XML)”.');
  }

  const projectEls = kids(root, 'Project');
  // Everything a project holds may also sit at the top level (it does for calendars and resources).
  const all = (n: string) => [...kids(root, n), ...projectEls.flatMap((p) => kids(p, n))];
  const projOf = (el: XNode, p: XNode | null) => txt(el, 'ProjectObjectId') || (p ? txt(p, 'ObjectId') : '');
  const nested = (n: string) => [
    ...kids(root, n).map((el) => ({ el, p: null as XNode | null })),
    ...projectEls.flatMap((p) => kids(p, n).map((el) => ({ el, p }))),
  ];

  const activities = nested('Activity');
  if (!activities.length) throw new P6XmlError('The P6 XML file has no activities.');

  const t: XerTables = new Map();
  t.set('PROJECT', projectEls.map((p) => ({
    proj_id: txt(p, 'ObjectId'),
    proj_short_name: txt(p, 'Id') || txt(p, 'Name'),
    plan_start_date: txt(p, 'PlannedStartDate') || txt(p, 'StartDate'),
    scd_end_date: txt(p, 'ScheduledFinishDate') || txt(p, 'FinishDate'),
    last_recalc_date: txt(p, 'DataDate') || txt(p, 'LastScheduleDate'),
    clndr_id: txt(p, 'ActivityDefaultCalendarObjectId'),
  })));

  const detail = new Map<string, P6CalendarDetail>();
  const seenCal = new Set<string>();
  t.set('CALENDAR', all('Calendar').filter((c) => {
    const id = txt(c, 'ObjectId');
    if (!id || seenCal.has(id)) return false;
    seenCal.add(id);
    return true;
  }).map((c) => {
    const id = txt(c, 'ObjectId');
    detail.set(id, calendarDetail(c));
    return { clndr_id: id, clndr_name: txt(c, 'Name'), day_hr_cnt: txt(c, 'HoursPerDay'), week_hr_cnt: txt(c, 'HoursPerWeek'), default_flag: flag(txt(c, 'IsDefault')) };
  }));

  t.set('PROJWBS', nested('WBS').map(({ el, p }) => ({
    wbs_id: txt(el, 'ObjectId'), proj_id: projOf(el, p), parent_wbs_id: txt(el, 'ParentObjectId'),
    wbs_short_name: txt(el, 'Code'), wbs_name: txt(el, 'Name'), proj_node_flag: 'N',
  })));

  t.set('TASK', activities.map(({ el, p }) => ({
    task_id: txt(el, 'ObjectId'), proj_id: projOf(el, p), wbs_id: txt(el, 'WBSObjectId'), clndr_id: txt(el, 'CalendarObjectId'),
    task_code: txt(el, 'Id'), task_name: txt(el, 'Name'),
    task_type: TYPE[key(txt(el, 'Type'))] ?? 'TT_Task', status_code: STATUS[key(txt(el, 'Status'))] ?? '',
    // StartDate / FinishDate are P6's current dates (actual when started, else remaining early).
    early_start_date: txt(el, 'StartDate') || txt(el, 'EarlyStartDate') || txt(el, 'RemainingEarlyStartDate'),
    early_end_date: txt(el, 'FinishDate') || txt(el, 'EarlyFinishDate') || txt(el, 'RemainingEarlyFinishDate'),
    act_start_date: txt(el, 'ActualStartDate'), act_end_date: txt(el, 'ActualFinishDate'),
    target_start_date: txt(el, 'PlannedStartDate'), target_end_date: txt(el, 'PlannedFinishDate'),
    target_drtn_hr_cnt: txt(el, 'PlannedDuration'), remain_drtn_hr_cnt: txt(el, 'RemainingDuration'),
    phys_complete_pct: pct(txt(el, 'PhysicalPercentComplete') || txt(el, 'PercentComplete')),
    total_float_hr_cnt: txt(el, 'TotalFloat'), free_float_hr_cnt: txt(el, 'FreeFloat'),
    driving_path_flag: flag(txt(el, 'DrivingPathFlag')),
    cstr_type: constraint(txt(el, 'PrimaryConstraintType')), cstr_date: txt(el, 'PrimaryConstraintDate'),
    cstr_type2: constraint(txt(el, 'SecondaryConstraintType')),
  })));

  const seenRel = new Set<string>();
  t.set('TASKPRED', all('Relationship').filter((r) => {
    const id = txt(r, 'ObjectId') || `${txt(r, 'PredecessorActivityObjectId')}>${txt(r, 'SuccessorActivityObjectId')}>${txt(r, 'Type')}`;
    if (seenRel.has(id)) return false;
    seenRel.add(id);
    return true;
  }).map((r) => ({
    task_id: txt(r, 'SuccessorActivityObjectId'), pred_task_id: txt(r, 'PredecessorActivityObjectId'),
    pred_type: LINK[key(txt(r, 'Type'))] ?? txt(r, 'Type'), lag_hr_cnt: txt(r, 'Lag'),
  })));

  t.set('RSRC', all('Resource').map((r) => ({
    rsrc_id: txt(r, 'ObjectId'), rsrc_name: txt(r, 'Name'), rsrc_short_name: txt(r, 'Id'), rsrc_type: RSRC[key(txt(r, 'ResourceType'))] ?? '',
  })));
  t.set('TASKRSRC', all('ResourceAssignment').map((a) => ({
    taskrsrc_id: txt(a, 'ObjectId'), task_id: txt(a, 'ActivityObjectId'), rsrc_id: txt(a, 'ResourceObjectId'),
    target_cost: txt(a, 'PlannedCost'), target_qty: txt(a, 'PlannedUnits'),
  })));

  const ns = root.namespaceURI ?? '';
  const version = /\/V(\d+(?:\.\d+)*)\//i.exec(ns)?.[1] ?? null;
  return scheduleFromP6Tables(t, fileName, { saveVersion: version, calendarDetail: detail }, { onProgress: opts.onProgress });
}
