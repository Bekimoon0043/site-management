import { useState } from 'react';
import { L } from '../../lib/i18n';
import { useNavigate } from 'react-router-dom';
import { Bell, CheckCheck, ClipboardList, Flame, Package, TrendingUp } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { check, supabase } from '../../lib/supabase';
import { isExternalRole, type AppNotification } from '../../lib/contract';
import { ago } from '../../lib/format';
import { designLink } from '../design/data';
import { Popover } from '../Popover';
import { Tabs } from '../Tabs';

const ACTIONABLE = new Set(['material_request', 'adjustment', 'stock_count', 'progress_update', 'miv', 'delivery_notice', 'holiday_decision',
  'hse_incident', 'work_permit', 'stop_work', 'hse_action', 'safety_observation', 'rfi', 'submittal', 'meeting_action', 'risk', 'eot_claim', 'contract_notice', 'supplier_invoice', 'petty_cash', 'retention_release',
  'setup_request:schedule', 'setup_request:boq', 'design_review', 'design_transmittal', 'design_change',
  'quality_ncr', 'quality_acceptance', 'quality_measurement']);

/** Where a notification about an entity should take the user. */
/** Consultants and supervisors read quality records on /quality-review, not the internal /quality pages. */
function externalQualityTarget(n: Pick<AppNotification, 'entity_type' | 'entity_id'>, external: boolean): string | null {
  if (!external) return null;
  if (n.entity_type === 'quality_ncr') return n.entity_id ? `/quality-review/ncr/${n.entity_id}` : '/quality-review';
  if (n.entity_type === 'quality_measurement' || n.entity_type === 'quality_acceptance') return '/quality-review';
  return null;
}

export function notificationTarget(n: Pick<AppNotification, 'entity_type' | 'entity_id'>): string | null {
  switch (n.entity_type) {
    case 'material_request': return n.entity_id ? `/requests/${n.entity_id}` : '/requests';
    case 'adjustment': return `/approvals?type=adjustment${n.entity_id ? `&id=${n.entity_id}` : ''}`;
    case 'stock_count': return `/approvals?type=count${n.entity_id ? `&id=${n.entity_id}` : ''}`;
    case 'progress_update': return `/approvals?type=progress${n.entity_id ? `&id=${n.entity_id}` : ''}`;
    case 'miv': return n.entity_id ? `/store?open=${n.entity_id}#miv` : '/store#miv';
    case 'grn': return n.entity_id ? `/store?open=${n.entity_id}#grn` : '/store#grn';
    case 'delivery_notice': return n.entity_id ? `/deliveries?open=${n.entity_id}` : '/deliveries';
    case 'conversation': return n.entity_id ? `/messages?c=${n.entity_id}` : '/messages';
    case 'estimate': return n.entity_id ? `/estimating/${n.entity_id}` : '/estimating';
    case 'budget_version': return '/cost-control#versions';
    case 'design_document': case 'design_review': case 'design_transmittal': case 'design_change': case 'design_folder':
      return designLink(n.entity_type, n.entity_id);
    case 'approval_delegation': return '/preferences';
    case 'holiday_decision': return `/calendar${n.entity_id ? `?decision=${n.entity_id}` : ''}`;
    case 'hse_incident': return '/safety#incidents';
    case 'work_permit': return '/safety#permits';
    case 'stop_work': return '/safety#stops';
    case 'hse_action': return '/safety#actions';
    case 'safety_observation': case 'safety_walk': return '/safety#observations';
    case 'plant_item': return '/plant#maintenance';
    case 'plant_log': return '/plant#log';
    case 'gate_arrival': return '/gate#today';
    case 'site_visitor': return '/gate#visitors';
    case 'commissioning_system': return '/handover#systems';
    case 'handover_pack': return '/handover#packs';
    case 'warranty_claim': return '/handover#claims';
    case 'plant_hire_invoice': return '/plant#hire';
    case 'payment_batch': return '/finance/payments#batches';
    case 'payee_bank_change': return '/approvals';
    case 'fin_advance': return '/finance/advances';
    case 'finance_period': return '/finance/close';
    case 'bank_reconciliation': return '/finance/payments#bank';
    case 'tool_item': return '/store#tools';
    case 'custody_move': return '/custody#todo';
    case 'custody_case': return '/custody#cases';
    case 'project_stage': return '/project-stage';
    case 'quality_ncr': return n.entity_id ? `/quality/ncr/${n.entity_id}` : '/quality#ncrs';
    case 'quality_measurement': case 'quality_acceptance': return '/quality#accepted';
    case 'supplier_invoice': return '/payments/invoices';
    case 'petty_cash': return '/payments/petty-cash';
    case 'rfi': return '/office#rfis';
    case 'submittal': return '/office#submittals';
    case 'meeting_action': return '/office#meetings';
    case 'risk': return '/office#risks';
    case 'eot_claim': return '/office#claims';
    case 'contract_notice': return '/notices';
    case 'retention_release': return '/office/receivables#retention';
    case 'setup_request:schedule': return '/schedule/import';
    case 'setup_request:boq': return '/boq/import';
    default: return null;
  }
}

