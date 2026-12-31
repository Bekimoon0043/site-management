// Certificate dispute (raise / resolve) and revision of an approved certificate (original kept as superseded).
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Flag, GitBranch } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import type { Lookups } from '../../lib/hooks';
import { dateTime } from '../../lib/format';
import type { ScCertificate } from '../../lib/contract-payments';
import { ELIGIBILITY_LABELS, type LineEligibility, type ScCertificateControls, type ScLineControls } from '../../lib/contract-subcontracts';
import { Badge, Banner, Card, Field, Modal, ReasonModal, toast, useBusy, ErrorBanner } from '../ui';
import { num } from '../../lib/format';
import { scRpc } from './data';

import { L as tx } from '../../lib/i18n';
type Cert = ScCertificate & Partial<ScCertificateControls>;

const PAY_ROLES = ['office_engineer', 'coordinator', 'manager', 'finance', 'admin'];

export function CertificateControls({ c, L, reload }: { c: Cert; L: Lookups; reload: () => void }) {
  const people = L.profiles.filter((p) => PAY_ROLES.includes(p.role) && p.is_active !== false).map((p) => ({ id: p.id, name: p.full_name || L.person(p.id) }));
  const auth = useAuth();
  const nav = useNavigate();
  const role = auth.profile?.role ?? '';
  const [dispute, setDispute] = useState(false);
  const [resolve, setResolve] = useState(false);
  const [revise, setRevise] = useState(false);
  const status = c.status as string;
  const canDispute = ['office_engineer', 'coordinator', 'manager', 'finance', 'admin'].includes(role) && !['paid', 'rejected', 'superseded'].includes(status) && c.dispute_status !== 'open';
  const canResolve = c.dispute_status === 'open' && (c.dispute_owner === auth.profile?.id || ['coordinator', 'manager', 'admin'].includes(role));
  const canRevise = status === 'approved' && ['coordinator', 'manager', 'admin'].includes(role) && c.dispute_status !== 'open';
  const hasInfo = c.dispute_status || c.amends_id || c.superseded_by;
  if (!hasInfo && !canDispute && !canRevise) return null;
  return (
    <Card className="no-print" title={tx('Disputes & revisions')}>
      <div className="stack">
        {status === 'superseded' && c.superseded_by && <Banner tone="info">{tx('Replaced by a revision. This copy is kept for the record.')}{' '}<Link to={`/payments/certificates/${c.superseded_by}`}>{tx('Open the revision')}</Link></Banner>}
        {c.amends_id && <Banner tone="info">{tx('Revision')}{' '}{c.revision_no}{' '}{tx('of an approved certificate')}{c.revision_reason ? `: “${c.revision_reason}”` : ''}. <Link to={`/payments/certificates/${c.amends_id}`}>{tx('Open the original')}</Link></Banner>}
        {c.dispute_status === 'open' && (
          <Banner tone="warn" action={canResolve ? <button onClick={() => setResolve(true)}>{tx('Resolve')}</button> : undefined}>
            <b>{tx('Disputed')}</b> — {c.dispute_reason}. To resolve: {L.person(c.dispute_owner)}{' '}{tx('· raised by')}{' '}{L.person(c.dispute_raised_by)} {dateTime(c.dispute_raised_at)}. It cannot be approved or paid until resolved.
          </Banner>
        )}
        {c.dispute_status === 'resolved' && <p className="small-text muted mt-0">{tx('Dispute resolved')}{' '}{dateTime(c.dispute_resolved_at)} by {L.person(c.dispute_resolved_by)}: “{c.dispute_resolution}{tx('” (was:')}{' '}{c.dispute_reason})</p>}
        <div className="row">
          {canDispute && <button onClick={() => setDispute(true)}><Flag size={14} aria-hidden />{tx('Record a dispute')}</button>}
          {canRevise && <button onClick={() => setRevise(true)}><GitBranch size={14} aria-hidden />{tx('Revise approved certificate')}</button>}
        </div>
        {canRevise && <p className="small-text muted mb-0">{tx('Revising keeps this certificate as “superseded”, reverses its cost and opens a draft copy that goes through the check and approval again. A paid certificate is corrected on the next certificate instead.')}</p>}
      </div>
      {dispute && <DisputeModal c={c} people={people} onClose={() => setDispute(false)} onDone={() => { setDispute(false); reload(); }} />}
      {resolve && <ReasonModal title={`${tx('Resolve the dispute on')} ${c.number}`} label={tx('How was it resolved?')} confirm={tx('Resolve')} onClose={() => setResolve(false)}
        onSubmit={async (text) => { await scRpc('sc_certificate_dispute', { id: c.id, action: 'resolve', text }); toast.success(tx('Dispute resolved')); setResolve(false); reload(); }} />}
      {revise && <ReasonModal title={`${tx('Revise')} ${c.number}`} label={tx('Why is it revised?')} confirm={tx('Revise')} onClose={() => setRevise(false)}
        onSubmit={async (reason) => { const r = await scRpc('revise_sc_certificate', { id: c.id, reason }); toast.success(`${String(r.number)} ${tx('opened as a draft')}`); setRevise(false); nav(`/payments/certificates/${String(r.id)}`); }} />}
    </Card>
  );
}

function DisputeModal({ c, people, onClose, onDone }: { c: Cert; people: { id: string; name: string }[]; onClose: () => void; onDone: () => void }) {
  const auth = useAuth();
  const [text, setText] = useState('');
  const [owner, setOwner] = useState(auth.profile?.id ?? '');
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    await scRpc('sc_certificate_dispute', { id: c.id, action: 'raise', text, owner_id: owner || undefined });
    toast.success(`${c.number} ${tx('marked as disputed')}`);
    onDone();
  });
  return (
    <Modal title={`${tx('Dispute on')} ${c.number}`} onClose={onClose}
      footer={<><button onClick={onClose}>{tx('Cancel')}</button><button className="primary" disabled={busy || !text.trim()} onClick={save}>{busy && <span className="spinner" />}{tx('Record dispute')}</button></>}>
      <ErrorBanner error={error} />
      <Field label={tx('What is disputed')} required><textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder={tx('e.g. Subcontractor claims 950 m3, survey shows 900 m3')} /></Field>
      <Field label={tx('Who resolves it')}>
        <select value={owner} onChange={(e) => setOwner(e.target.value)}>
          {people.map((p) => <option key={p.id} value={p.id}>{p.name}{p.id === auth.profile?.id ? tx(' (me)') : ''}</option>)}
        </select>
      </Field>
    </Modal>
  );
}

const ELIG_TONE: Record<LineEligibility, 'success' | 'warning' | 'danger' | 'neutral'> = { ok: 'success', over_accepted: 'warning', not_inspected: 'danger', not_linked: 'neutral' };
/** Inspection eligibility of a certificate line (recorded on save). */
export function EligibilityCell({ line, unit }: { line: Partial<ScLineControls> | undefined; unit: string }) {
  if (!line?.eligibility) return <span className="muted">—</span>;
  return (
    <span title={tx(ELIGIBILITY_LABELS[line.eligibility])}>
      {line.accepted_qty != null && <>{num(line.accepted_qty, 2)} {unit} </>}
      <Badge tone={ELIG_TONE[line.eligibility]} label={tx(ELIGIBILITY_LABELS[line.eligibility])} icon={null} />
    </span>
  );
}
