// /forms/entry/:id — one filled form as an A4 sheet with the company logo: answers, photos, signatures,
// approval; approve / return for approvers (not the person who filled it), print.
import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { Printer } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { dateTime } from '../../lib/format';
import { FORM_ROLES, FORM_STATUS_LABELS } from '../../lib/contract-forms';
import { Badge, Banner, Card, ErrorBanner, Loading, Page, ReasonModal, toast, useBusy } from '../../components/ui';
import { FormAnswersView } from '../../components/forms/FormRenderer';
import { formsRpc, loadSubmission, loadTemplates, loadVersion } from '../../components/forms/data';
import { ENTRY_TONE } from './SiteForms';
import '../../components/forms/forms.css';

import { L } from '../../lib/i18n';
export function FormEntry() {
  const { id = '' } = useParams();
  const projectId = useProjectId();
  const auth = useAuth();
  const lk = useLookups(projectId);
  const q = useAsync(async () => {
    const s = await loadSubmission(id);
    if (!s) throw new Error('Form entry not found');
    const [tpls, ver] = await Promise.all([loadTemplates(s.project_id), loadVersion(s.template_id, s.version)]);
    return { s, tpl: tpls.find((t) => t.id === s.template_id) ?? null, ver };
  }, [id], { key: 'form-entry' });
  const [ret, setRet] = useState(false);
  const { busy, error, run } = useBusy();
  if (!q.data) return <Page title={L("Form")} breadcrumbs={[{ label: L("Site forms"), to: '/forms#entries' }, { label: '…' }]}>{q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : <Loading lines={8} />}</Page>;
  const { s, tpl, ver } = q.data;
  const canDecide = s.status === 'submitted' && !!auth.profile?.role && (FORM_ROLES.approve as readonly string[]).includes(auth.profile.role)
    && (s.submitted_by !== auth.profile.id || auth.profile.role === 'admin');
  const approve = () => void run(async () => { await formsRpc('form_action', { submission_id: s.id, action: 'approve' }); toast.success(`${s.number} ${L("approved")}`); q.reload(); });
  return (
    <Page title={`${tpl?.name ?? 'Form'} · ${s.number}`} titleExtra={<Badge tone={ENTRY_TONE[s.status]} label={L(FORM_STATUS_LABELS[s.status])} icon={null} />}
      breadcrumbs={[{ label: L("Site forms"), to: '/forms#entries' }, { label: s.number }]}
      actions={<>
        <button onClick={() => window.print()}><Printer size={14} aria-hidden />{L("Print")}</button>
        {canDecide && <button disabled={busy} onClick={() => setRet(true)}>{L("Return…")}</button>}
        {canDecide && <button className="primary" disabled={busy} onClick={approve}>{busy && <span className="spinner" />}{L("Approve")}</button>}
      </>}>
      <ErrorBanner error={error} />
      {s.has_failures && <Banner tone="error">{L("Some checklist items failed — see the notes in red.")}</Banner>}
      {s.decision_comment && <Banner tone={s.status === 'returned' ? 'warn' : 'info'}>{s.status === 'returned' ? L("Returned") : L("Comment")}: “{s.decision_comment}”</Banner>}
      <Card className="print-doc">
        <div className="form-sheet-head">
          {auth.companyLogo ? <img src={auth.companyLogo} alt={auth.companyName} /> : <strong>{auth.companyName}</strong>}
          <div className="t"><h2>{tpl?.name ?? L("Site form")}</h2><div className="muted small-text">{tpl?.code}{' '}{L("· version")}{' '}{s.version}</div></div>
          <strong>{s.number}</strong>
        </div>
        <div className="form-sheet-meta">
          <div><span className="muted">{L("Project:")}</span> {auth.project?.code} · {auth.project?.name}</div>
          <div><span className="muted">{L("Location:")}</span> {s.location_text ?? '—'}</div>
          <div><span className="muted">{L("Filled:")}</span> {dateTime(s.submitted_at)} · {lk.data?.person(s.submitted_by) ?? ''}</div>
        </div>
        <FormAnswersView schema={ver.schema} answers={s.answers} entryId={s.id} projectId={s.project_id} />
        <div className="form-sheet-sign">
          <div>{L("Filled by:")}{' '}{lk.data?.person(s.submitted_by) ?? ''} · {dateTime(s.submitted_at)}</div>
          <div>{tpl?.needs_approval ? <>{L("Approved by:")}{' '}{s.status === 'approved' ? `${lk.data?.person(s.decided_by) ?? ''} · ${dateTime(s.decided_at)}` : '—'}</> : L("No approval step")}</div>
        </div>
      </Card>
      {ret && <ReasonModal title={`${L("Return")} ${s.number}`} label={L("What needs correcting")} confirm="Return" onClose={() => setRet(false)}
        onSubmit={async (comment) => { await formsRpc('form_action', { submission_id: s.id, action: 'return', comment }); setRet(false); toast.success(`${s.number} ${L("returned")}`); q.reload(); }} />}
    </Page>
  );
}
