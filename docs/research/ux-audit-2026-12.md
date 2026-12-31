# Ease-of-use research and UX audit — December 2026

Scope: what users of construction management software praise and complain about, field-app practice, and a
check of this system (web console + mobile app) against it. Ranked list of concrete changes at the end.

Method: web research (sources at the bottom), code reading (web `nav.tsx`, Dashboard, Approvals, Requests,
Daily progress, Diary, Store, Payments; mobile `src/app` and `lib/i18n.ts`), and a headless-Chrome walk-through
of the running console (local server, `data-run` sample project) as site engineer, store keeper and manager,
at desktop width (1400 px) and phone width (390 px).

## 1. What the market teaches

**Adoption is decided in the field, not in the office.**
- Fieldwire and Raken are repeatedly rated easier than Procore for crews. Raken is praised as simple enough to
  adopt "without extensive training", but its strength is concentrated in daily reporting.
- Procore draws the most complaints about learning curve, setup and admin effort, but keeps users because the
  mobile app covers daily reports, photos and punch items.
- PlanRadar, Buildertrend and Autodesk Construction Cloud (now Autodesk Forma) all get "overwhelming at first /
  too many features" reviews. Buildertrend onboarding takes several weeks with a dedicated manager.
- A G2 discussion notes that teams keep a tool past the learning curve unless it stays optional.

**Why crews abandon apps:**
- they need a connection;
- they lose data on sync;
- they demand too many taps;
- they add paperwork without giving time back.

