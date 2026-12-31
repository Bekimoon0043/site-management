# World benchmark — construction site management systems (December 2026)

Goal: compare this app with the leading site-management products worldwide and with what is used in Africa,
then list what to build next so it is **better for an Ethiopian contractor, easier to use and more secure**.

Method: vendor pages, help centres and review sites (Capterra, GetApp, G2, Software Advice), Dec 2026. Prices are
third-party figures unless marked; vendor feature claims are marketing, not independent tests. Our side was read from
`docs/PLAN.md`, `docs/research/features.md`, `docs/research/gap-analysis-2026-11.md`, `web/src/nav.tsx` and the
migrations up to `20261106000004`.

---

## 1. The products

| Product | Core modules | What users love / what is unique | Pricing model | Mobile / offline |
|---|---|---|---|---|
| **Procore** (US, market leader) | Project management (RFIs, submittals, drawings, daily log), quality & safety (inspections, incidents), financials (budget, change orders, commitments, invoicing), BIM, analytics | One platform for every party; **unlimited users** priced by annual construction volume; 2026 AI "Digital Coworker" agents (20+ prebuilt agents, photo analysis for progress & safety, agent builder from the Datagrid acquisition) | Quote only; estimates are five-figure USD per year | iOS/Android, partial offline |
| **Autodesk Construction Cloud — Build** (now "Forma Build") | Issues (design/quality/safety in one list), RFIs, submittals, sheets with auto-sync, meetings, cost, schedule, BIM | **Reply to an RFI straight from the email** without logging in; escalate an issue into an RFI; built-in review stamps; drawings auto-sync to phones | Per user / per module | Offline sheets and forms |
| **Oracle Aconex + Primavera Cloud + Textura** | Document register with strict versioning, project mail with routing, transmittals, workflows; P6 scheduling; subcontractor payment (Textura) | **Unalterable audit trail** of every document and decision — the standard for large/government projects and disputes; documents linked to schedule activities | Per project, enterprise | Mobile viewer |
| **Trimble ProjectSight / Viewpoint Vista** | Project financials, change orders field → approval → cost forecast, RFIs, submittals; Vista = construction ERP | Change-order path from field issue to forecast with job-cost integration into accounting | Per user, quote | Mobile |
| **Fieldwire** (Hilti) | Plans, tasks pinned on drawings, punch lists, forms, inspections, photos | **Tasks pinned on the drawing location**; fastest to learn; free tier (5 users, 3 projects) | Free; Pro $54, Business $74, Business Plus $104 /user/month | Strong offline |
| **Raken** | Daily reports, time cards, production tracking, safety, toolbox talks | **Daily report in minutes**; crew time cards on a shared phone with **photo ID + GPS check**; production vs estimate; payroll export | ~$23–59 /user/month (time & production only in upper tier) | Strong offline |
| **Sitemate / Dashpivot** | Any site form (diary, ITP, inspection, incident, requisition) | **Drag-and-drop form builder** + hundreds of free templates; converts your paper/Excel forms; free users can sign and submit | Free sign-off users; ~$32–54 /user/month | Offline |
| **Dalux** (Denmark) | Box (CDE), Field (quality, safety, snagging), Handover, free BIM viewer | **Free** BIM viewer and free defect app (Field Basic); issues pinned on drawings and in the 3D model; **handover package** for facility management | Free tiers + per project | Offline |
| **PlanRadar** (Austria, 75+ countries) | Defects/snagging on plans, tasks, reports, statistics | Pin a defect on the plan, photo, assign, PDF report; very simple | ~€26–129 /month tiers | iOS/Android/Windows, offline (limited per reviews) |
| **HammerTech** | Safety: online inductions, worker profiles & certificates, prequalification, permits, pre-task plans, inspections | **Workers register and do inductions online free**, certificate expiry tracking, permits approved faster | Quote; subcontractors free | Mobile |
| **Bluebeam Revu** | PDF markup, measurement & **quantity take-off**, Studio Sessions | Markups list as a sortable register; live multi-user review sessions; take-off linked to Excel | Per user per year | Desktop + web |
| **Buildertrend** (residential) | Schedule, daily logs, selections, change orders, budget, **client portal** | Homeowner sees schedule, photos, daily logs; **approves and signs change orders and pays online** in the portal | Monthly subscription | Mobile |
| **Kahua** (owners) | Configurable apps: capital planning, cost, documents, workflow | Low-code builder (kBuilder): owner configures forms, workflows, dashboards; each company keeps its own copy of the record | Quote | Web/mobile |
| **CMiC** (ERP) | Financials (AP, AR, GL, billing), project controls, field | **Single database** field ↔ finance — no double entry; 25 % share among top-400 North American contractors | Quote | Mobile |
| **Archdesk** (UK ERP) | Estimating, CRM, procurement, cost control, **CVR** | Monthly **cost-value reconciliation** per cost line (value to date vs cost to date vs forecast final, margin) from live records | Per user | Mobile |
| **Contractor Foreman** | 35+ modules incl. estimates, time cards, daily logs, bids, invoices | Everything in one cheap package; flat pricing | Low monthly flat tiers | Mobile |
| **Bentley SYNCHRO** | 4D scheduling (schedule + model), field progress, cost | 4D simulation of the build sequence; field progress against the 4D model | Enterprise | Field app |
| **Novade** (Singapore) | Site diary, quality, safety, permits, workforce, reports | Built for government-regulated projects (HDB); field-data capture productivity | Quote | Offline |

