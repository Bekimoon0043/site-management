// Print-document language (IPC / payment certificates, monthly progress report, price adjustment working).
// Independent of the console language: the print/preview screen picks English, Amharic or bilingual
// (Amharic under the English, as Ethiopian government and client submissions usually ask for). Uses the
// same Amharic dictionary as L() (lib/i18n.ts + i18n-am/*.ts), keyed by the English text.
// Figures stay in Western digits; dates stay Gregorian, with the Ethiopian date added on key dates in
// Amharic / bilingual (or when the user prefers the Ethiopian calendar).
import { createElement, type ReactNode } from 'react';
import { amharicFor, isAmharic } from './i18n';
import { calendarPref } from './calendar';
import { formatEthiopian } from './contract-control';

export type PrintLang = 'en' | 'am' | 'bi';
export const PRINT_LANGS: readonly PrintLang[] = ['en', 'am', 'bi'];
/** Option labels (English keys; the picker shows them in the console language). */
export const PRINT_LANG_LABELS: Record<PrintLang, string> = { en: 'English', am: 'Amharic', bi: 'Bilingual (English + Amharic)' };
export const defaultPrintLang = (): PrintLang => (isAmharic() ? 'am' : 'en');
export const isPrintLang = (v: unknown): v is PrintLang => v === 'en' || v === 'am' || v === 'bi';

type Vars = Record<string, string | number>;
/** 'No. {no}' + { no: 3 } → 'No. 3'. Unknown placeholders stay as they are. */
export const fill = (s: string, vars: Vars = {}) => s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));

// ---- amounts in words ------------------------------------------------------------------------------------------
const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen',
  'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const SCALES = ['', 'Thousand', 'Million', 'Billion', 'Trillion'];
const hundreds = (n: number) => {
  const h = Math.floor(n / 100), r = n % 100;
  const rest = r < 20 ? ONES[r] : TENS[Math.floor(r / 10)] + (r % 10 ? `-${ONES[r % 10]}` : '');
  return [h ? `${ONES[h]} Hundred` : '', rest].filter(Boolean).join(' ');
};
const groups = (v: number) => {
  const cents = Math.round(Math.abs(v) * 100);
  const out: number[] = [];
  for (let whole = Math.floor(cents / 100); whole > 0; whole = Math.floor(whole / 1000)) out.push(whole % 1000);
  return { groups: out, cents: String(cents % 100).padStart(2, '0') };
};

/** 6857475.91 → "Six Million Eight Hundred Fifty-Seven Thousand Four Hundred Seventy-Five & 91/100" */
export function amountInWords(v: number) {
  const g = groups(v);
  const parts = g.groups.map((c, i) => (c ? `${hundreds(c)}${SCALES[i] ? ` ${SCALES[i]}` : ''}` : '')).filter(Boolean).reverse();
  return `${v < 0 ? 'Minus ' : ''}${parts.join(' ') || 'Zero'} & ${g.cents}/100`;
}

const AM_ONES = ['', 'አንድ', 'ሁለት', 'ሦስት', 'አራት', 'አምስት', 'ስድስት', 'ሰባት', 'ስምንት', 'ዘጠኝ'];
const AM_TENS = ['', 'አሥር', 'ሃያ', 'ሠላሳ', 'አርባ', 'ሃምሳ', 'ስልሳ', 'ሰባ', 'ሰማንያ', 'ዘጠና'];
const AM_SCALES = ['', 'ሺህ', 'ሚሊዮን', 'ቢሊዮን', 'ትሪሊዮን'];
const amHundreds = (n: number) => {
  const h = Math.floor(n / 100), t = Math.floor((n % 100) / 10), o = n % 10;
  const tens = t === 1 ? (o ? `አሥራ ${AM_ONES[o]}` : 'አሥር') : [AM_TENS[t], AM_ONES[o]].filter(Boolean).join(' ');
  return [h ? `${AM_ONES[h]} መቶ` : '', tens].filter(Boolean).join(' ');
};
/** 6857475.91 → "ስድስት ሚሊዮን ስምንት መቶ ሃምሳ ሰባት ሺህ አራት መቶ ሰባ አምስት ብር ከ91/100" (cheque style). */
export function amountInWordsAm(v: number) {
  const g = groups(v);
  const parts = g.groups.map((c, i) => (c ? `${amHundreds(c)}${AM_SCALES[i] ? ` ${AM_SCALES[i]}` : ''}` : '')).filter(Boolean).reverse();
  return `${v < 0 ? 'ሲቀነስ ' : ''}${parts.join(' ') || 'ዜሮ'} ብር ከ${g.cents}/100`;
}

