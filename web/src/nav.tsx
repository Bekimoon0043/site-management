import { lazy, type ComponentType } from 'react';
import {
  BarChart3, Boxes, CheckCheck, ClipboardList, FileClock, Hammer, LayoutDashboard, Layers, Package, Settings as SettingsIcon, TrendingUp, Users as UsersIcon,
  ShoppingCart, ChartLine, Wallet, Truck,
  BookOpen, ClipboardCheck, Cylinder, Spline, DoorOpen, TriangleAlert, Scan, CircleUser,
  ChartGantt, FileUp, FileSpreadsheet, ClipboardPen,
  Gauge, CalendarRange, CalendarCheck, Coins, Receipt,
  HandCoins, UsersRound, Landmark, Images, CalendarDays,
  HardHat, Forklift, Sunrise, Map as MapIcon,
  ShieldCheck, ListChecks, FileText,
  IdCard, Clock4, UserCheck, CalendarClock,
  MessagesSquare, PenTool, KeyRound,
  PackageCheck,
  Calculator,
  ListTree, Banknote,
  BellRing,
} from 'lucide-react';
import { EXTERNAL_ROLES, isExternalRole, type Action, type AppRole } from './lib/contract';

/**
 * Route chunks. `load` is reused for hover prefetch, so hovering a nav link warms the chunk.
 * New pages: add a loader here, a NAV entry below and a <Route> in App.tsx.
 */
export const loaders = {
  Dashboard: () => import('./pages/Dashboard'),
  Messages: () => import('./pages/messages/Messages'),
  MyDay: () => import('./components/MyDay'),
  Approvals: () => import('./pages/Approvals'),
  Requests: () => import('./pages/Requests'),
  RequestDetail: () => import('./pages/RequestDetail'),
  Deliveries: () => import('./pages/flows/Deliveries'),
  Store: () => import('./pages/Store'),
  Progress: () => import('./pages/Progress'),
  Elements: () => import('./pages/Elements'),
  Materials: () => import('./pages/Materials'),
  Reports: () => import('./pages/Reports'),
  Setup: () => import('./pages/Setup'),
  Users: () => import('./pages/Users'),
  Settings: () => import('./pages/Settings'),
  Audit: () => import('./pages/Audit'),
  // Procurement & cost (pages/procurement/*)
  Procurement: () => import('./pages/procurement/Procurement'),
  RfqDetail: () => import('./pages/procurement/RfqDetail'),
  PoDetail: () => import('./pages/procurement/PoDetail'),
  PoEdit: () => import('./pages/procurement/PoEdit'),
  PriceIntel: () => import('./pages/procurement/PriceIntel'),
  CostControl: () => import('./pages/procurement/CostControl'),
  // Field & quality (pages/field/*) and site control & comms (pages/control/*)
  SiteDiaries: () => import('./pages/field/Diary'),
  Quality: () => import('./pages/field/Quality'),
  InspectionDetail: () => import('./pages/field/InspectionDetail'),
  NcrDetail: () => import('./pages/field/NcrDetail'),
  QualityExternal: () => import('./pages/field/QualityExternal'),
  Concrete: () => import('./pages/field/Concrete'),
  PourDetail: () => import('./pages/field/PourDetail'),
  Rebar: () => import('./pages/field/Rebar'),
  Safety: () => import('./pages/site/Safety'),
  Plant: () => import('./pages/site/Plant'),
  Workers: () => import('./pages/workforce/Workers'),
  TimeCards: () => import('./pages/workforce/TimeCards'),
  WorkerCheck: () => import('./pages/workforce/WorkerCheck'),
  SiteCustody: () => import('./pages/custody/SiteCustody'),
  LabourAdmin: () => import('./pages/workforce/LabourAdmin'),
  ProjectStage: () => import('./pages/project/ProjectStage'),
  SiteForms: () => import('./pages/forms/SiteForms'),
  FormEntry: () => import('./pages/forms/FormEntry'),
  Bonds: () => import('./pages/registers/Bonds'),
  Gate: () => import('./pages/control/Gate'),
  GatePassDetail: () => import('./pages/control/GatePassDetail'),
  Handover: () => import('./pages/handover/Handover'),
  Alerts: () => import('./pages/control/Alerts'),
  QrLabels: () => import('./pages/control/QrLabels'),
  Preferences: () => import('./pages/control/Preferences'),
  // Planning (pages/schedule/*)
  Schedule: () => import('./pages/schedule/Schedule'),
  ScheduleImport: () => import('./pages/schedule/ScheduleImport'),
  BoqImport: () => import('./pages/boq/BoqImport'),
  Estimating: () => import('./pages/estimating/Estimating'),
  EstimateDetail: () => import('./pages/estimating/EstimateDetail'),
  DailyProgress: () => import('./pages/schedule/DailyProgress'),
  // Planning: earned value + costs (pages/evm/*) and the monthly tasks window (pages/lookahead/*)
  Evm: () => import('./pages/evm/Evm'),
  EvmPeriods: () => import('./pages/evm/Periods'),
  Costs: () => import('./pages/evm/Costs'),
  Billing: () => import('./pages/billing/Billing'),
  Subcontracts: () => import('./pages/payments/Subcontracts'),
  CertificateDetail: () => import('./pages/payments/CertificateDetail'),
  Payroll: () => import('./pages/payments/Payroll'),
  PayrollDetail: () => import('./pages/payments/PayrollDetail'),
  Finance: () => import('./pages/payments/Finance'),
  PaymentBatches: () => import('./pages/payments/PaymentBatches'),
  Advances: () => import('./pages/payments/Advances'),
  MonthClose: () => import('./pages/payments/MonthClose'),
  SupplierInvoices: () => import('./pages/payments/SupplierInvoices'),
  PettyCash: () => import('./pages/payments/PettyCash'),
  IpcDetail: () => import('./pages/billing/IpcDetail'),
  Lookahead: () => import('./pages/lookahead/Lookahead'),
  Photos: () => import('./pages/Photos'),
  Drawings: () => import('./pages/drawings/Drawings'),
  Design: () => import('./pages/design/Design'),
  DesignDocument: () => import('./pages/design/DesignDocument'),
  DesignAccess: () => import('./pages/design/AccessControl'),
  ProjectCalendar: () => import('./pages/schedule/ProjectCalendar'),
  ContractAdmin: () => import('./pages/office/ContractAdmin'),
  Notices: () => import('./pages/office/Notices'),
  Receivables: () => import('./pages/office/Receivables'),
  OfficePortfolio: () => import('./pages/office/OfficePortfolio'),
  ClientPortal: () => import('./pages/ClientPortal'),
  MonthlyReports: () => import('./pages/office/MonthlyReports'),
  MonthlyReportDetail: () => import('./pages/office/MonthlyReportDetail'),
  CostCodes: () => import('./pages/setupdata/CostCodes'),
  ExchangeRates: () => import('./pages/setupdata/ExchangeRates'),
};

