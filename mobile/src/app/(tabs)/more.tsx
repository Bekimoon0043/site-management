// More: everything that isn't a tab — notifications, sync, documents, settings, theme, sign out.
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { router, type Href } from 'expo-router';
import { useApp, useData, useSession } from '../../lib/app';
import { list } from '../../lib/db';
import { ROLE_LABELS, can, type AppNotification } from '../../lib/contract';
import { setThemeMode, space, useTheme, useUiPrefs, type ThemeMode } from '../../theme';
import { Card, Icon, ListRow, Screen, Section, Segmented, Text, confirm, useOutboxCounts, type IconName } from '../../components/ui';
import { kindFor } from '../../components/AppChrome';
import { fieldCounts } from '../../lib/counts';
import { canField } from '../../lib/contract-field';
import { canProcure } from '../../lib/contract-procurement';
import { canControl, ROLE_LABELS_AM } from '../../lib/contract-control';
import { pcCounts } from '../../lib/pc';
import { t as tr, useLocale } from '../../lib/i18n';
import { useDataVersion } from '../../lib/app';
import { canWorkforce } from '../../lib/contract-workforce';
import { wt } from '../../lib/workforce-i18n';
import { mt } from '../../lib/messages-i18n';
import { unreadMessages } from '../../lib/sync-messages';
import { dt } from '../../lib/design-i18n';
import { qt } from '../../lib/quality-i18n';
import { canQuality } from '../../lib/contract-quality';
import { lt } from '../../lib/labour-i18n';
import { canLabour } from '../../lib/contract-labour';
import { canCustody } from '../../lib/contract-custody';
import { canSite } from '../../lib/contract-site';
import { ct } from '../../lib/custody-i18n';
import { gt } from '../../lib/gate-i18n';
import { GATE_CHECKIN_ROLES, VISITOR_ROLES } from '../../lib/contract-handover';
import { dct } from '../../lib/decide-i18n';
import { decideCount } from '../../components/DecideList';
import { myDesignReviews } from '../../components/DesignHome';
import { canFin, showFinance } from '../../lib/finance';
import { ft } from '../../lib/finance-i18n';
import { HANDOVER_VIEW_ROLES } from '../../lib/contract-handover';
import { canSeeNotices } from '../../lib/notices';
import { nt } from '../../lib/notices-i18n';
import { ht } from '../../lib/handover-i18n';
import { canSeeCost } from '../../lib/cost';
import { kt } from '../../lib/cost-i18n';

/** Sections of this screen, most used by field staff first. */
type Group = 'work' | 'store' | 'gate' | 'team' | 'app';
const GROUPS: [Group, string][] = [['work', 'Site work'], ['store', 'Store & purchasing'], ['gate', 'Gate & alerts'], ['team', 'Design & messages'], ['app', 'App']];

/** Order inside a section (field staff use these most); others keep their list order after them. */
const FIRST = ['/site', '/field', '/diary', '/quality', '/custody', '/snags', '/crew', '/site-requests', '/requests', '/acknowledge', '/stock'];
const rank = (h: Href) => { const i = FIRST.indexOf(String(h)); return i < 0 ? 99 : i; };

/** What the external design team (kind 'design') sees here; everything else is internal. */
const DESIGN_KIND_HREFS = new Set(['/design', '/messages', '/notifications', '/sync', '/search', '/settings']);