// ---- dates -----------------------------------------------------------------------------------------------------
const AM_GREG_MONTHS = ['ጃንዩወሪ', 'ፌብሩወሪ', 'ማርች', 'ኤፕሪል', 'ሜይ', 'ጁን', 'ጁላይ', 'ኦገስት', 'ሴፕቴምበር', 'ኦክቶበር', 'ኖቬምበር', 'ዲሴምበር'];
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const toDate = (v: unknown): Date | null => {
  if (!v) return null;
  const s = v instanceof Date ? '' : String(v);
  const d = v instanceof Date ? v : new Date(DATE_ONLY.test(s) ? `${s}T00:00:00Z` : s);
  return Number.isNaN(d.getTime()) ? null : d;
};
/** Gregorian "15 Dec 2026" (date-only values read as calendar dates, timestamps in local time). */
export function gregorian(v: unknown): string {
  const d = toDate(v);
  if (!d) return v ? String(v) : '';
  const utc = typeof v === 'string' && DATE_ONLY.test(v);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', ...(utc ? { timeZone: 'UTC' } : {}) });
}
/** Ethiopian label for a stored date ("ታኅሣሥ 6, 2019 ዓ.ም." / "Tahsas 6, 2019 E.C."). */
export function ethiopian(v: unknown, lang: 'en' | 'am'): string {
  const d = toDate(v);
  if (!d) return '';
  const label = typeof v === 'string' && DATE_ONLY.test(v) ? formatEthiopian(v, lang) : formatEthiopian(d, lang);
  return `${label} ${lang === 'am' ? 'ዓ.ም.' : 'E.C.'}`;
}

// ---- translator ------------------------------------------------------------------------------------------------
export interface PrintT {
  lang: PrintLang;
  /** Label: English, Amharic, or (bilingual) English with the Amharic beneath. */
  tx: (en: string) => ReactNode;
  /** Same as plain text (attributes, table headers): bilingual is "English / አማርኛ". */
  ts: (en: string) => string;
  /** Sentence with {placeholders}; amVars replaces vars in the Amharic (e.g. amounts in words). */
  tf: (en: string, vars?: Vars, amVars?: Vars) => ReactNode;
  tfs: (en: string, vars?: Vars, amVars?: Vars) => string;
  /** Gregorian date; with eth, the Ethiopian date is added in Amharic / bilingual (or for Ethiopian-calendar users). */
  date: (v: unknown, eth?: boolean) => string;
  /** "December 2026" / "ዲሴምበር 2026" for a YYYY-MM-.. month. */
  month: (m: string) => string;
  /** Amount in words for the certificate sentence (Amharic words in Amharic, English otherwise). */
  words: (v: number, which?: 'en' | 'am') => string;
  /** The HTML lang attribute for the document. */
  htmlLang: string;
}

const both = (en: string, am: string | undefined): ReactNode => (!am || am === en ? en
  : createElement('span', { className: 'pl-bi' }, createElement('span', { className: 'pl-en' }, en), createElement('span', { className: 'pl-am', lang: 'am' }, am)));

export function printT(lang: PrintLang): PrintT {
  const am = (en: string) => amharicFor(en);
  const ts = (en: string) => {
    if (lang === 'en') return en;
    const a = am(en);
    if (lang === 'am') return a ?? en;
    return a && a !== en ? `${en} / ${a}` : en;
  };
  const tfs = (en: string, vars: Vars = {}, amVars?: Vars) => {
    const e = fill(en, vars);
    if (lang === 'en') return e;
    const a = am(en) !== undefined ? fill(am(en)!, { ...vars, ...amVars }) : undefined;
    if (lang === 'am') return a ?? e;
    return a && a !== e ? `${e} / ${a}` : e;
  };
  const monthEn = (m: string) => new Date(`${m.slice(0, 7)}-15T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const monthAm = (m: string) => `${AM_GREG_MONTHS[Number(m.slice(5, 7)) - 1] ?? ''} ${m.slice(0, 4)}`;
  return {
    lang,
    htmlLang: lang === 'am' ? 'am' : 'en',
    ts,
    tfs,
    tx: (en) => (lang === 'bi' ? both(en, am(en)) : ts(en)),
    tf: (en, vars = {}, amVars) => {
      if (lang !== 'bi') return tfs(en, vars, amVars);
      const a = am(en);
      return both(fill(en, vars), a === undefined ? undefined : fill(a, { ...vars, ...amVars }));
    },
    date: (v, eth = false) => {
      const g = gregorian(v);
      if (!eth || !g || !toDate(v)) return g;
      if (lang !== 'en') return `${g} (${ethiopian(v, 'am')})`;
      return calendarPref().calendar === 'ethiopian' ? `${g} (${ethiopian(v, 'en')})` : g;
    },
    month: (m) => (lang === 'en' ? monthEn(m) : lang === 'am' ? monthAm(m) : `${monthEn(m)} / ${monthAm(m)}`),
    words: (v, which) => ((which ?? (lang === 'en' ? 'en' : 'am')) === 'am' ? amountInWordsAm(v) : amountInWords(v)),
  };
}