/** lazy() for a named export. */
export function lazyNamed<M, K extends keyof M>(load: () => Promise<M>, name: K) {
  return lazy(() => load().then((m) => ({ default: m[name] as unknown as ComponentType })));
}

export type NavGroup = 'Today' | 'Site work' | 'Materials' | 'Quality & safety' | 'People & plant' | 'Planning' | 'Contracts' | 'Money' | 'Admin';
export type CountKey = 'approvals' | 'store' | 'progress' | 'procurement' | 'alerts' | 'messages';

export interface NavItem {
  to: string;
  label: string;
  group: NavGroup;
  icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
  needsProject?: boolean;
  /** Visible when the role can do ANY of these (hidden, not disabled, otherwise). */
  anyOf?: Action[];
  /** Explicit role allow-list (spec §1.2) — checked in addition to anyOf. */
  roles?: AppRole[];
  count?: CountKey;
  load: () => Promise<unknown>;
  /** Extra palette entries ("Store › Bin card"). */
  tabs?: { label: string; hash: string }[];
  /** Two-key shortcut after G (G D = dashboard). */
  key?: string;
  /** Allowed route (and palette entry) but not listed in the sidebar — reached from buttons on its parent page. */
  sidebar?: false;
}

const ALL_BUT_FIELD: AppRole[] = ['office_engineer', 'coordinator', 'manager', 'procurement', 'admin'];
/**
 * Sidebar/route roles for the field & control pages = union of the roles allowed by contract-field
 * FIELD_PERMS (canField) / contract-control PERMS_CONTROL (canControl) for the listed actions. Kept as
 * literals so those modules (permission maps, QR/HMAC tables) stay out of the initial bundle; every page
 * re-checks each action with canField()/canControl(), and the database enforces the same rules.
 */
const MGMT_ROLES: AppRole[] = ['coordinator', 'manager', 'admin'];
const FIELD_ROLES = {
  diary: ['site_engineer', 'office_engineer', ...MGMT_ROLES], // diary.write ∪ diary.sign
  quality: ['site_engineer', 'office_engineer', ...MGMT_ROLES], // inspection.* ∪ snag.*
  concrete: ['store_keeper', 'site_engineer', 'office_engineer', ...MGMT_ROLES], // pour.write ∪ pour.receiveTruck ∪ cube.results ∪ mix.edit
  rebar: ['store_keeper', 'site_engineer', 'office_engineer', ...MGMT_ROLES], // bbs.edit ∪ pour.write, + store (issues by Ø)
} satisfies Record<string, AppRole[]>;
const CONTROL_ROLES = {
  gate: ['security', 'store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'], // gatepass.create ∪ gatepass.verify ∪ vehicle.log
  alerts: ['coordinator', 'manager', 'admin'], // alert.manage
  qr: ['store_keeper', 'office_engineer', 'coordinator', 'manager', 'admin'], // qr.register
} satisfies Record<string, AppRole[]>;