### Africa / Ethiopia / low-bandwidth

| Product | Market | Notes |
|---|---|---|
| **Synergy** (synergy.et) | Ethiopia | ETB commercial records, workflows for owners, consultants and contractors; access and pricing on request; no offline claim found |
| **Zinen Technologies** | Kenya, also Ethiopia, Uganda, Rwanda, Tanzania… | BoQ, budgets, labour, **IPCs, variations**, site reports |
| **Strukchad** | Kenya | Foreman app with **offline attendance** synced later, materials movement, site reports, local payment workflows |
| **BuildPanda** | Nigeria / Africa | Estimates, schedules, diaries, inspections, materials, payment certificates, online or offline |
| **Buildove**, **Nanocodes** | Nigeria | Mobile site apps; custom builds tested on low-end phones and weak networks |
| WhatsApp-first tools (e.g. Kraaft, Valoon-style) | Global, used in Africa | Site teams keep coordinating on WhatsApp/Telegram; tools turn the chat into daily reports |
| **Telebirr** (Ethio telecom) | Ethiopia | Official merchant APIs (H5 web, C2B, B2B, in-app SDK); merchant onboarding is required — the realistic route for paying daily labour and petty cash electronically |

Common pattern in Africa: **offline capture with later sync, foreman mobile app, local currency/tax**. None of them
publishes independent reviews; none matches the depth of the global leaders.

---

## 2. Where this app is already better

1. **Offline-first mobile with a real outbox**: idempotent `op_id`, collision-free device numbering, append-only stock
   ledger — reviews of PlanRadar and others still complain about limited offline.
2. **Materials depth**: BoQ-linked material requests with element split, GRN/MIV/MRN/transfers/counts, bin card, FIFO
   lots and shelf life, rebar BBS reconciliation, concrete pours and cube tests, gate passes. Procore/ACC need
   add-ons or an ERP for this.
3. **Ethiopian rules built in**: VAT 15 %, withholding 3 % / 30 % without TIN (Proclamation 1395/2025), pension and
   payroll tax, berga (12 m bar) unit, Ethiopian calendar and holidays (Proclamation 1334/2024) with work/no-work
   decisions, client IPC in the local certificate layout.
