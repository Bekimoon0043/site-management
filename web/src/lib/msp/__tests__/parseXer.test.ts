import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { activityUid, parseCalendarData, parseXer, readXerTables } from '../parseXer';
import { detectScheduleFormat, parseScheduleBuffer } from '../parse';
import { toImportPayload } from '../index';

const text = readFileSync(new URL('./fixtures/sample-p6.xer', import.meta.url), 'utf8');
const s = parseXer(text, 'sample-p6.xer');
const byCode = (code: string) => s.tasks.find((t) => t.custom['Activity ID'] === code)!;
const has = (prefix: string, re: RegExp) => s.warnings.some((w) => w.startsWith(prefix) && re.test(w));

describe('P6 XER reader', () => {
  it('reads the tables', () => {
    const t = readXerTables(text);
    expect(t.get('TASK')?.length).toBe(8);
    expect(t.get('PROJECT')?.[0].proj_short_name).toBe('BOLE-TWR');
    expect(() => readXerTables('not an xer')).toThrow(/ERMHDR/);
  });

  it('detects .xer by extension and header', () => {
    const head = new TextEncoder().encode('ERMHDR\t19.12');
    expect(detectScheduleFormat('plan.xer', head)).toBe('p6');
    expect(detectScheduleFormat('plan.txt', head)).toBe('p6');
  });

  it('imports one project and says so', () => {
    expect(s.source).toBe('p6');
    expect(s.name).toBe('BOLE-TWR');
    expect(s.tasks.some((t) => t.name === 'Other project task')).toBe(false);
    expect(has('Note:', /several projects/)).toBe(true);
    expect(s.project_start).toBe('2027-01-04');
    expect(s.status_date).toBe('2027-01-02');
  });

  it('builds the WBS as summary tasks and drops empty nodes', () => {
    const sup = s.tasks.find((t) => t.name === 'Superstructure')!;
    const l1 = s.tasks.find((t) => t.name === 'Level 1')!;
    expect(sup.is_summary && l1.is_summary).toBe(true);
    expect(l1.parent_uid).toBe(sup.uid);
    expect(byCode('A2000').parent_uid).toBe(l1.uid);
    expect(byCode('A2000').wbs).toBe('SUP.L1.A2000');
    expect(l1.start).toBe('2027-01-26');
    expect(s.tasks.some((t) => t.name === 'Nothing here')).toBe(false);
  });

  it('keys activities by Activity ID so re-imports match', () => {
    expect(byCode('A1010').uid).toBe(activityUid('A1010'));
    expect(activityUid('A1010')).toBe(activityUid('A1010'));
    expect(activityUid('A1010')).not.toBe(activityUid('A1020'));
    expect(byCode('A1010').uid).toBeLessThan(2_000_000_000);
  });

  it('converts durations, dates, progress and float', () => {
    const exc = byCode('A1010');
    expect(exc.duration_days).toBe(6);
    expect(exc.start).toBe('2027-01-04');
    expect(exc.finish).toBe('2027-01-11');
    expect(exc.baseline_finish).toBe('2027-01-09');
    expect(exc.pct_complete).toBe(40);
    expect(exc.actual_start).toBe('2027-01-04');
    expect(byCode('A1000').is_milestone).toBe(true);
    expect(byCode('A1000').pct_complete).toBe(100);
    expect(byCode('A1020').total_float_days).toBe(2);
    expect(byCode('A1020').is_critical).toBe(false);
    expect(byCode('A2000').is_critical).toBe(true);
  });

  it('maps constraints and lists what it cannot carry', () => {
    expect(byCode('A1010').constraint_type).toBe(4); // start on or after → SNET
    expect(byCode('A1020').constraint_type).toBe(3); // mandatory finish → must finish on
    expect(has('Unsupported:', /A1020 mandatory finish/)).toBe(true);
    expect(has('Unsupported:', /A1020 secondary constraint CS_MSOB/)).toBe(true);
    expect(has('Unsupported:', /A2010 constraint CS_WEIRD/)).toBe(true);
    expect(has('Unsupported:', /A9999 is a level-of-effort/)).toBe(true);
  });

  it('reads relationships with lags and reports unmatched ones', () => {
    const l = (p: string, q: string) => s.source_links.find((x) => x.pred_uid === byCode(p).uid && x.succ_uid === byCode(q).uid);
    expect(l('A1000', 'A1010')?.type).toBe('FS');
    expect(l('A1010', 'A1020')).toMatchObject({ type: 'SS', lag_days: 2 });
    expect(l('A1020', 'A2000')).toMatchObject({ type: 'FS', lag_days: 1 });
    expect(l('A2000', 'A2010')).toMatchObject({ type: 'FF', lag_days: -1 });
    expect(has('Unmatched:', /9999 → 5004/)).toBe(true);
    expect(has('Unsupported:', /relationship type PR_XX/)).toBe(true);
  });

  it('skips duplicate activity IDs', () => {
    expect(s.tasks.filter((t) => t.custom['Activity ID'] === 'A2010')).toHaveLength(1);
    expect(byCode('A2010').name).toBe('Slab level 1');
    expect(has('Duplicate:', /A2010/)).toBe(true);
  });

  it('reads the calendar: Mon–Sat, 8 h, one holiday', () => {
    expect(s.calendars).toHaveLength(1);
    expect(s.calendars[0].working_weekdays).toEqual([1, 2, 3, 4, 5, 6]);
    expect(s.calendars[0].hours_per_day).toBe(8);
    expect(s.calendars[0].exceptions).toEqual([{ from: '2027-01-07', to: '2027-01-07', is_working: false, name: null }]);
    expect(parseCalendarData('', [1, 2, 3, 4, 5]).weekdays).toEqual([1, 2, 3, 4, 5]);
  });

  it('reads resources and assignments', () => {
    expect(s.resources.map((r) => [r.name, r.type])).toEqual([['Excavator 20t', 'work'], ['Concrete C25', 'material']]);
    expect(s.assignments.find((a) => a.task_uid === byCode('A1010').uid)).toMatchObject({ cost: 120000, work_hours: 40 });
    expect(has('Unmatched:', /assignment 902/)).toBe(true);
  });

  it('goes through the shared buffer reader and builds an import payload', () => {
    const buf = new TextEncoder().encode(text).buffer as ArrayBuffer;
    const viaBuffer = parseScheduleBuffer(buf, 'sample-p6.xer');
    expect(viaBuffer.tasks.length).toBe(s.tasks.length);
    const payload = toImportPayload(s, { op_id: crypto.randomUUID(), project_id: crypto.randomUUID() });
    expect(payload.schedule.source).toBe('p6');
    expect(payload.schedule.tasks.length).toBe(s.tasks.length);
  });
});