export const NAV: NavItem[] = [
  { to: '/client', label: 'Project progress', group: 'Today', icon: LayoutDashboard, needsProject: true, load: loaders.ClientPortal,
    roles: ['client'] },
  { to: '/my-day', label: 'My day', group: 'Today', icon: Sunrise, needsProject: true, load: loaders.MyDay, key: 'h',
    roles: ['site_engineer', 'office_engineer', 'store_keeper'] },
  { to: '/', label: 'Dashboard', group: 'Today', icon: LayoutDashboard, needsProject: true, load: loaders.Dashboard, key: 'd' },
  // Project communications: every role (the database decides which conversations each person reads).
  { to: '/messages', label: 'Messages', group: 'Today', icon: MessagesSquare, needsProject: true, load: loaders.Messages, key: 'k', count: 'messages',
    roles: ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'admin', 'security', 'finance', 'client',
      'architect', 'consultant', 'supervisor'],
    tabs: [{ label: 'Letters', hash: 'letters' }] },
  { to: '/office/portfolio', label: 'All projects', group: 'Today', icon: LayoutDashboard, load: loaders.OfficePortfolio,
    roles: ['office_engineer', 'coordinator', 'manager', 'admin'] },
  { to: '/approvals', label: 'Approvals', group: 'Today', icon: CheckCheck, needsProject: true, count: 'approvals', key: 'a', load: loaders.Approvals },
  { to: '/requests', label: 'Requests', group: 'Materials', icon: ClipboardList, needsProject: true, load: loaders.Requests, key: 'r' },
  { to: '/deliveries', label: 'Deliveries', group: 'Materials', icon: Truck, needsProject: true, load: loaders.Deliveries,
    roles: ['store_keeper', 'procurement', 'coordinator', 'manager', 'admin', 'security'] },
  { to: '/store', label: 'Store', group: 'Materials', icon: Boxes, needsProject: true, count: 'store', load: loaders.Store, key: 's',
    tabs: [
      { label: 'Stock balance', hash: 'balances' }, { label: 'Low stock', hash: 'low' }, { label: 'Bin card', hash: 'bincard' },
      { label: 'Incoming orders', hash: 'incoming' }, { label: 'Receipts (GRN)', hash: 'grn' }, { label: 'Issues (MIV)', hash: 'miv' }, { label: 'Returns (MRN)', hash: 'mrn' },
      { label: 'Transfers', hash: 'transfers' }, { label: 'Adjustments', hash: 'adjustments' }, { label: 'Stock counts', hash: 'counts' },
      { label: 'Emergency issues', hash: 'emergency' },
    ] },
  { to: '/custody', label: 'Site custody', group: 'Materials', icon: PackageCheck, needsProject: true, load: loaders.SiteCustody,
    roles: ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin', 'store_keeper', 'procurement', 'finance'],
    tabs: [{ label: 'On site', hash: 'site' }, { label: 'To do', hash: 'todo' }, { label: 'Use vs allowed', hash: 'usage' }, { label: 'Discrepancies', hash: 'cases' }] },
  { to: '/progress', label: 'Progress', group: 'Site work', icon: TrendingUp, needsProject: true, count: 'progress', load: loaders.Progress,
    roles: ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'],
    tabs: [{ label: 'By block / level', hash: 'rollup' }, { label: 'Elements', hash: 'elements' }, { label: 'Delay report', hash: 'delays' }, { label: 'Verification', hash: 'verify' }, { label: 'S-curve', hash: 'scurve' }] },
  { to: '/procurement', label: 'Procurement', group: 'Materials', icon: ShoppingCart, needsProject: true, count: 'procurement', load: loaders.Procurement, key: 'o',
    roles: ['procurement', 'coordinator', 'manager', 'admin'],
    tabs: [{ label: 'Purchase requests to accept / source', hash: 'prs' }, { label: 'Needs sourcing', hash: 'needs' }, { label: 'RFQs', hash: 'rfqs' }, { label: 'Purchase orders', hash: 'pos' }, { label: 'Expected deliveries', hash: 'deliveries' }, { label: 'Reorder suggestions', hash: 'reorder' }] },
  // Every project member; what each one sees follows the record type (app.attachment_visible).
  { to: '/photos', label: 'Site photos', group: 'Site work', icon: Images, needsProject: true, load: loaders.Photos },
  // Drawings with pins (contract-drawings DRAWING_ROLES): every internal project role views; the DB enforces who pins / uploads.
  // Design (20261228000011_design.sql): every internal role and the external design team; what each sees is per folder (Design access).
  { to: '/design', label: 'Design', group: 'Site work', icon: PenTool, needsProject: true, load: loaders.Design,
    roles: ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'security', 'finance', 'admin', ...EXTERNAL_ROLES],
    tabs: [{ label: 'My reviews', hash: 'reviews' }, { label: 'Transmittals', hash: 'transmittals' }, { label: 'Design changes', hash: 'changes' }] },
  { to: '/design/access', label: 'Design access', group: 'Admin', icon: KeyRound, needsProject: true, load: loaders.DesignAccess, roles: ['admin'] },
  { to: '/drawings', label: 'Drawings', group: 'Site work', icon: MapIcon, needsProject: true, load: loaders.Drawings,
    roles: ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'security', 'finance', 'admin'] },
  { to: '/diary', label: 'Site diary', group: 'Site work', icon: BookOpen, needsProject: true, load: loaders.SiteDiaries, key: 'y',
    roles: FIELD_ROLES.diary },
  { to: '/quality', label: 'Quality', group: 'Quality & safety', icon: ClipboardCheck, needsProject: true, load: loaders.Quality, key: 'q',
    roles: FIELD_ROLES.quality,
    tabs: [{ label: 'Inspections', hash: 'inspections' }, { label: 'Accepted quantities', hash: 'accepted' }, { label: 'NCRs', hash: 'ncrs' },
      { label: 'Snag list', hash: 'snags' }, { label: 'Test plans (ITP)', hash: 'itps' }, { label: 'Checklist templates', hash: 'templates' }] },
  { to: '/concrete', label: 'Concrete', group: 'Site work', icon: Cylinder, needsProject: true, load: loaders.Concrete, key: 'c',
    roles: FIELD_ROLES.concrete,
    tabs: [{ label: 'Pours', hash: 'pours' }, { label: 'Cubes due', hash: 'cubes' }, { label: 'Mix designs', hash: 'mixes' }] },
  { to: '/rebar', label: 'Rebar & BBS', group: 'Site work', icon: Spline, needsProject: true, load: loaders.Rebar,
    roles: FIELD_ROLES.rebar,
    tabs: [{ label: 'Bar bending schedules', hash: 'schedules' }, { label: 'Rebar reconciliation', hash: 'reconciliation' }, { label: 'Import BBS from Excel', hash: 'import' }] },
  // Site operations (contract-site SITE_PERMS): everyone on the project reads; incidents may be reported by anyone.
  // Site forms (contract-forms FORM_ROLES): every project member fills; office engineer / management build and approve.
  { to: '/forms', label: 'Site forms', group: 'Site work', icon: ListChecks, needsProject: true, load: loaders.SiteForms,
    roles: ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'security', 'finance', 'admin'],
    tabs: [{ label: 'Fill a form', hash: 'fill' }, { label: 'Filled forms', hash: 'entries' }, { label: 'Form templates', hash: 'templates' }] },
  { to: '/forms/entry', label: 'Form entry', group: 'Site work', icon: ListChecks, needsProject: true, sidebar: false, load: loaders.FormEntry,
    roles: ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'security', 'finance', 'admin'] },
  { to: '/safety', label: 'Safety', group: 'Quality & safety', icon: HardHat, needsProject: true, load: loaders.Safety,
    roles: ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'security', 'finance', 'admin'],
    tabs: [{ label: 'Stop-work', hash: 'stops' }, { label: 'Corrective actions', hash: 'actions' }, { label: 'Observations & walks', hash: 'observations' }, { label: 'Incidents & near misses', hash: 'incidents' }, { label: 'Permits to work', hash: 'permits' }, { label: 'Toolbox talks', hash: 'toolbox' }] },
  { to: '/handover', label: 'Commissioning & handover', group: 'Quality & safety', icon: PackageCheck, needsProject: true, load: loaders.Handover,
    roles: ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin', 'store_keeper', 'procurement', 'finance'],
    tabs: [{ label: 'Systems', hash: 'systems' }, { label: 'Handover packs', hash: 'packs' }, { label: 'Warranty claims', hash: 'claims' }] },
  { to: '/plant', label: 'Plant & equipment', group: 'People & plant', icon: Forklift, needsProject: true, load: loaders.Plant,
    roles: ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'finance', 'admin'],
    tabs: [{ label: 'Daily log', hash: 'log' }, { label: 'Bookings', hash: 'bookings' }, { label: 'Fuel', hash: 'fuel' }, { label: 'Service & repairs', hash: 'maintenance' },
      { label: 'Hire & cost', hash: 'hire' }, { label: 'Machines', hash: 'register' }] },
  // Workforce (contract-workforce WF_PERMS): register & time cards for site / office roles; the guard checks workers at the gate.
  { to: '/workers', label: 'Workers', group: 'People & plant', icon: IdCard, needsProject: true, load: loaders.Workers,
    roles: ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'finance', 'admin'],
    tabs: [{ label: 'Register', hash: 'register' }, { label: 'Certificates by trade', hash: 'trades' }] },
  { to: '/time-cards', label: 'Time cards', group: 'People & plant', icon: Clock4, needsProject: true, load: loaders.TimeCards,
    roles: ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'finance', 'admin'],
    tabs: [{ label: 'Time cards', hash: 'cards' }, { label: 'Crews', hash: 'crews' }, { label: 'Man-days by task', hash: 'productivity' }] },
  // Labour admin (contract-labour LABOUR_PERMS): leave, roster vs actual, pay corrections (payment roles), site requests (all site staff).
  { to: '/labour', label: 'Leave, roster & requests', group: 'People & plant', icon: CalendarClock, needsProject: true, load: loaders.LabourAdmin,
    roles: ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'security', 'finance', 'admin'],
    tabs: [{ label: 'Leave', hash: 'leave' }, { label: 'Roster vs actual', hash: 'roster' }, { label: 'Pay corrections', hash: 'corrections' }, { label: 'Site requests', hash: 'requests' }] },
  { to: '/gate/workers', label: 'Worker check at gate', group: 'People & plant', icon: UserCheck, needsProject: true, load: loaders.WorkerCheck,
    roles: ['security', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'] },
  // Planning: everyone on the project reads the schedule; office engineer + management import / link / baseline (contract-schedule SCHEDULE_PERMS).
  { to: '/schedule', label: 'Schedule', group: 'Planning', icon: ChartGantt, needsProject: true, load: loaders.Schedule, key: 't',
    roles: ['site_engineer', 'store_keeper', 'office_engineer', 'coordinator', 'manager', 'procurement', 'admin'],
    tabs: [{ label: 'Gantt', hash: 'gantt' }, { label: 'Table', hash: 'table' }, { label: 'BoQ progress', hash: 'boq' }, { label: 'Baselines', hash: 'baselines' }] },
  { to: '/schedule/import', label: 'Import schedule', group: 'Planning', icon: FileUp, needsProject: true, sidebar: false, load: loaders.ScheduleImport,
    roles: ['office_engineer', 'coordinator', 'manager', 'admin'] },
  { to: '/boq/import', label: 'Import BoQ', group: 'Planning', icon: FileSpreadsheet, needsProject: true, sidebar: false, load: loaders.BoqImport,
    roles: ['office_engineer', 'coordinator', 'manager', 'admin'] },
  // Estimating / rate analysis (contract-estimating ESTIMATE_ROLES): price roles only; manager freezes the baseline.
  { to: '/estimating', label: 'Estimating', group: 'Planning', icon: Calculator, needsProject: true, anyOf: ['prices.view'], load: loaders.Estimating,
    roles: ['office_engineer', 'coordinator', 'manager', 'procurement', 'finance', 'admin'],
    tabs: [{ label: 'Items & rates', hash: 'items' }, { label: 'Additions & prices', hash: 'additions' }, { label: 'Compare versions', hash: 'compare' }] },
  { to: '/daily-progress', label: 'Daily progress', group: 'Site work', icon: ClipboardPen, needsProject: true, load: loaders.DailyProgress, key: 'i',
    roles: ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'] },
  // Project calendar: every member reads it; editing is split by role in the RPCs (contract-calendar CALENDAR_ROLES).
  { to: '/calendar', label: 'Project calendar', group: 'Planning', icon: CalendarDays, needsProject: true, load: loaders.ProjectCalendar,
    roles: ['site_engineer', 'store_keeper', 'office_engineer', 'coordinator', 'manager', 'procurement', 'finance', 'security', 'admin'] },
  // Contractual notice register (contract-notices NOTICE_ROLES; site engineers read it).
  { to: '/notices', label: 'Notices & deadlines', group: 'Contracts', icon: BellRing, needsProject: true, load: loaders.Notices,
    roles: ['office_engineer', 'coordinator', 'manager', 'site_engineer', 'admin'] },
  { to: '/office', label: 'Contract admin', group: 'Contracts', icon: FileClock, needsProject: true, load: loaders.ContractAdmin,
    tabs: [{ label: 'RFIs & instructions', hash: 'rfis' }, { label: 'Documents', hash: 'documents' }, { label: 'Submittals', hash: 'submittals' },
      { label: 'Meetings & actions', hash: 'meetings' }, { label: 'Risks & issues', hash: 'risks' }, { label: 'EOT / delay claims', hash: 'claims' }] },
  // Monthly progress report (contract-reports REPORT_ROLES); clients read issued reports published to them.
  { to: '/reports/monthly', label: 'Monthly report', group: 'Planning', icon: FileText, needsProject: true, load: loaders.MonthlyReports,
    roles: ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'finance', 'admin', 'client'] },
  // Bonds, guarantees & insurance (contract-forms SECURITY_ROLES): amounts only with price access.
  { to: '/bonds', label: 'Bonds & insurance', group: 'Contracts', icon: ShieldCheck, needsProject: true, load: loaders.Bonds,
    roles: ['office_engineer', 'coordinator', 'manager', 'finance', 'procurement', 'admin'] },
  { to: '/office/receivables', label: 'Receivables', group: 'Contracts', icon: Receipt, needsProject: true, anyOf: ['prices.view'], load: loaders.Receivables,
    roles: ['office_engineer', 'coordinator', 'manager', 'finance', 'admin'],
    tabs: [{ label: 'Receivables ageing', hash: 'ageing' }, { label: 'Retention release', hash: 'retention' }] },
  // Monthly tasks window: LA_PERMS (contract-lookahead); EVM: money for price roles, progress-only otherwise.
  { to: '/lookahead', label: 'Monthly tasks', group: 'Planning', icon: CalendarRange, needsProject: true, load: loaders.Lookahead, key: 'l',
    roles: ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'admin'],
    tabs: [{ label: 'Material needs', hash: 'materials' }, { label: 'Weekly plan', hash: 'weekly' }, { label: 'Reliability (PPC)', hash: 'reliability' }] },
  { to: '/evm', label: 'Earned value', group: 'Planning', icon: Gauge, needsProject: true, load: loaders.Evm, key: 'n',
    roles: ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'admin'] },
  { to: '/evm/periods', label: 'Progress periods', group: 'Planning', icon: CalendarCheck, needsProject: true, sidebar: false, load: loaders.EvmPeriods,
    roles: ['office_engineer', 'coordinator', 'manager', 'admin'] },
  { to: '/costs', label: 'Actual costs', group: 'Money', icon: Coins, needsProject: true, load: loaders.Costs, anyOf: ['prices.view'],
    roles: ['office_engineer', 'coordinator', 'manager', 'procurement', 'admin'],
    tabs: [{ label: 'Resource usage', hash: 'usage' }, { label: 'Cost rates', hash: 'rates' }, { label: 'Coverage', hash: 'coverage' }] },
  { to: '/gate', label: 'Gate & vehicles', group: 'Materials', icon: DoorOpen, needsProject: true, load: loaders.Gate, key: 'v',
    roles: CONTROL_ROLES.gate,
    tabs: [{ label: "Today's deliveries", hash: 'today' }, { label: 'Visitors', hash: 'visitors' }, { label: 'Gate passes', hash: 'passes' }, { label: 'Vehicle log', hash: 'vehicles' }, { label: 'Exit checks', hash: 'events' }, { label: 'Reports', hash: 'reports' }] },
  { to: '/alerts', label: 'Alerts', group: 'Quality & safety', icon: TriangleAlert, needsProject: true, count: 'alerts', load: loaders.Alerts, key: 'w',
    roles: CONTROL_ROLES.alerts, tabs: [{ label: 'Alert rules', hash: 'rules' }] },
  { to: '/qr-labels', label: 'QR labels', group: 'Materials', icon: Scan, needsProject: true, load: loaders.QrLabels,
    roles: CONTROL_ROLES.qr },
  { to: '/elements', label: 'Elements & BoQ', group: 'Planning', icon: Layers, needsProject: true, anyOf: ['master.edit'], load: loaders.Elements, key: 'e',
    tabs: [{ label: 'Take-off quantities', hash: 'takeoffs' }, { label: 'BoQ items', hash: 'boq' }, { label: 'Import from Excel', hash: 'import' }] },
  { to: '/materials', label: 'Materials', group: 'Materials', icon: Package, roles: ALL_BUT_FIELD, load: loaders.Materials, key: 'm',
    tabs: [{ label: 'Prices', hash: 'prices' }, { label: 'Suppliers', hash: 'suppliers' }, { label: 'Import materials', hash: 'import' }] },
  { to: '/reports', label: 'Other reports', group: 'Planning', icon: BarChart3, needsProject: true, roles: ALL_BUT_FIELD, load: loaders.Reports },
  { to: '/prices', label: 'Price history', group: 'Money', icon: ChartLine, needsProject: true, anyOf: ['prices.view'], load: loaders.PriceIntel },
  { to: '/cost-control', label: 'Cost control', group: 'Money', icon: Wallet, needsProject: true, anyOf: ['prices.view'], roles: ['coordinator', 'manager', 'procurement', 'admin'], load: loaders.CostControl,
    tabs: [{ label: 'Forecast', hash: 'forecast' }, { label: 'Budget versions', hash: 'versions' }, { label: 'Variances', hash: 'variances' }, { label: 'Material budget', hash: 'lines' }, { label: 'Open orders', hash: 'commitments' }] },
  // Payments (contract-payments PAYMENT_PERMS): office engineer prepares → coordinator checks → manager approves → finance pays.
  { to: '/payments/subcontracts', label: 'Subcontracts', group: 'Contracts', icon: HandCoins, needsProject: true, load: loaders.Subcontracts,
    roles: ['office_engineer', 'coordinator', 'manager', 'finance', 'admin'],
    tabs: [{ label: 'Payment certificates', hash: 'certificates' }, { label: 'Subcontracts', hash: 'subcontracts' }, { label: 'Subcontractors', hash: 'subcontractors' }] },
  { to: '/payments/payroll', label: 'Payroll', group: 'Money', icon: UsersRound, needsProject: true, load: loaders.Payroll,
    roles: ['site_engineer', 'office_engineer', 'coordinator', 'manager', 'finance', 'admin'], tabs: [{ label: 'Workers', hash: 'workers' }] },
  { to: '/payments/finance', label: 'Finance', group: 'Money', icon: Landmark, needsProject: true, load: loaders.Finance,
    roles: ['office_engineer', 'coordinator', 'manager', 'finance', 'admin'],
    tabs: [{ label: 'Payment register', hash: 'register' }, { label: 'Subcontractor statements', hash: 'statements' }, { label: 'Cash flow', hash: 'cash-flow' }, { label: 'Tax report', hash: 'tax' }] },
  // Finance (contract-finance FINANCE_ROLES): supplier invoices (3-way match) and petty cash; server re-checks every step.
  { to: '/payments/invoices', label: 'Supplier invoices', group: 'Money', icon: Receipt, needsProject: true, anyOf: ['prices.view'], load: loaders.SupplierInvoices,
    roles: ['procurement', 'finance', 'office_engineer', 'coordinator', 'manager', 'admin'] },
  { to: '/payments/petty-cash', label: 'Petty cash', group: 'Money', icon: Wallet, needsProject: true, load: loaders.PettyCash,
    roles: ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'finance', 'security', 'admin'] },
  // Finance controls (M22, migration 20261231000040): batches + bank reconciliation, advances, month close.
  { to: '/finance/payments', label: 'Payments & bank', group: 'Money', icon: Banknote, needsProject: true, load: loaders.PaymentBatches,
    roles: ['coordinator', 'manager', 'finance', 'admin'],
    tabs: [{ label: 'Payment batches', hash: 'batches' }, { label: 'Bank reconciliation', hash: 'bank' }, { label: 'Bank accounts', hash: 'accounts' }] },
  { to: '/finance/advances', label: 'Advances', group: 'Money', icon: Coins, needsProject: true, load: loaders.Advances,
    roles: ['store_keeper', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'procurement', 'finance', 'admin'] },
  { to: '/finance/close', label: 'Month close', group: 'Money', icon: CalendarCheck, needsProject: true, load: loaders.MonthClose,
    roles: ['manager', 'finance', 'admin'] },
  // Client billing (IPC to the client, variations): price data — roles in app_settings.price_roles; server re-checks each step.
  { to: '/billing', label: 'Client billing', group: 'Contracts', icon: Receipt, needsProject: true, anyOf: ['prices.view'], load: loaders.Billing,
    tabs: [{ label: 'Payment certificates', hash: 'ipcs' }, { label: 'Variations', hash: 'variations' }, { label: 'Contract terms', hash: 'terms' }] },
  { to: '/project-stage', label: 'Project stage & close-out', group: 'Admin', icon: ClipboardCheck, needsProject: true, load: loaders.ProjectStage,
    roles: ['manager', 'admin', 'coordinator', 'office_engineer', 'finance', 'procurement'],
    tabs: [{ label: 'Stage', hash: 'stage' }, { label: 'Close-out', hash: 'closeout' }] },
  { to: '/setup', label: 'Project setup', group: 'Admin', icon: Hammer, anyOf: ['mr.approve'], load: loaders.Setup },
  { to: '/users', label: 'Users', group: 'Admin', icon: UsersIcon, anyOf: ['users.manage'], load: loaders.Users },
  { to: '/setup/cost-codes', label: 'Cost codes', group: 'Admin', icon: ListTree, load: loaders.CostCodes,
    roles: ['office_engineer', 'coordinator', 'manager', 'procurement', 'finance', 'admin'] },
  { to: '/setup/exchange-rates', label: 'Exchange rates', group: 'Admin', icon: Banknote, load: loaders.ExchangeRates,
    roles: ['finance', 'procurement', 'coordinator', 'manager', 'admin'] },
  { to: '/settings', label: 'Settings', group: 'Admin', icon: SettingsIcon, anyOf: ['users.manage'], load: loaders.Settings },
  { to: '/audit', label: 'Audit log', group: 'Admin', icon: FileClock, needsProject: true, anyOf: ['audit.view'], load: loaders.Audit },
  { to: '/preferences', label: 'My preferences', group: 'Admin', icon: CircleUser, load: loaders.Preferences },
];