Each worker also juggles many logins (Procore's "app trap"). The positive case is replacing paper time sheets
and daily reports with something faster.

**Field ergonomics:**
- Touch targets of at least 44–48 px, swipes over small taps, no long on-screen-keyboard forms (gloves).
- Long forms chunked into steps.
- High contrast (about 7:1) on light backgrounds for sunlight, tested outdoors.
- Offline by default, holding photos and notes until signal returns.
- Voice is useful for free text but unreliable near machinery, so it should be an option, not the main input.

**Low literacy:** text-heavy interfaces are unusable for first-time low-literacy users. Concrete, lifelike images
work better than abstract icons. Audio prompts help. Navigation should be shallow. Pilot with real users.

**Language and calendar:**
- The W3C Ethiopic layout requirements cover Amharic and Tigrinya typography.
- Amharic locale work in general is weak on the Ethiopian calendar and numbers; users rated an Ethiopian
  date module well.
- Ethiopian calendar apps show both dates side by side, include holidays, and support month-based recurrence
  (e.g. salary every 30th of the Ethiopian month).

**Role home screens and daily logs:**
- Procore uses one shared daily log per day that the superintendent submits.
- Buildertrend has each person submit their own daily log.
- Common advice: the important actions should take three taps or fewer, and home cards and navigation should
  follow the user's job.

## 2. What we already do well

- **Mobile:**
  - an offline queue with a sync band and rejected-change handling;
  - role-specific home with "Needs you" and quick actions;
  - photo strips with offline upload;
  - English and Amharic dictionaries with 435 keys each, plus an Ethiopian calendar option.
- **Web:**
  - a keyboard-driven Approvals inbox with preview;
  - a command palette (Ctrl K);
  - the first-run setup checklist on Project setup.
- **Speed:** pages are fast on the sample data. Landing takes about 0.5–0.8 s after login, and the pages checked
  render in 0.5–0.8 s. There was no horizontal scroll at 390 px and no console errors or failed requests during
  the walk-through.
- **One flow feeds many records:** Daily progress feeds task progress *and* the site diary.

## 3. Friction found

Measured on the running console:

| Role | Sidebar entries | Lands on |
|---|---|---|
| Manager | 45 | Generic dashboard |
| Coordinator / admin | up to 45 | Generic dashboard |
| Office engineer | ~42 (upper bound) | /approvals |
| Site engineer | 22 | Generic dashboard (same as manager) |
| Store keeper | 18 | Generic dashboard (same as manager) |

The table is filled from the web walk-through above. On mobile:
- 32 of 71 screens don't use the translation function. That is about 330 hard-coded English labels, mostly the
  newer screens: safety incident, toolbox talk, plant log, diary edit, snags, pours, store count, transfer,
  wastage, tools, schedule task, search and notifications.
- Preferences on the web says "the web console stays in English for now".

## 4. Ranked changes

Effort: S = under a day, M = 1–3 days, L = a week or more.

| # | Screen | Problem | Fix | Effort |
|---|---|---|---|---|
| 1 | Login landing (web, `App.tsx` RoleLanding) | Store keeper and site engineer land on the manager-style Dashboard (overall %, delayed elements, pending approvals). On a phone the site engineer scrolls more than 2 screens before anything that is theirs. | Land the store keeper on Store and the site engineer on a "My day" page (see #5). | S |
| 2 | Approvals list badge (`Approvals.tsx:299`) | `QUEUE_LABEL.replace(/s$/, '')` gives the misspelled badges "Site diarie" and "Progres". | Use an explicit singular label per queue. | S |
| 3 | Approvals queue tabs | About 20 queue tabs (site-use, purchase, adjustments, counts, progress, emergency, PO, gate passes, diaries, task progress, baselines, constraints, week close, period close, RFQs, certificates, variations, payments, holidays…). Most show 0 and they run off-screen. | Show "All" plus only the queues with items; put the zero queues in a "More" menu. | S |
| 4 | Approvals / inbox ages | Waiting time shows as "459 h", "435 h". | Humanise it: "19 days", "3 h", "since 4 Dec". Keep red for overdue. | S |
| 5 | Web home per role | The Dashboard is the same for every role, and the Today/7/30-day toggle and refresh button take the top of the phone screen. | Add a "My day" view per role: my returned or draft items, things to verify or receive or issue today, today's diary status, and 3 big quick actions (report today's output, new request, receive delivery). Keep the KPI dashboard for management. | M |
| 6 | Sidebar (`nav.tsx`) | 45 entries for management, 22 for site engineers. Import pages (schedule, BoQ), progress periods and QR labels sit permanently in the main nav. | Collapsible groups that remember their state, plus "Pinned" favourites per user. Move import and setup pages into action buttons on Schedule, Elements and Setup. Merge Finance, Supplier invoices and Petty cash under one Payments entry with tabs. | M |
| 7 | Mobile Amharic coverage | 32 of 71 screens hard-code about 330 English labels, so a user who picks Amharic gets mixed-language forms (safety incident, plant log, diary edit, store count, transfer, wastage, tools, snags, pours). | Move those strings into `i18n.ts`/`flows-i18n.ts` with Amharic. Add a check that fails when `label="…"` literals appear in `app/`. | M |
| 8 | Web language | No Amharic on the web; Preferences says so. Store keepers and site engineers use the console too. | Add an i18n layer (same key style as mobile, reuse its dictionaries). Translate nav, My day, Approvals, Daily progress, Requests and Store first. Render with an Ethiopic font stack (Noto Sans Ethiopic). | L |
| 9 | Daily progress empty state | A site engineer without a schedule is told to "Import the MS Project schedule (Planning › Import schedule)", which their role can't do. | Role-aware empty state: "Ask the office engineer to import the schedule", with a button that notifies them. Until then, offer the diary. | S |
| 10 | Mobile touch targets and contrast | Section heads are 32 px, the sync band 36 px, chips and banner actions 40 px. There is no outdoor theme. | Make every tappable item at least 48 px. Add a high-contrast "Outdoor" theme (white background, 7:1 text, thicker borders) in Settings. | S |
| 11 | Notifications | The bell shows 17–19 unread for demo users; every step notifies. | Group by record ("MR-0005: 3 updates"), "Mark all read", a daily digest option, and only notify the person who must act next. | M |
| 12 | Capture flows (mobile) | Every capture starts from a form. | Add "Snap first" on home: take photos, then pick what they are about (progress, snag, incident, delivery, diary). Show a microphone hint on long free-text fields (keyboard dictation; Amharic dictation where the OS supports it). | M |
| 13 | Material pickers | Text-only lists of grades and specs (e.g. "Rebar S-400 Ø12") are hard for low-literacy store staff. | Optional photo thumbnail per material spec, shown in pickers and bin cards. | M |
| 14 | Long mobile forms | The safety incident, diary and pour forms are long single scrolls. | Split them into 2–3 steps with a progress dot and "Save draft". The incident form's essentials (what / where / photos) come first. | M |
| 15 | Ethiopian dates in inputs | Display follows the calendar preference, but date inputs are browser-native Gregorian pickers. | When the Ethiopian calendar is chosen, show the Ethiopian date under each date input (read-back), and later add an Ethiopian date picker. | M |
| 16 | Onboarding beyond setup | The Project setup checklist exists, but new field users get no guidance. | A 3-card "What you do here" welcome per role on first login (dismissible, Amharic too), plus "?" help links on Approvals, Daily progress and Store. | S |
| 17 | Web field use offline | The web console needs a connection, and site engineers may use a laptop or tablet in the site container. | Keep the mobile app as the field tool. On the web, save Daily progress and Diary drafts locally and resend them on reconnect. | L |

## 5. Suggested order

1. **Quick wins (1–2 days):** #1–#4, #9, #10, #16.
2. **Next:** #5 My day and #6 nav slimming. These are the two changes that make the system feel "easy".
3. **Language:** #7, then #8, which is the biggest adoption lever for Ethiopian sites.
4. **Capture:** #12–#14.

## Sources

- [Capterra — Procore vs Fieldwire](https://www.capterra.com/compare/56250-142801/Procore-vs-Fieldwire)
- [TrustRadius — Fieldwire vs Procore](https://www.trustradius.com/compare-products/fieldwire-vs-procore)
- [eSUB — Fieldwire vs Procore](https://esub.com/blog/fieldwire-vs-procore)
- [DowntoBid — Procore vs Fieldwire](https://downtobid.com/blog/procore-vs-fieldwire)
- [G2 — Procore vs Raken](https://www.g2.com/compare/procore-vs-raken)
- [G2 — ACC vs PlanRadar](https://www.g2.com/compare/autodesk-construction-cloud-vs-planradar)
- [Capterra — PlanRadar reviews](https://www.capterra.com/p/156698/PlanRadar/reviews/)
- [Connecteam — Buildertrend review](https://connecteam.com/reviews/buildertrend/)
- [G2 discussion — tools adopted beyond rollout](https://www.g2.com/discussions/which-jobsite-management-tools-are-actually-adopted-by-project-managers-beyond-initial-rollout-despite-steep-learning-curves)
- [Bolder Apps — field management app crews will use](https://www.bolderapps.com/blog-posts/construction-field-management-app)
- [Projul — construction mobile app field guide](https://projul.com/blog/construction-mobile-app-field-guide)
- [Procore — app fatigue letter](https://blog.procore.com/an-open-letter-to-construction-software-vendors-and-users-regarding-app-fatigue)
- [Sodio — designing for gloved hands and no signal](https://sodio.tech/blogs/designing-for-gloved-hands-and-no-signal)
- [AlterSquare — field-first UX](https://altersquare.io/blog/field-first-ux-designing-cloud-aec-interfaces-that-actually-work-on-construction-sites)
- [Affective — designing apps for construction workers](https://weareaffective.com/learning-centre/how-should-i-design-apps-for-construction-workers)
- [Medhi et al., ACM TOCHI — UIs for low-literate users](https://www.microsoft.com/en-us/research/wp-content/uploads/2016/02/ToCHI2711_Medhi.pdf)
- [Microsoft Research — UIs for low-literate users](https://www.microsoft.com/en-us/research/project/uis-low-literate-users/)
- [Skarlatidou et al., ECSCW 2019](https://discovery.ucl.ac.uk/10078615/1/ecscw2019_Skarlatidou_ep02.pdf)
- [Dimagi — designing for low-literate users](https://dimagi.atlassian.net/wiki/x/-jPKfw)
- [W3C — Ethiopic Layout Requirements](https://www.w3.org/TR/elreq/)
- [IEEE Access 2022 — Amharic locale / Ethiopian calendar](https://doaj.org/article/757496e1317b43fdaa0a7ae06992c993)
- [Procore — Daily Log training guide](https://support.procore.com/tc/PC_Construction/Roles/Field/Daily_Log_Training_Guide)
