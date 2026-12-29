// Bonds register + site forms data layer (contract: lib/contract-forms.ts, migrations 20261223000050 / 51).
import { check, fetchAll, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import {
  csvCell, type ContractSecurityEvent, type ContractSecurityRow, type ContractSecurityValue, type FormSchema, type FormSubmission,
  type FormTemplate, type FormTemplateVersion, type RpcMapForms,
} from '../../lib/contract-forms';

export async function formsRpc<N extends keyof RpcMapForms>(name: N, payload: Omit<RpcMapForms[N], 'op_id'>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.rpc(name, { p: { op_id: crypto.randomUUID(), ...payload } });
  if (error) throw new Error(error.message);
  invalidateAfterWrite();
  return (data ?? {}) as Record<string, unknown>;
}

// ---- bonds / guarantees / insurance ----------------------------------------
export const loadSecurities = (projectId: string) => fetchAll<ContractSecurityRow>((a, b) => supabase.from('v_contract_securities').select('*')
  .eq('project_id', projectId).order('valid_to').range(a, b));
export async function loadSecurityDetail(id: string) {
  const [events, value] = await Promise.all([
    check(await supabase.from('contract_security_events').select('*').eq('security_id', id).order('created_at')) as ContractSecurityEvent[],
    check(await supabase.from('contract_security_values').select('*').eq('security_id', id).maybeSingle()) as ContractSecurityValue | null,
  ]);
  return { events, value };
}
export async function runSecurityReminders(projectId: string) {
  await supabase.rpc('security_reminders_run', { p_project: projectId });
}
export async function loadSubcontractOptions(projectId: string) {
  const { data } = await supabase.from('v_subcontracts').select('id, number, title, subcontractor_name').eq('project_id', projectId).order('number');
  return (data ?? []) as { id: string; number: string; title: string; subcontractor_name: string }[];
}

// ---- site forms ------------------------------------------------------------
export async function loadTemplates(projectId: string) {
  const rows = check(await supabase.from('form_templates').select('*').or(`project_id.is.null,project_id.eq.${projectId}`).order('name')) as FormTemplate[];
  return rows;
}
export async function loadVersion(templateId: string, version: number) {
  return check(await supabase.from('form_template_versions').select('*').eq('template_id', templateId).eq('version', version).single()) as FormTemplateVersion;
}
export async function loadVersions(templateIds: string[]) {
  if (!templateIds.length) return [] as FormTemplateVersion[];
  return check(await supabase.from('form_template_versions').select('*').in('template_id', templateIds)) as FormTemplateVersion[];
}
export const loadSubmissions = (projectId: string) => fetchAll<FormSubmission>((a, b) => supabase.from('form_submissions').select('*')
  .eq('project_id', projectId).order('submitted_at', { ascending: false }).range(a, b));
export async function loadSubmission(id: string) {
  return check(await supabase.from('form_submissions').select('*').eq('id', id).maybeSingle()) as FormSubmission | null;
}

/** One row per submission, one column per field of the newest version (older versions' extra fields appended). */
export function submissionsCsv(rows: FormSubmission[], schemas: Map<number, FormSchema>, person: (id: string | null) => string): string {
  const cols: { key: string; label: string; sig?: boolean }[] = [];
  const seen = new Set<string>();
  for (const v of [...schemas.keys()].sort((a, b) => b - a)) {
    for (const f of schemas.get(v)!.sections.flatMap((s) => s.fields)) {
      if (f.type === 'photo' || seen.has(f.key)) continue;
      seen.add(f.key);
      cols.push({ key: f.key, label: f.label, sig: f.type === 'signature' });
      if (f.type === 'checklist') { seen.add(`${f.key}__note`); cols.push({ key: `${f.key}__note`, label: `${f.label} — note` }); }
    }
  }
  const head = ['Number', 'Version', 'Status', 'Filled by', 'Filled at', 'Location', 'Failed items', ...cols.map((c) => c.label)];
  const lines = [head.map(csvCell).join(',')];
  for (const r of rows) {
    lines.push([r.number, r.version, r.status, person(r.submitted_by), r.submitted_at, r.location_text ?? '', r.has_failures ? 'Yes' : 'No',
      ...cols.map((c) => (c.sig ? (r.answers[c.key] ? 'Signed' : '') : r.answers[c.key]))]
      .map(csvCell).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}`;
}

export function downloadText(filename: string, text: string, type = 'text/csv;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
