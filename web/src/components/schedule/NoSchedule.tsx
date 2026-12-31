// Empty state for pages that need the imported schedule (or BoQ). Roles that can import get the button;
// everyone else is told who does it and can notify them (public.request_setup_help, once a day).
import { useState, type ReactNode } from 'react';
import { L } from '../../lib/i18n';
import { Link, useNavigate } from 'react-router-dom';
import { BellRing, Upload } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { supabase } from '../../lib/supabase';
import { Empty, toast } from '../ui';
import { canEditSchedule } from './data';

export function NoSchedule({ topic = 'schedule', title, children }: { topic?: 'schedule' | 'boq'; title?: string; children?: ReactNode }) {
  const auth = useAuth();
  const nav = useNavigate();
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const what = topic === 'schedule' ? 'schedule' : 'BoQ';
  const to = topic === 'schedule' ? '/schedule/import' : '/boq/import';
  if (canEditSchedule(auth.profile?.role)) {
    return (
      <Empty title={title ?? `${L('No')} ${what} ${L('yet')}`} action={<button className="primary" onClick={() => nav(to)}><Upload size={14} aria-hidden />{L('Import')}{' '}{what}</button>}>
        {children ?? (topic === 'schedule' ? L('Import the MS Project schedule — activities, progress and look-ahead all come from it.') : L('Create the BoQ from the schedule columns or from Excel.'))}
      </Empty>
    );
  }
  const ask = async () => {
    if (!auth.projectId) return;
    setBusy(true);
    const { data, error } = await supabase.rpc('request_setup_help', { p: { project_id: auth.projectId, topic } });
    setBusy(false);
    if (error) { toast.error(error.message); return; }
    setSent(true);
    toast.success((data as { sent?: boolean } | null)?.sent === false ? L('Already asked today — they have been notified.') : L('The office engineer and coordinator have been notified.'));
  };
  return (
    <Empty title={title ?? (topic === 'schedule' ? L('No schedule yet') : `${L('No')} ${what} ${L('yet')}`)} action={
      <button className="primary" disabled={busy || sent} onClick={() => void ask()}><BellRing size={14} aria-hidden />{sent ? L('Notified') : L('Notify the office engineer')}</button>}>
      {children ?? <>{L('The office engineer imports the')}{' '}{what}. Until then you can keep the <Link to="/diary">{L('site diary')}</Link>.</>}
    </Empty>
  );
}
