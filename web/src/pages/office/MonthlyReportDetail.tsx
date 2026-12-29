// /reports/monthly/:id — one monthly progress report: edit the texts and photos while draft, refresh the figures,
// submit → issue (manager), print / save as PDF. The document itself is components/reports/MonthlyReportSheet.
import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { ImagePlus, Printer, RefreshCw } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { dateTime } from '../../lib/format';
import { withUrls } from '../../lib/photos';
import { MPR_STATUS_LABELS } from '../../lib/contract-reports';
import { Badge, Banner, Card, ErrorBanner, Field, Loading, Modal, Page, ReasonModal, toast, useBusy } from '../../components/ui';
import { MonthlyReportSheet } from '../../components/reports/MonthlyReportSheet';
import { canReport, loadAttachmentsById, loadMonthPhotos, loadReport, monthLabel, reportRpc } from '../../components/reports/data';
import { MPR_TONE } from './MonthlyReports';

export function MonthlyReportDetail() {
  const { id = '' } = useParams();
  const projectId = useProjectId();
  const auth = useAuth();
  const lk = useLookups(projectId);
  const q = useAsync(() => loadReport(id), [id], { key: 'monthly-report' });
  const photosQ = useAsync(async () => withUrls(await loadAttachmentsById(q.data?.r.photo_ids ?? [])), [q.data?.r.photo_ids?.join(',') ?? ''], { key: 'mpr-photos' });
  const [text, setText] = useState<{ summary: string; issues: string; next_steps: string } | null>(null);
  const [dlg, setDlg] = useState<'return' | 'reopen' | 'photos' | null>(null);
  const { busy, error, run } = useBusy();
  const role = auth.profile?.role;

  if (!q.data) {
    return <Page title="Monthly report" breadcrumbs={[{ label: 'Monthly reports', to: '/reports/monthly' }, { label: '…' }]}>
      {q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : <Loading lines={10} />}</Page>;
  }
  const { r, money } = q.data;
  const draft = r.status === 'draft' && canReport(role, 'prepare');
  const t = text ?? { summary: r.summary ?? '', issues: r.issues ?? '', next_steps: r.next_steps ?? '' };
  const dirty = text !== null;
  const save = (extra: { refresh?: boolean; publish_to_client?: boolean; photo_ids?: string[] } = {}) => run(async () => {
    await reportRpc('save_monthly_report', { id: r.id, project_id: r.project_id, ...(dirty ? t : {}), ...extra });
    setText(null);
    toast.success(extra.refresh ? 'Figures refreshed' : 'Saved');
    q.reload();
  });
  const decide = (action: 'submit' | 'issue' | 'return' | 'reopen', comment?: string) => run(async () => {
    if (action === 'submit' && dirty) await reportRpc('save_monthly_report', { id: r.id, project_id: r.project_id, ...t });
    await reportRpc('decide_monthly_report', { id: r.id, action, comment });
    setText(null);
    toast.success({ submit: 'Sent to the manager to issue', issue: 'Report issued', return: 'Returned to draft', reopen: 'Reopened as a new revision' }[action]);
    q.reload();
  });

  return (
    <Page title={`${r.number} · ${monthLabel(r.month)}`} titleExtra={<Badge tone={MPR_TONE[r.status]} label={`${MPR_STATUS_LABELS[r.status]}${r.revision ? ` · rev. ${r.revision}` : ''}`} icon={null} />}
      breadcrumbs={[{ label: 'Monthly reports', to: '/reports/monthly' }, { label: r.number }]}
      actions={<>
        <button onClick={() => window.print()}><Printer size={14} aria-hidden />Print / PDF</button>
        {draft && <button disabled={busy} onClick={() => void save({ refresh: true })}><RefreshCw size={14} aria-hidden />Refresh figures</button>}
        {draft && <button className="primary" disabled={busy} onClick={() => void decide('submit')}>{busy && <span className="spinner" />}Send to manager</button>}
        {r.status === 'submitted' && canReport(role, 'issue') && <>
          <button disabled={busy} onClick={() => setDlg('return')}>Return…</button>
          <button className="primary" disabled={busy} onClick={() => void decide('issue')}>Issue report</button>
        </>}
        {r.status === 'issued' && canReport(role, 'issue') && <button disabled={busy} onClick={() => setDlg('reopen')}>Revise…</button>}
      </>}>
      <div className="stack">
        <div className="no-print stack">
          <ErrorBanner error={error} />
          {r.return_comment && r.status === 'draft' && <Banner tone="warn">{r.revision ? 'Revision reason' : 'Returned'}: “{r.return_comment}”</Banner>}
          {r.status === 'submitted' && <Banner tone="info">Submitted {dateTime(r.submitted_at)} — the figures are frozen; the manager issues or returns it.</Banner>}
          {!money && auth.canSeePrices && r.status !== 'issued' && <Banner tone="info">The financial section is added when someone with price access refreshes or issues the report.</Banner>}
          {draft && (
            <Card title="Your part of the report" sub={`Figures taken ${r.generated_at ? dateTime(r.generated_at) : '—'} — refresh them after late diary entries or progress verification.`}>
              <div className="stack">
                <Field label="Executive summary" required hint="Overall status, progress against plan, main achievements of the month">
                  <textarea rows={5} value={t.summary} onChange={(e) => setText({ ...t, summary: e.target.value })} />
                </Field>
                <Field label="Key issues and concerns" hint="Delays, design information, payments, materials, decisions needed from the client">
                  <textarea rows={4} value={t.issues} onChange={(e) => setText({ ...t, issues: e.target.value })} />
                </Field>
                <Field label="Next steps" hint="Targets and actions for next month (the planned activities are listed automatically)">
                  <textarea rows={3} value={t.next_steps} onChange={(e) => setText({ ...t, next_steps: e.target.value })} />
                </Field>
                <div className="row" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
                  <button className="primary" disabled={busy || !dirty} onClick={() => void save()}>Save text</button>
                  <button disabled={busy} onClick={() => setDlg('photos')}><ImagePlus size={14} aria-hidden />Photos ({r.photo_ids.length})</button>
                  <label className="row" style={{ gap: 6 }}>
                    <input type="checkbox" checked={r.publish_to_client} disabled={busy} onChange={(e) => void save({ publish_to_client: e.target.checked })} />
                    Publish to the client portal when issued (the financial section is never shown to the client)
                  </label>
                </div>
              </div>
            </Card>
          )}
        </div>
        <div className="print-doc">
          <MonthlyReportSheet r={r} money={money} photos={photosQ.data ?? []} projectName={auth.project?.name ?? ''} projectCode={auth.project?.code}
            client={auth.project?.client} companyName={auth.companyName} companyLogo={auth.companyLogo}
            names={{ prepared: lk.data?.person(r.prepared_by) || undefined, issued: lk.data?.person(r.issued_by) || undefined }} />
        </div>
      </div>
      {dlg === 'return' && <ReasonModal title={`Return ${r.number}`} label="What needs changing" onClose={() => setDlg(null)}
        onSubmit={async (c) => { setDlg(null); await decide('return', c); }} />}
      {dlg === 'reopen' && <ReasonModal title={`Revise ${r.number}`} label="Why is the report revised?" onClose={() => setDlg(null)}
        onSubmit={async (c) => { setDlg(null); await decide('reopen', c); }} />}
      {dlg === 'photos' && <PhotoPicker projectId={r.project_id} month={r.month} selected={r.photo_ids} onClose={() => setDlg(null)}
        onSave={async (ids) => { await save({ photo_ids: ids }); setDlg(null); }} />}
    </Page>
  );
}

