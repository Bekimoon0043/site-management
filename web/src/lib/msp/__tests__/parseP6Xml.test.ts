import { readFileSync } from 'node:fs';
import { DOMParser } from '@xmldom/xmldom';
import { describe, expect, it } from 'vitest';
import { isP6Xml, parseP6Xml } from '../parseP6Xml';
import { activityUid, parseXer } from '../parseXer';
import { detectScheduleFormat, parseScheduleBuffer } from '../parse';
import { toImportPayload, type ParseOptions } from '../index';

const DP = DOMParser as unknown as ParseOptions['DOMParser'];
const xml = readFileSync(new URL('./fixtures/sample-p6.xml', import.meta.url), 'utf8');
const s = parseP6Xml(xml, 'sample-p6.xml', { DOMParser: DP });
const byCode = (code: string) => s.tasks.find((t) => t.custom['Activity ID'] === code)!;
const has = (prefix: string, re: RegExp) => s.warnings.some((w) => w.startsWith(prefix) && re.test(w));
const MSPDI_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n<Project xmlns="http://schemas.microsoft.com/project"><Name>x</Name></Project>';

describe('P6 XML (PMXML) reader', () => {
  it('tells P6 XML from MS Project XML by the root element', () => {
    const enc = (t: string) => new TextEncoder().encode(t);
    expect(isP6Xml(xml)).toBe(true);
    expect(isP6Xml(MSPDI_HEAD)).toBe(false);
    expect(detectScheduleFormat('plan.xml', enc(xml.slice(0, 4096)))).toBe('p6xml');
    expect(detectScheduleFormat('plan', enc(xml.slice(0, 4096)))).toBe('p6xml');
    expect(detectScheduleFormat('plan.xml', enc(MSPDI_HEAD))).toBe('mspdi');
    expect(detectScheduleFormat('plan.xml', enc('<p:APIBusinessObjects xmlns:p="x"/>'))).toBe('p6xml');
  });

  it('rejects files that are not P6 XML', () => {
    expect(() => parseP6Xml(MSPDI_HEAD, 'x.xml', { DOMParser: DP })).toThrow(/not a Primavera P6 XML/);
    expect(() => parseP6Xml('<APIBusinessObjects><Project><ObjectId>1</ObjectId></Project></APIBusinessObjects>', 'x.xml', { DOMParser: DP }))
      .toThrow(/no activities/);
  });

  it('has exactly the XER output shape', () => {
    const xer = parseXer(readFileSync(new URL('./fixtures/sample-p6.xer', import.meta.url), 'utf8'), 'sample-p6.xer');
    expect(Object.keys(s).sort()).toEqual(Object.keys(xer).sort());
    expect(Object.keys(byCode('A1010')).sort()).toEqual(Object.keys(xer.tasks.find((t) => !t.is_summary)!).sort());
    expect(s.custom_fields).toEqual(xer.custom_fields);
  });

  it('imports one project and says so', () => {
    expect(s.source).toBe('p6');
    expect(s.name).toBe('BOLE-TWR');
    expect(s.save_version).toBe('19.12');
    expect(s.tasks.some((t) => t.name === 'Other project task')).toBe(false);
    expect(has('Note:', /several projects/)).toBe(true);
    expect(s.project_start).toBe('2027-01-04');
    expect(s.project_finish).toBe('2027-02-20');
    expect(s.status_date).toBe('2027-01-02');
  });

  it('builds the WBS as summary tasks and drops empty nodes', () => {
    const sup = s.tasks.find((t) => t.name === 'Superstructure')!;
    const l1 = s.tasks.find((t) => t.name === 'Level 1')!;
    expect(sup.is_summary && l1.is_summary).toBe(true);
    expect(sup.parent_uid).toBeNull();
    expect(l1.parent_uid).toBe(sup.uid);
    expect(byCode('A2000').parent_uid).toBe(l1.uid);
    expect(byCode('A2000').wbs).toBe('SUP.L1.A2000');
    expect(l1.start).toBe('2027-01-26');
    expect(l1.finish).toBe('2027-02-12');
    expect(s.tasks.some((t) => t.name === 'Nothing here')).toBe(false);
  });

  it('keys activities by Activity ID so re-imports match an XER import', () => {
    expect(byCode('A1010').uid).toBe(activityUid('A1010'));
    expect(byCode('A1010').custom['P6 task_id']).toBe('9001');
  });

  it('converts durations, dates, progress, float and milestones', () => {
    const exc = byCode('A1010');
    expect(exc.duration_days).toBe(6);
    expect(exc.start).toBe('2027-01-04');
    expect(exc.finish).toBe('2027-01-11');
    expect(exc.baseline_finish).toBe('2027-01-09');
    expect(exc.pct_complete).toBe(40);
    expect(exc.actual_start).toBe('2027-01-04');
    expect(exc.is_critical).toBe(true);
    expect(byCode('A1000').is_milestone).toBe(true);
    expect(byCode('A1000').duration_days).toBe(0);
    expect(byCode('A1000').pct_complete).toBe(100);
    expect(byCode('A1020').total_float_days).toBe(2);
    expect(byCode('A1020').free_float_days).toBe(1);
    expect(byCode('A1020').is_critical).toBe(false);
    expect(byCode('A2000').duration_days).toBe(7); // 70 h on the 10-hour crane calendar
    expect(byCode('A2000').calendar_uid).toBe(2);
    expect(byCode('A1010').calendar_uid).toBeNull();
  });

  it('maps constraints and lists what it cannot carry', () => {
    expect(byCode('A1010').constraint_type).toBe(4);
    expect(byCode('A1010').constraint_date).toBe('2027-01-04');
    expect(byCode('A1000').constraint_type).toBeNull();
    expect(byCode('A1020').constraint_type).toBe(3);
    expect(has('Unsupported:', /A1020 mandatory finish/)).toBe(true);
    expect(has('Unsupported:', /A1020 secondary constraint CS_MSOB/)).toBe(true);
    expect(has('Unsupported:', /A2010 constraint Expected Finish/)).toBe(true);
    expect(has('Unsupported:', /A9999 is a level-of-effort/)).toBe(true);
  });

  it('reads FS/SS/FF/SF relationships with lags and reports unmatched ones', () => {
    const l = (p: string, q: string) => s.source_links.find((x) => x.pred_uid === byCode(p).uid && x.succ_uid === byCode(q).uid);
    expect(l('A1000', 'A1010')).toMatchObject({ type: 'FS', lag_days: 0 });
    expect(l('A1010', 'A1020')).toMatchObject({ type: 'SS', lag_days: 2 });
    expect(l('A1020', 'A2000')).toMatchObject({ type: 'FF', lag_days: -1 });
    expect(l('A2000', 'A2010')).toMatchObject({ type: 'SF', lag_days: 1 });
    expect(has('Unmatched:', /8888 → 9004/)).toBe(true);
  });

  it('skips duplicate activity IDs', () => {
    expect(s.tasks.filter((t) => t.custom['Activity ID'] === 'A1010')).toHaveLength(1);
    expect(byCode('A1010').name).toBe('Excavation');
    expect(has('Duplicate:', /A1010/)).toBe(true);
  });

  it('reads calendars: work week, hours and holidays / exceptions', () => {
    expect(s.calendars).toHaveLength(2);
    const [site, crane] = s.calendars;
    expect(site).toMatchObject({ uid: 1, name: 'Site 6-day', working_weekdays: [1, 2, 3, 4, 5, 6], hours_per_day: 8 });
    expect(site.exceptions).toEqual([
      { from: '2027-01-07', to: '2027-01-07', is_working: false, name: null },
      { from: '2027-01-10', to: '2027-01-10', is_working: true, name: null },
    ]);
    expect(crane).toMatchObject({ uid: 2, working_weekdays: [1, 2, 3, 4, 5, 6, 7], hours_per_day: 10, exceptions: [] });
    expect(s.project_calendar_uid).toBe(1);
    expect(s.minutes_per_day).toBe(480);
    expect(s.minutes_per_week).toBe(480 * 6);
  });

  it('reads resources and assignments', () => {
    expect(s.resources.map((r) => [r.name, r.type])).toEqual([['Mason gang', 'work'], ['Tower crane', 'work'], ['Concrete C25', 'material']]);
    expect(s.assignments.find((a) => a.task_uid === byCode('A1020').uid)).toMatchObject({ resource_uid: 1, cost: 48000, work_hours: 320 });
    expect(s.assignments.find((a) => a.task_uid === byCode('A2000').uid)).toMatchObject({ resource_uid: 2, cost: 35000 });
    expect(has('Unmatched:', /assignment 5003/)).toBe(true);
  });

  it('goes through the shared buffer reader and builds an import payload', () => {
    const buf = new TextEncoder().encode(xml).buffer as ArrayBuffer;
    const viaBuffer = parseScheduleBuffer(buf, 'sample-p6.xml', {}, { DOMParser: DP });
    expect(viaBuffer.source).toBe('p6');
    expect(viaBuffer.tasks.length).toBe(s.tasks.length);
    const payload = toImportPayload(s, { op_id: crypto.randomUUID(), project_id: crypto.randomUUID() });
    expect(payload.schedule.source).toBe('p6');
    expect(payload.schedule.tasks.length).toBe(s.tasks.length);
  });
});