export const GROUPS: NavGroup[] = ['Today', 'Site work', 'Materials', 'Quality & safety', 'People & plant', 'Planning', 'Contracts', 'Money', 'Admin'];

/** Sidebar order inside each group: most-used first. Paths not listed keep their NAV order after these. */
const ORDER = [
  '/my-day', '/', '/client', '/approvals', '/messages', '/office/portfolio',
  '/diary', '/daily-progress', '/progress', '/photos', '/forms', '/drawings', '/design', '/concrete', '/rebar',
  '/requests', '/store', '/custody', '/deliveries', '/procurement', '/gate', '/materials', '/qr-labels',
  '/quality', '/safety', '/handover', '/alerts',
  '/time-cards', '/labour', '/workers', '/gate/workers', '/plant',
  '/schedule', '/lookahead', '/calendar', '/estimating', '/elements', '/evm', '/reports/monthly', '/reports',
  '/office', '/notices', '/billing', '/payments/subcontracts', '/office/receivables', '/bonds',
  '/payments/finance', '/finance/payments', '/payments/invoices', '/payments/payroll', '/payments/petty-cash', '/finance/advances', '/finance/close', '/cost-control', '/costs', '/prices',
  '/setup', '/users', '/design/access', '/settings', '/audit', '/preferences',
];
const rank = (n: NavItem) => GROUPS.indexOf(n.group) * 1000 + (ORDER.includes(n.to) ? ORDER.indexOf(n.to) : 999);
const sorted = (list: NavItem[]) => [...list].sort((a, b) => rank(a) - rank(b));