function PhotoPicker({ projectId, month, selected, onClose, onSave }: {
  projectId: string; month: string; selected: string[]; onClose: () => void; onSave: (ids: string[]) => Promise<void>;
}) {
  const q = useAsync(async () => withUrls(await loadMonthPhotos(projectId, month)), [projectId, month], { key: 'mpr-month-photos' });
  const [sel, setSel] = useState<string[]>(selected);
  const { busy, error, run } = useBusy();
  const toggle = (id: string) => setSel(sel.includes(id) ? sel.filter((x) => x !== id) : sel.length >= 24 ? sel : [...sel, id]);
  return (
    <Modal title={`Photos for ${monthLabel(month)}`} subtitle={`${sel.length} of max. 24 selected — shown in the order you pick them`} size="lg" onClose={onClose}
      footer={<><button onClick={onClose}>Cancel</button><button className="primary" disabled={busy} onClick={() => void run(() => onSave(sel))}>{busy && <span className="spinner" />}Use these photos</button></>}>
      <ErrorBanner error={error ?? q.error} />
      {!q.data ? <Loading lines={4} /> : !q.data.length ? <p className="muted">No photos were uploaded this month. Add them under Site photos or on the records (diary, progress, inspections).</p> : (
        <div className="mpr-photo-pick">
          {q.data.map((p) => (
            <label key={p.id} className={sel.includes(p.id) ? 'on' : undefined} title={p.caption ?? p.file_name ?? ''}>
              <input type="checkbox" checked={sel.includes(p.id)} onChange={() => toggle(p.id)} aria-label={p.caption ?? p.file_name ?? 'Photo'} />
              {p.url ? <img src={p.url} alt={p.caption ?? 'Site photo'} loading="lazy" /> : <div className="mpr-ph-missing">Unavailable</div>}
            </label>
          ))}
        </div>
      )}
    </Modal>
  );
}