export default function More() {
  const { profile, project } = useSession();
  const { signOut } = useApp();
  const t = useTheme();
  const { mode } = useUiPrefs();
  const kind = kindFor(profile.role);
  const { pending, failed } = useOutboxCounts();
  const unread = useData(() => list<AppNotification>('notifications', { parent: profile.id }).filter((n) => !n.read_at).length, [profile.id]);
  const field = useData(() => fieldCounts(project.id, profile.id), [project.id, profile.id]);
  const { locale } = useLocale();
  const v = useDataVersion();
  const pc = useData(() => pcCounts(project.id, v), [project.id]);
  const msgUnread = useData(() => unreadMessages(project.id), [project.id]);
  const designWaiting = useData(() => myDesignReviews(project.id, profile.id).length, [project.id, profile.id]);

  const items: { g: Group; icon: IconName; label: string; sub?: string; href: Href; show?: boolean; badge?: string }[] = [
    { g: 'work', icon: 'hard-hat', label: 'Safety & plant', sub: 'Stop work, observations, permits, plant and fuel', href: '/site' as Href,
      show: canSite(profile.role, 'incident.report') || canSite(profile.role, 'plant.log') },
    { g: 'team', icon: 'ruler-square', label: dt('dz.title'), sub: designWaiting ? dt('dz.reviewsN', { n: designWaiting }) : dt('dz.hint'), href: '/design' as Href, show: profile.role !== 'client' },
    { g: 'work', icon: 'check-decagram-outline', label: qt('qa.title'), sub: qt('qa.hint'), href: '/quality' as Href, show: canQuality(profile.role, 'ncr.raise') || canQuality(profile.role, 'measure') },
    { g: 'team', icon: 'forum-outline', label: mt('msg.title'), sub: msgUnread ? mt('msg.unread', { n: msgUnread }) : mt('msg.hint'), href: '/messages' as Href },
    { g: 'team', icon: 'bell-outline', label: tr('title.notifications'), sub: unread ? `${unread} unread` : 'All read', href: '/notifications' },
    { g: 'gate', icon: 'bell-alert-outline', label: tr('title.alerts'), href: '/alerts', show: canControl(profile.role, 'alert.manage'),
      sub: pc.openAlerts ? `${pc.openAlerts} open${pc.criticalAlerts ? ` · ${pc.criticalAlerts} critical` : ''}` : 'No open alerts' },
    { g: 'gate', icon: 'boom-gate-outline', label: tr('gate.passes'), href: '/passes', show: kind !== 'gate' && (canControl(profile.role, 'gatepass.create') || canControl(profile.role, 'gatepass.verify')),
      sub: [pc.pendingExit ? `${pc.pendingExit} ${tr('gate.pendingExit').toLowerCase()}` : null, pc.onLoan ? `${pc.onLoan} ${tr('gate.onLoan').toLowerCase()}` : null, pc.overdue ? `${pc.overdue} ${tr('gate.overdue').toLowerCase()}` : null].filter(Boolean).join(' · ') || undefined },
    { g: 'gate', icon: 'car-outline', label: tr('gate.vehicle'), href: '/gate/vehicle', show: canControl(profile.role, 'vehicle.log') },
    { g: 'gate', icon: 'truck-delivery-outline', label: gt('gt.today'), sub: gt('gt.today.hint'), href: '/gate/today' as Href, show: GATE_CHECKIN_ROLES.includes(profile.role) },
    { g: 'gate', icon: 'account-group-outline', label: gt('gt.visitors'), sub: gt('gt.visitors.hint'), href: '/gate/visitors' as Href, show: VISITOR_ROLES.includes(profile.role) },
    { g: 'gate', icon: 'card-account-details-outline', label: wt('gatew.title'), sub: wt('gatew.hint'), href: '/gate/worker' as Href, show: canWorkforce(profile.role, 'gate.check') },
    { g: 'store', icon: 'truck-delivery-outline', label: tr('home.expected'), href: '/procurement/deliveries', show: canProcure(profile.role, 'po.receive'),
      sub: pc.expected ? `${pc.expected} PO(s)${pc.expectedDelayed ? ` · ${tr('home.delayed', { n: pc.expectedDelayed })}` : ''}` : undefined },
    { g: 'store', icon: 'cart-outline', label: tr('act.purchaseOrders'), href: '/procurement', show: kind === 'procurement' || kind === 'management' },
    { g: 'store', icon: 'tag-outline', label: tr('act.logPrice'), href: '/procurement/price', show: canProcure(profile.role, 'price.log') },
    // Finance controls (M22): same roles as the web Money pages; amounts only where the server lets the person see them.
    { g: 'store', icon: 'cash', label: ft('fc.title'), sub: canFin(profile.role, 'batches') || canFin(profile.role, 'close') ? ft('fc.hint') : ft('fc.hint.mine'),
      href: '/finance' as Href, show: showFinance(profile.role) },
    { g: 'store', icon: 'cart-arrow-down', label: tr('kpi.reorder'), href: '/procurement/reorder', show: canProcure(profile.role, 'reorder.createMr') },
    { g: 'app', icon: 'sync', label: tr('title.sync'), sub: failed ? `${failed} failed · tap to fix` : pending ? `${pending} waiting to sync` : 'Everything synced', href: '/sync' },
    { g: 'store', icon: 'account-clock-outline', label: 'Sign off & confirm deliveries', href: '/acknowledge', show: can(profile.role, 'miv.acknowledge') },
    { g: 'work', icon: 'clipboard-check-outline', label: 'Site & quality', href: '/field', show: kind !== 'procurement' && profile.role !== 'security',
      sub: [field.diaryToday === 'none' && canField(profile.role, 'diary.write') ? "Today's diary not started" : null, field.snagsMine ? `${field.snagsMine} snag(s) for you` : null,
        field.cubesDue ? `${field.cubesDue} cube test(s) due` : null, canField(profile.role, 'diary.sign') && field.diariesToSign ? `${field.diariesToSign} diary(ies) to sign` : null,
        canField(profile.role, 'inspection.perform') && field.inspectionsRequested ? `${field.inspectionsRequested} inspection(s) requested` : null].filter(Boolean).join(' · ') || 'Diary, inspections, snags, pours, cubes, rebar' },
    { g: 'work', icon: 'dump-truck', label: 'Ready-mix trucks to receive', href: '/pours/receive', show: canField(profile.role, 'pour.receiveTruck') && kind === 'store',
      sub: field.trucksAwaiting ? `${field.trucksAwaiting} waiting` : 'None waiting' },
    { g: 'work', icon: 'account-clock-outline', label: wt('wf.title'), sub: wt('wf.hint'), href: '/crew' as Href, show: canWorkforce(profile.role, 'timecard.record') || canWorkforce(profile.role, 'timecard.approve') },
    { g: 'work', icon: 'clipboard-text-outline', label: lt('lb.req'), sub: lt('lb.req.hint'), href: '/site-requests' as Href, show: canLabour(profile.role, 'request.raise') },
    // Roles without the Approvals tab decide custody, quality, safety and leave items here (online).
    { g: 'work', icon: 'check-decagram-outline', label: dct('dc.title'), sub: decideCount(project.id) ? `${decideCount(project.id)} · ${dct('dc.hint')}` : dct('dc.hint'), href: '/decide' as Href,
      show: kind === 'site' || kind === 'store' || kind === 'gate' },
    { g: 'work', icon: 'package-variant-closed', label: ct('cu.title'), sub: ct('cu.hint'), href: '/custody' as Href, show: canCustody(profile.role, 'view') },
    // Web-only modules on the phone, gated like web nav: /handover, /notices, /cost-control (prices.view + role list).
    { g: 'work', icon: 'clipboard-check-outline', label: ht('ho.title'), sub: ht('ho.hint'), href: '/handover' as Href, show: HANDOVER_VIEW_ROLES.includes(profile.role) },
    { g: 'team', icon: 'bell-alert-outline', label: nt('nc.title'), sub: nt('nc.hint'), href: '/notices' as Href, show: canSeeNotices(profile.role) },
    { g: 'store', icon: 'chart-line', label: kt('cc.title'), sub: kt('cc.hint'), href: '/cost' as Href, show: canSeeCost(profile.role) },
    { g: 'work', icon: 'notebook-outline', label: 'Site diary', href: '/diary', show: canField(profile.role, 'diary.write') },
    { g: 'work', icon: 'bug-outline', label: 'Snags', href: '/snags', show: kind !== 'procurement' && profile.role !== 'security', sub: field.snagsOpen ? `${field.snagsOpen} open${field.snagsOverdue ? ` · ${field.snagsOverdue} overdue` : ''}` : undefined },
    { g: 'store', icon: 'clipboard-list-outline', label: 'Requests', href: '/requests', show: kind === 'store' },
    { g: 'store', icon: 'warehouse', label: 'Stock', href: '/stock', show: kind === 'office' || kind === 'management' },
    { g: 'store', icon: 'file-document-multiple-outline', label: 'Store documents', href: '/docs', show: kind !== 'store' },
    { g: 'store', icon: 'chart-gantt', label: 'Elements & progress', href: '/progress', show: kind === 'store' || kind === 'procurement' },
    { g: 'store', icon: 'check-decagram-outline', label: 'Emergency issues', href: '/approvals?tab=emergency', show: kind === 'store' },
    { g: 'store', icon: 'swap-horizontal', label: 'Transfers', href: '/store/transfer', show: can(profile.role, 'transfer.post') },
    { g: 'store', icon: 'counter', label: 'Stock count', href: '/store/count', show: can(profile.role, 'count.submit') },
    { g: 'store', icon: 'keyboard-return', label: 'Return to store', href: '/store/return', show: can(profile.role, 'mrn.post') },
    { g: 'store', icon: 'delete-variant', label: 'Wastage / damage', href: '/store/wastage', show: can(profile.role, 'adjustment.create') },
    { g: 'app', icon: 'magnify', label: tr('title.search'), href: '/search' },
    { g: 'app', icon: 'cog-outline', label: tr('common.settings'), href: '/settings' },
  ];

  return (
    <Screen insetBottom={false}>
      <Card>
        <View style={styles.me}>
          <View style={[styles.avatar, { backgroundColor: t.primaryContainer }]}><Icon name="account-hard-hat-outline" size={28} tone="primary" /></View>
          <View style={styles.flex}>
            <Text variant="titleSm">{profile.full_name}</Text>
            <Text variant="bodySm" tone="muted">{locale === 'am' ? ROLE_LABELS_AM[profile.role] : ROLE_LABELS[profile.role]} · {project.code}</Text>
          </View>
        </View>
      </Card>
      {GROUPS.map(([g, title]) => {
        const rows = items.filter((i) => i.g === g && i.show !== false && (kind !== 'design' || DESIGN_KIND_HREFS.has(String(i.href))))
          .sort((a, b) => rank(a.href) - rank(b.href));
        return rows.length ? (
          <Section key={g} title={title}>
            <Card flush>
              {rows.map((i) => <ListRow key={i.label} id={i.label} title={i.label} subtitle={i.sub} icon={i.icon} chevron onPress={() => router.push(i.href)} />)}
            </Card>
          </Section>
        ) : null;
      })}
      <Section title={tr('set.theme')}>
        <Segmented<ThemeMode> value={mode} onChange={setThemeMode} accessibilityLabel="Theme" options={[
          { value: 'system', label: 'System' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }, { value: 'sunlight', label: 'Outdoor' },
        ]} />
      </Section>
      <Card flush>
        <ListRow id="out" title={tr('common.signOut')} icon="logout" iconTone="danger" onPress={() => {
          const n = pending + failed;
          confirm('Sign out', n ? `${n} change(s) are not synced yet and will be lost if another user signs in on this device.` : 'You will need to sign in again.',
            () => void signOut(), 'Sign out', true);
        }} />
      </Card>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  me: { flexDirection: 'row', alignItems: 'center', gap: space[3] },
  avatar: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
});
