// Project stage strings (en + am): the on-hold banner and the refusal shown when a new request is started on a
// project that is on hold, closed or cancelled. Read with st(key) (typed, falls back to English).
import { registerStrings, tx } from './i18n';

const ST_EN = {
  'st.stage.planning': 'Planning',
  'st.stage.mobilization': 'Mobilization',
  'st.stage.execution': 'Execution',
  'st.stage.suspended': 'On hold',
  'st.stage.handover': 'Handover',
  'st.stage.defects': 'Defects period',
  'st.stage.closed': 'Closed',
  'st.stage.cancelled': 'Cancelled',
  'st.hold.title': '{code} is on hold',
  'st.hold.text': 'New requests, orders and store issues wait until the project restarts. Returns, counts and deliveries against existing orders still go ahead.',
  'st.closed.title': '{code} is {stage}',
  'st.closed.text': 'New requests, orders and store issues cannot be started on this project.',
  'st.since': 'Since {date}',
  'st.refused': 'This project is on hold — the request was not saved.',
  'st.refusedClosed': 'This project is closed — the request was not saved.',
} as const;
export type StKey = keyof typeof ST_EN;

const ST_AM: Record<StKey, string> = {
  'st.stage.planning': 'ዕቅድ',
  'st.stage.mobilization': 'ዝግጅት',
  'st.stage.execution': 'ግንባታ',
  'st.stage.suspended': 'ታግዷል',
  'st.stage.handover': 'ርክክብ',
  'st.stage.defects': 'የጉድለት ጊዜ',
  'st.stage.closed': 'ተዘግቷል',
  'st.stage.cancelled': 'ተሰርዟል',
  'st.hold.title': '{code} ታግዷል',
  'st.hold.text': 'ፕሮጀክቱ እንደገና እስኪጀመር አዲስ ጥያቄ፣ ትዕዛዝና የመጋዘን ወጪ ይጠብቃሉ። ተመላሽ፣ ቆጠራና በነባር ትዕዛዝ የሚመጣ ርክክብ ይቀጥላሉ።',
  'st.closed.title': '{code} {stage}',
  'st.closed.text': 'በዚህ ፕሮጀክት አዲስ ጥያቄ፣ ትዕዛዝና የመጋዘን ወጪ መጀመር አይቻልም።',
  'st.since': 'ከ{date} ጀምሮ',
  'st.refused': 'ፕሮጀክቱ ታግዷል — ጥያቄው አልተቀመጠም።',
  'st.refusedClosed': 'ፕሮጀክቱ ተዘግቷል — ጥያቄው አልተቀመጠም።',
};

registerStrings('en', ST_EN as unknown as Record<string, string>);
registerStrings('am', ST_AM);

/** Typed translator for project stage strings (falls back to English). */
export const st = (key: StKey, vars?: Record<string, string | number>): string => tx(key, ST_EN[key], vars);