4. **Schedule ↔ money in one database** (the CMiC argument): MS Project import, BoQ from the schedule, EVM, look-ahead
   with PPC, verified progress → client IPC → receivables, material cost on use → cost control.
5. **Security by design**: RLS on every table, RPC-only writes, price data hidden from roles without price access,
   restrictive client-portal policies, segregation of duties (preparer ≠ checker), audit triggers.
6. **Cost**: self-hostable on Supabase; no $54–104 per user per month.

---

## 3. Ranked gap list (what to build next)

Ranking = value for an Ethiopian contractor × how often it is used × risk if missing. Effort: S ≤ 2 days, M ≤ 1 week,
L > 1 week (one developer, this stack).

| # | Gap | Why it matters | Effort | How to build it here |
|---|---|---|---|---|
| 1 | **Two-factor sign-in (TOTP) and account protection** | Finance, payroll, IPCs and prices are behind one password. Leaders offer SSO/MFA (Procore SAML SSO, SOC 2 / ISO 27001). Shared phones on site make password reuse common | M | Supabase Auth MFA (TOTP, `aal2`); RLS / RPC guard `app.require_aal2()` for price, payment and admin actions; enrolment screen web + mobile; recovery codes; sign-in history page from `auth.audit_log_entries`; admin "sign out everywhere" |
| 2 | **Drawings with pins** — tasks, snags, RFIs and photos placed on the plan sheet | The core of Fieldwire, PlanRadar, Dalux and ACC. Our documents register stores revisions, but the field cannot point at *where* | M–L | `sheet_pins` (document_revision_id, page, x, y 0–1, entity_type, entity_id); PDF.js viewer on web; mobile renders current sheets cached offline; pins carried to the new revision with a "check position" flag |
| 3 | **Monthly progress report generator** | Required by almost every contract; still assembled by hand (gap #13 of Nov) | M | Report page that assembles progress %, S-curve, EVM, photos (approved), IPC status, RFIs/submittals open, HSE stats, look-ahead → print-to-PDF A4; publish to the client portal |
| 4 | **Price adjustment (escalation) calculator** | PPA / MoUDC contracts pay escalation by formula; today the IPC takes a typed amount (gap #5) | M | `price_indices` (CSA index per month per category), contract formula (fixed part + weights for cement, steel, fuel, labour…), base month; `app.price_adjustment(ipc)` fills the IPC line with the working shown |
| 5 | **Crew time cards on a shared phone** (photo + GPS at the site) | Raken's most-used feature; daily labour is the largest headcount on Ethiopian sites and ghost workers are a known leak | M | Mobile kiosk mode for the foreman: tap worker, photo, GPS inside the project geofence; feeds `labour_attendance` of the payroll and the daily output (productivity) |
| 6 | **Bonds, guarantees and insurance register** with expiry alerts | Expired advance / performance guarantees block payments (gap #14) | S | `contract_securities` (type, issuer bank, amount, valid to, reduction schedule); inbox item 30 days before expiry; on client portal |
| 7 | **Tender & rate analysis** (estimating) | Ethiopian contractors price every BoQ item with a rate analysis (material + labour + equipment + overhead & profit). No global tool does this in the local format; it becomes the budget and the cost-control baseline | L | `estimates`, `rate_analyses` with lines from materials, labour trades and plant rates; output BoQ rates; on award, copies to `boq_rates` and budget |
| 8 | **Form builder** for any site form | Dashpivot's key value: companies have their own forms; we only have quality checklists | M | Generalise checklist templates into `form_templates` (fields JSON: text, number, choice, photo, signature, table) + `form_entries`; mobile renderer offline; PDF print |
| 9 | **Worker register: induction, certificates, site access** | HammerTech's core: crane operators, welders, electricians need valid certificates; induction before first day is a legal duty | M | Extend `labour_workers` with certificates (type, number, expiry, photo), induction records (topic, date, signature); gate check-in refuses unexpired-certificate trades; expiry inbox |
| 10 | **Amharic on the web console** | Mobile has i18n; the web does not. Office engineers and clients' representatives ask for Amharic | M | Reuse mobile `i18n.ts` keys; `useT()` on web; language switch in preferences; numbers and dates via Ethiopian calendar setting |
| 11 | **Closeout / handover package** | Dalux Handover: as-built drawings, O&M manuals, warranties, final snag sign-off with the client | M | Handover checklist per project, documents tagged `as_built` / `om_manual` / `warranty` with expiry, client sign-off on snag closure in the portal, ZIP export |
| 12 | **Reply-to-act from Telegram** (RFIs, approvals) | ACC lets people answer an RFI from the email; Ethiopian sites live in Telegram; we already have `telegram-webhook` | S–M | Inline buttons Approve / Return / Answer on inbox notifications, signed callback tokens, every action still goes through the same RPC and audit |
| 13 | **Cost-value reconciliation (CVR)** monthly | Archdesk/UK practice; managers want value vs cost vs forecast per cost line each month | S–M | View over IPC value (by BoQ item/category), actual cost (`cost_entries`), committed and forecast to complete; month close snapshot |
| 14 | **AI assistant** (optional) | Procore's 2026 direction: summaries of diaries for the client, photo-based progress/safety hints, Q&A over the project | M | Edge function calling the Claude API with RLS-filtered data only; summarise a week of diaries; never sends price data unless the caller can see prices |
| 15 | **Data export & backup download** for the admin | Owners want their data out (and contracts require it); no export exists | S | Admin page: per-module CSV/XLSX export and a full JSON export via an RPC that respects RLS; scheduled backup note for hosted Supabase |
| 16 | **Telebirr disbursement** for daily labour / petty cash | Cash on site is a theft and safety risk | L | Needs Ethio telecom merchant onboarding first; then B2C payout from the approved payroll with reference stored on the payment |

### Usability (across the app)

* **Too many menu items** (~100 sidebar entries in `nav.tsx`): add a role-based "Today" home per role (what to do now:
  inbox, my tasks, today's pours, expiring items) and collapse rarely used registers under "More".
* **Quick capture** button everywhere on mobile (photo / issue / note → pick record later), as Raken/Fieldwire do.
* **One "Issues" list** like ACC (snags, safety observations, RFIs drafts) with escalation from issue → RFI → variation.
* **Data-saver mode**: thumbnails first, full photos on Wi-Fi (features.md H3, still open).

### Security (beyond gap 1)

* Login throttling / lockout on the local server (hosted Supabase has rate limits; the LAN server does not).
* Short-lived signed URLs for photos and documents (check every storage read path), no public buckets.
* Session expiry and re-authentication for payment approval and user administration.
* Security headers (CSP, frame-ancestors) on the hosted web console; dependency audit in CI.
* Periodic access review: list of users with price / finance / admin access per project for the manager to confirm.

---

## 4. Sources

* Procore — [Capterra](https://www.capterra.com/p/56250/Procore/), [pricing guide (Lark)](https://www.larksuite.com/blog/procore-pricing), [GetApp](https://www.getapp.com/construction-software/a/procore/), [security](https://www.procore.com/security), [Trust Center](https://trust.procore.com/), [AI agents (Business Wire, May 2026)](https://www.businesswire.com/news/home/20260521183451/en/New-Procore-AI-Experience-Embeds-Datagrid-into-Procore), [Digital Coworker packages](https://www.procore.com/press/procore-introduces-digital-coworker-packages-expands-ai-agent-library-and-previews-skills-to-help-construction-teams-put-ai-to-work), [Groundbreak 2025 AI](https://www.businesswire.com/news/home/20251015796723/en/Procore-Advances-the-Future-of-Construction-with-New-AI-Innovations-at-Groundbreak-2025)
* Autodesk Build / Forma Build — [What is Build](https://help.autodesk.com/cloudhelp/ENU/Build-About/files/What_is_Build.html), [product updates](https://www.autodesk.com/blogs/construction/?p=10783), [overview](https://www.autodesk.com/products/forma-build/overview)
* Oracle Aconex — [product](https://www.oracle.com/aconex/), [datasheet](https://www.oracle.com/construction-engineering/aconex/datasheet/)
* Trimble — [ProjectSight financials](https://trimble.com/en/products/projectsight/project-financials), [Vista](https://trimble.com/products/viewpoint/vista)
* Fieldwire — [GetApp](https://www.getapp.com/construction-software/a/fieldwire/), [ProjectManager](https://www.projectmanager.com/blog/what-is-fieldwire)
* Raken — [ProjectManager](https://www.projectmanager.com/blog/what-is-raken), [time & production](https://www.rakenapp.com/features/time-and-production), [G2](https://www.g2.com/products/raken)
* Sitemate Dashpivot — [Capterra](https://capterra.com/p/178010/Dashpivot/), [Sitemate](https://sitemate.com/au/?p=15776), [GetApp](https://www.getapp.com/all-software/a/dashpivot/)
* Dalux — [Field Basic](https://dalux.com/?p=257), [inspections](https://dalux.com/feature-highlight/simplify-onsite-inspection-monitoring-with-dalux), [platform](https://dalux.com/?p=254800)
* PlanRadar — [Capterra](https://capterra.com/p/156698/PlanRadar/), [snag app](https://planradar.com/snag-app/)
* HammerTech — [platform](https://www.hammertech.com/en-us/product/platform), [inductions](https://www.hammertech.com/en-au/platform/induction-worker-info), [G2 features](https://www.g2.com/products/hammertech-global-hammertech/features)
* Bluebeam — [take-offs](https://www.bluebeam.com/solutions/takeoffs), [pricing](https://bluebeam.com/pricing), [Revu 21 guide](https://www.studiomatrx.org/guides/bluebeam-revu-pdf-markup-takeoff-guide)
* Buildertrend — [client portal](https://buildertrend.com/communication/construction-client-portal/), [client portal FAQs](https://buildertrend.com/help-article/client-portal-faqs/)
* Kahua — [platform](https://www.kahua.com/why-kahua), [owners](https://www.kahua.com/solutions-for-owners/?), [Mastt glossary](https://www.mastt.com/glossary/kahua)
* CMiC — [single database](https://cmicglobal.com/resources/single-database-platform-benefits), [SelectHub](https://www.selecthub.com/p/construction-management-software/cmic/)
* Archdesk — [CVR manual](https://archdesk.com/product/manual/reports/cost-value-reconciliation), [ERP](https://archdesk.com/en-gb/solutions/erp)
* Contractor Foreman — [Capterra](https://www.capterra.com/p/166113/Contractor-Foreman/)
* Bentley SYNCHRO — [product](https://www.bentley.com/software/synchro/)
* Novade — [site](https://www.novade.net/en/building-construction-software)
* Africa — [Synergy (Ethiopia)](https://synergy.et/), [Zinen (Kenya)](https://zinentechnologies.com/services/construction-management-system/), [BuildPanda](https://buildpanda.io/), [Strukchad](https://liners.com/strukchad), [Buildove](https://buildove.com/), [Nanocodes](https://nanocodes.com.ng/for/construction-companies/construction-project-software), [AppMatic: construction tech in Africa 2026](https://appmatictech.com/insights/construction-technology-africa-2026/), [WhatsApp groups in construction](https://valoon.chat/en/blog/whatsapp-groups-in-construction/)
* Telebirr — [Ethio telecom developer portal](https://developer.ethiotelecom.et/docs/In%20App%20SDK%20Integration/Introduction), [merchant info](https://www.ethiotelecom.et/?p=390669), [community Node SDK](https://www.github.com/yabeye/telebirr-node)
