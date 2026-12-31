// Web console Amharic, keyed by the English text so untranslated strings simply stay English.
// Active when the profile language is Amharic (Preferences › Language, profiles.locale via set_my_locale).
// Covers navigation, My day, Approvals and notifications first; extend AM as pages are translated.
import { calendarPref } from './calendar';
import { AM_CORE } from './i18n-am/core';
import { AM_SITE } from './i18n-am/site';
import { AM_MATERIALS } from './i18n-am/materials';
import { AM_PLANNING } from './i18n-am/planning';
import { AM_MONEY } from './i18n-am/money';

const AM_BASE: Record<string, string> = {
  // Navigation groups
  Pinned: 'የተሰኩ', Overview: 'አጠቃላይ', Operations: 'ሥራዎች', Planning: 'ዕቅድ', Payments: 'ክፍያዎች', Control: 'ቁጥጥር', Data: 'መረጃ', Admin: 'አስተዳደር',
  Today: 'ዛሬ', 'Site work': 'የሳይት ሥራ', 'Quality & safety': 'ጥራት እና ደህንነት', 'People & plant': 'ሠራተኞች እና ማሽነሪ', Contracts: 'ውሎች', Money: 'ገንዘብ',
  'All projects': 'ሁሉም ፕሮጀክቶች', Safety: 'ደህንነት', 'Leave, roster & requests': 'ፈቃድ፣ ድልድል እና ጥያቄዎች', Subcontracts: 'ንዑስ ውሎች', Payroll: 'ደመወዝ',
  Receivables: 'የሚሰበሰብ ገንዘብ', 'Price history': 'የዋጋ ታሪክ', 'Contract admin': 'የውል አስተዳደር', 'Other reports': 'ሌሎች ሪፖርቶች',
  'Worker check at gate': 'በበር የሠራተኛ ፍተሻ', 'Site custody': 'በሳይት ያለ ዕቃ', Estimating: 'የዋጋ ግምት', Messages: 'መልዕክቶች', Design: 'ዲዛይን',
  Drawings: 'ሥዕሎች', 'Site forms': 'የሳይት ቅጾች', Workers: 'ሠራተኞች', 'Time cards': 'የሰዓት ካርድ', 'Monthly report': 'ወርሃዊ ሪፖርት',
  'Bonds & insurance': 'ዋስትና እና መድን', 'Design access': 'የዲዛይን ፈቃድ', 'Quality review': 'የጥራት ግምገማ',
  // Navigation entries
  'My day': 'የዛሬ ሥራዬ', 'Project progress': 'የፕሮጀክት ሂደት', Dashboard: 'ዳሽቦርድ', 'Office portfolio': 'የቢሮ ፖርትፎሊዮ', Approvals: 'ማጽደቂያ',
  Requests: 'ጥያቄዎች', Deliveries: 'ገቢ ዕቃዎች', Store: 'መጋዘን', Progress: 'የሥራ ሂደት', Procurement: 'ግዢ', 'Site photos': 'የሳይት ፎቶዎች',
  'Site diary': 'የሳይት ማስታወሻ', Quality: 'ጥራት', Concrete: 'ኮንክሪት', 'Rebar & BBS': 'ብረት እና BBS', 'Safety (HSE)': 'ደህንነት (HSE)',
  'Plant & equipment': 'ማሽነሪ እና መሣሪያ', Schedule: 'የሥራ መርሐ ግብር', 'Daily progress': 'የዕለት ሥራ ሂደት', 'Project calendar': 'የፕሮጀክት ቀን መቁጠሪያ',
  'Contract administration': 'የውል አስተዳደር', 'Client receivables': 'ከደንበኛ የሚሰበሰብ', 'Monthly tasks': 'የወሩ ሥራዎች', 'Earned value': 'የተገኘ እሴት',
  'Actual costs': 'ትክክለኛ ወጪ', 'Gate & vehicles': 'በር እና ተሽከርካሪ', Alerts: 'ማንቂያዎች', 'QR labels': 'QR መለያዎች', 'Elements & BoQ': 'ክፍሎች እና BoQ',
  Materials: 'ዕቃዎች', Reports: 'ሪፖርቶች', 'Price intelligence': 'የዋጋ መረጃ', 'Cost control': 'የወጪ ቁጥጥር', 'Subcontractor payments': 'የንዑስ ተቋራጭ ክፍያ',
  'Labour payroll': 'የሠራተኛ ደመወዝ', Finance: 'ፋይናንስ', 'Supplier invoices': 'የአቅራቢ ደረሰኞች', 'Petty cash': 'አነስተኛ ገንዘብ', 'Client billing': 'የደንበኛ ክፍያ ጥያቄ',
  'Project setup': 'የፕሮጀክት ዝግጅት', Users: 'ተጠቃሚዎች', Settings: 'ቅንብሮች', 'Audit log': 'የኦዲት መዝገብ', 'My preferences': 'የእኔ ምርጫዎች',
  'Search or jump to…': 'ይፈልጉ ወይም ይሂዱ…', Notifications: 'ማሳወቂያዎች', 'Mark all read': 'ሁሉንም እንደተነበበ', 'For me': 'ለእኔ', All: 'ሁሉም',
  "You're all caught up.": 'የሚጠብቅዎት ነገር የለም።', 'No notifications yet.': 'እስካሁን ማሳወቂያ የለም።',
  // My day
  'Work stopped': 'ሥራ ቆሟል',
  'Good day': 'እንደምን ዋሉ', "Report today's output": 'የዛሬን ሥራ ሪፖርት አድርግ', 'Request material': 'ዕቃ ጠይቅ', "Today's site diary": 'የዛሬ የሳይት ማስታወሻ',
  'Start today’s diary': 'የዛሬን ማስታወሻ ጀምር', 'Add site photos': 'የሳይት ፎቶ ጨምር', 'Add photos': 'ፎቶ ጨምር', 'Verify & approve': 'አረጋግጥ እና አጽድቅ',
  'RFIs & documents': 'RFI እና ሰነዶች', 'Receive delivery': 'ዕቃ መረከብ', 'Orders to issue': 'ለወጪ የተዘጋጁ', 'Waiting for you': 'እርስዎን የሚጠብቁ',
  Inbox: 'ገቢ ሳጥን', 'Nothing waiting for you.': 'የሚጠብቅዎት ነገር የለም።', 'My requests': 'የእኔ ጥያቄዎች', Open: 'ክፈት', 'Nothing to fix.': 'የሚስተካከል የለም።',
  'Returned — fix and resend': 'ተመልሷል — አስተካክለው ይላኩ', 'Draft — not sent': 'ረቂቅ — አልተላከም', 'Tasks running today': 'ዛሬ የሚሠሩ ሥራዎች',
  'Planned for today and not finished': 'ለዛሬ የታቀዱ ያላለቁ', 'Report output': 'ሥራ ሪፖርት አድርግ', 'No task is planned for today.': 'ለዛሬ የታቀደ ሥራ የለም።',
  'Inspections due': 'የሚጠበቁ ፍተሻዎች', 'No inspection requested for today.': 'ለዛሬ የተጠየቀ ፍተሻ የለም።',
  'Not started. Reporting today\'s output opens it.': 'አልተጀመረም። የዛሬን ሥራ ሪፖርት ሲያደርጉ ይከፈታል።',
  // Approvals
  'Everything waiting for your decision, oldest first · J/K to move, A approve, R return/reject': 'ውሳኔዎን የሚጠብቁ ሁሉ፣ ቀድሞ የመጣው መጀመሪያ',
  "You're all caught up": 'የሚጠብቅዎት ነገር የለም', 'Nothing to approve': 'የሚጸድቅ የለም', 'More queues (empty)…': 'ሌሎች ተራዎች (ባዶ)…',
  // Empty states
  'No schedule yet': 'የጊዜ ሰሌዳ የለም', 'Notify the office engineer': 'ለቢሮ መሐንዲሱ አሳውቅ', Notified: 'ተነግሯል',
};

// Area dictionaries (i18n-am/*.ts) are merged over the base list.
const AM: Record<string, string> = { ...AM_BASE, ...AM_CORE, ...AM_SITE, ...AM_MATERIALS, ...AM_PLANNING, ...AM_MONEY };

/** Every English key that has Amharic (used by the web Amharic check). */
export const AM_KEYS = (): string[] => Object.keys(AM);

/** The Amharic for an English UI string, whatever the user's language (print documents choose their own language). */
export const amharicFor = (en: string): string | undefined => AM[en];

export const isAmharic = () => calendarPref().locale === 'am';

/** The Amharic text for an English UI string when the user chose Amharic, else the English. */
export function L(en: string): string {
  return isAmharic() ? AM[en] ?? en : en;
}