function iconFor(n: AppNotification) {
  if (n.is_critical) return <Flame size={16} className="danger-text" aria-hidden />;
  if (n.entity_type === 'material_request') return <ClipboardList size={16} aria-hidden />;
  if (n.entity_type === 'progress_update') return <TrendingUp size={16} aria-hidden />;
  return <Package size={16} aria-hidden />;
}

/** One row per record (entity type + id): the newest notification, how many older ones, and the unread ids to clear together. */
function group(list: AppNotification[]) {
  const out: { n: AppNotification; more: number; unreadIds: string[] }[] = [];
  const byKey = new Map<string, (typeof out)[number]>();
  for (const n of list) {
    const key = n.entity_id ? `${n.entity_type}:${n.entity_id}` : n.id;
    const g = byKey.get(key);
    if (g) { g.more += 1; if (!n.read_at) g.unreadIds.push(n.id); continue; }
    const row = { n, more: 0, unreadIds: n.read_at ? [] : [n.id] };
    byKey.set(key, row);
    out.push(row);
  }
  return out;
}

/** Bell + 380px popover: For me / All, unread dots, mark read on click, mark all. Polls 60 s while visible. */
export function Notifications() {
  const auth = useAuth();
  const nav = useNavigate();
  const qc = useQueryClient();
  const uid = auth.session?.user.id;
  const [tab, setTab] = useState<'me' | 'all'>('me');
  const q = useAsync(async () => check(await supabase.from('notifications').select('id, user_id, project_id, title, body, entity_type, entity_id, is_critical, read_at, created_at')
    .eq('user_id', uid!).order('created_at', { ascending: false }).limit(40)) as AppNotification[],
  [uid], { key: 'notifications', enabled: !!uid, refetchInterval: 60_000, staleTime: 30_000 });

  const rows = q.data ?? [];
  const unread = rows.filter((n) => !n.read_at).length;
  const forMe = rows.filter((n) => !n.read_at && (n.is_critical || ACTIONABLE.has(n.entity_type ?? '')));
  const shown = group(tab === 'me' ? forMe : rows);

  const markRead = async (ids?: string[]) => {
    // Optimistic: low-risk toggle (spec §5.20).
    qc.setQueriesData<AppNotification[]>({ queryKey: ['notifications'] }, (old) => old?.map((n) => (!ids || ids.includes(n.id) ? { ...n, read_at: n.read_at ?? new Date().toISOString() } : n)));
    await supabase.rpc('mark_notifications_read', { p: { op_id: crypto.randomUUID(), ...(ids ? { ids } : {}) } });
    void qc.invalidateQueries({ queryKey: ['notifications'] });
  };

  return (
    <Popover align="right" className="notif-pop" trigger={(p) => (
      <button className="icon-btn bell" aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`} title="Notifications" {...p}>
        <Bell size={18} />{unread > 0 && <span className="count">{unread > 99 ? '99+' : unread}</span>}
      </button>
    )}>
      {(close) => (
        <>
          <div className="row" style={{ padding: '8px 12px 0', justifyContent: 'space-between' }}>
            <strong>{L('Notifications')}</strong>
            <button className="link-btn small-text" disabled={!unread} onClick={() => void markRead()}><CheckCheck size={14} aria-hidden /> {L('Mark all read')}</button>
          </div>
          <div style={{ padding: '0 8px' }}>
            <Tabs value={tab} onChange={setTab} tabs={[{ key: 'me', label: L('For me'), count: forMe.length, hot: true }, { key: 'all', label: L('All') }]} />
          </div>
          <div className="popover-scroll">
            {!shown.length && <div className="empty inline">{tab === 'me' ? L("You're all caught up.") : L('No notifications yet.')}</div>}
            {shown.map(({ n, more, unreadIds }) => (
              <button key={n.id} className={`notif-item${unreadIds.length ? '' : ' read'}`} onClick={() => {
                if (unreadIds.length) void markRead(unreadIds);
                const to = externalQualityTarget(n, isExternalRole(auth.profile?.role)) ?? notificationTarget(n);
                close();
                if (to) nav(to);
              }}>
                <span className="unread-dot" aria-hidden />
                {iconFor(n)}
                <span className="grow">
                  <span style={{ display: 'block', fontWeight: unreadIds.length ? 500 : 400 }}>{n.title}</span>
                  {n.body && <span className="small-text muted" style={{ display: 'block' }}>{n.body}</span>}
                  {more > 0 && <span className="small-text muted" style={{ display: 'block' }}>+{more} earlier update{more === 1 ? '' : 's'} on this record</span>}
                </span>
                <span className="when">{ago(n.created_at)}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </Popover>
  );
}