/**
 * Pages an external account (architect / consultant / supervisor) sees in the sidebar once the admin grants the
 * module (Design › Design access). The routes themselves are added in App.tsx ExternalSurface from the same grant.
 */
export const EXTERNAL_MODULE_PAGES: { module: 'drawings' | 'quality'; item: NavItem }[] = [
  { module: 'drawings', item: { to: '/drawings', label: 'Drawings', group: 'Site work', icon: MapIcon, needsProject: true, load: loaders.Drawings } },
  { module: 'quality', item: { to: '/quality-review', label: 'Quality review', group: 'Quality & safety', icon: ClipboardCheck, needsProject: true, load: loaders.QualityExternal } },
];

export function navFor(role: AppRole | null | undefined, can: (a: Action) => boolean, modules: readonly string[] = []): NavItem[] {
  if (role === 'client') return sorted(NAV.filter((n) => n.roles?.includes('client')));
  // External design team (architect / consultant / supervisor): only pages that list the role, plus the inbox and
  // preferences — never the role-less internal pages (dashboard, requests, store…). Granted modules add their page.
  if (isExternalRole(role)) return sorted([
    ...NAV.filter((n) => n.roles?.includes(role!) || n.to === '/approvals' || n.to === '/preferences'),
    ...EXTERNAL_MODULE_PAGES.filter((p) => modules.includes(p.module)).map((p) => p.item),
  ]);
  return sorted(NAV.filter((n) => (!n.anyOf || n.anyOf.some(can)) && (!n.roles || (!!role && n.roles.includes(role)))));
}

/** The group each role works in most: open by default when the sidebar is long. */
export const HOME_GROUPS: Partial<Record<AppRole, NavGroup[]>> = {
  site_engineer: ['Today', 'Site work', 'Quality & safety', 'People & plant'],
  store_keeper: ['Today', 'Materials'],
  procurement: ['Today', 'Materials'],
  security: ['Today', 'Materials', 'People & plant'],
  office_engineer: ['Today', 'Site work', 'Planning', 'Contracts'],
  coordinator: ['Today', 'Site work', 'Planning'],
  manager: ['Today', 'Planning', 'Money'],
  finance: ['Today', 'Money'],
  admin: ['Today', 'Admin'],
};
