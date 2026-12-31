import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { amharicFor } from '../i18n';
import { amountInWords, amountInWordsAm, ethiopian, fill, gregorian, printT } from '../print-i18n';

const src = join(import.meta.dirname, '..', '..');
const PRINT_FILES = [
  'components/billing/IpcCertificate.tsx', 'components/reports/MonthlyReportSheet.tsx', 'components/reports/PriceAdjustment.tsx',
  'pages/billing/IpcDetail.tsx', 'pages/payments/CertificateDetail.tsx', 'components/PrintLangPicker.tsx',
];
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('print translator', () => {
  it('English stays English', () => {
    const t = printT('en');
    expect(t.ts('PAYMENT CERTIFICATE')).toBe('PAYMENT CERTIFICATE');
    expect(t.tx('Main Contract')).toBe('Main Contract');
    expect(t.tf('No. {no}', { no: 4 })).toBe('No. 4');
    expect(t.htmlLang).toBe('en');
  });

  it('Amharic uses the shared dictionary, whatever the console language', () => {
    const t = printT('am');
    expect(t.ts('PAYMENT CERTIFICATE')).toBe('የክፍያ ሰርተፊኬት');
    expect(t.ts('Consultant')).toBe('አማካሪ');
    expect(t.ts('Contractor')).toBe('ተቋራጭ');
    expect(t.ts('4. Retention released')).toContain('ማቆያ');
    expect(t.tfs('{pct} VAT', { pct: '15%' })).toBe('15% ተ.እ.ታ');
    expect(t.tf('No. {no} (Final)', { no: 7 })).toBe('ቁጥር 7 (የመጨረሻ)');
    expect(t.htmlLang).toBe('am');
  });

  it('falls back to the English for text without Amharic (e.g. typed by users)', () => {
    expect(printT('am').ts('C-25 concrete to columns')).toBe('C-25 concrete to columns');
    expect(printT('bi').tx('C-25 concrete to columns')).toBe('C-25 concrete to columns');
  });

  it('bilingual puts the Amharic under the English', () => {
    const t = printT('bi');
    expect(t.ts('Main Contract')).toBe('Main Contract / ዋና ውል');
    const node = t.tx('Main Contract') as ReactElement<{ className: string; children: ReactElement<{ className: string; children: string }>[] }>;
    expect(isValidElement(node)).toBe(true);
    expect(node.props.className).toBe('pl-bi');
    const [en, am] = node.props.children;
    expect(en.props.children).toBe('Main Contract');
    expect(am.props.className).toBe('pl-am');
    expect(am.props.children).toBe('ዋና ውል');
    // amVars replace only in the Amharic line (amount in Amharic words)
    const s = t.tfs('We certify that the Contractor is now entitled to the sum of Birr {words} ({amount})', { words: 'One & 00/100', amount: '1.00' }, { words: 'አንድ ብር ከ00/100' });
    expect(s).toBe('We certify that the Contractor is now entitled to the sum of Birr One & 00/100 (1.00) / ተቋራጩ አንድ ብር ከ00/100 (1.00) እንዲከፈለው የሚገባ መሆኑን እናረጋግጣለን።');
  });

  it('fill keeps unknown placeholders', () => {
    expect(fill('{a} and {b}', { a: 1 })).toBe('1 and {b}');
  });

  it('dates stay Gregorian; Amharic adds the Ethiopian date on key dates', () => {
    expect(gregorian('2026-12-15')).toBe('15 Dec 2026');
    expect(printT('en').date('2026-12-15', true)).toBe('15 Dec 2026');
    expect(printT('am').date('2026-12-15')).toBe('15 Dec 2026');
    expect(ethiopian('2026-12-15', 'am')).toBe('ታኅሣሥ 6, 2019 ዓ.ም.');
    expect(printT('am').date('2026-12-15', true)).toBe('15 Dec 2026 (ታኅሣሥ 6, 2019 ዓ.ም.)');
    expect(printT('bi').date('2026-09-11', true)).toBe(`${gregorian('2026-09-11')} (መስከረም 1, 2019 ዓ.ም.)`);
    expect(printT('am').date(null, true)).toBe('');
  });

  it('month labels', () => {
    expect(printT('en').month('2026-12-01')).toBe('December 2026');
    expect(printT('am').month('2026-12-01')).toBe('ዲሴምበር 2026');
    expect(printT('bi').month('2026-01-01')).toBe('January 2026 / ጃንዩወሪ 2026');
  });
});

describe('amounts in words', () => {
  it('English', () => {
    expect(amountInWords(6857475.91)).toBe('Six Million Eight Hundred Fifty-Seven Thousand Four Hundred Seventy-Five & 91/100');
    expect(amountInWords(0)).toBe('Zero & 00/100');
    expect(amountInWords(1000000)).toBe('One Million & 00/100');
  });
  it('Amharic', () => {
    expect(amountInWordsAm(6857475.91)).toBe('ስድስት ሚሊዮን ስምንት መቶ ሃምሳ ሰባት ሺህ አራት መቶ ሰባ አምስት ብር ከ91/100');
    expect(amountInWordsAm(15)).toBe('አሥራ አምስት ብር ከ00/100');
    expect(amountInWordsAm(10)).toBe('አሥር ብር ከ00/100');
    expect(amountInWordsAm(2001000.5)).toBe('ሁለት ሚሊዮን አንድ ሺህ ብር ከ50/100');
    expect(amountInWordsAm(0)).toBe('ዜሮ ብር ከ00/100');
    expect(printT('am').words(120)).toBe('አንድ መቶ ሃያ ብር ከ00/100');
    expect(printT('en').words(120)).toBe('One Hundred Twenty & 00/100');
  });
});

describe('print documents', () => {
  const uses = PRINT_FILES.flatMap((f) => {
    const s = readFileSync(join(src, f), 'utf8');
    return [...s.matchAll(/\b(?:tx|ts|tf|tfs)\(\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => ({ f, k: m[1].replace(/\\(['\\])/g, '$1') }));
  });

  it('finds the print strings', () => {
    expect(uses.length).toBeGreaterThan(150);
  });

  it('every printed label has Amharic with the same {placeholders}', () => {
    const missing = uses.filter(({ k }) => amharicFor(k) === undefined).map(({ f, k }) => `${f}: ${k}`);
    expect(missing).toEqual([]);
    const mismatched = uses.filter(({ k }) => amharicFor(k) !== undefined && placeholders(k).join() !== placeholders(amharicFor(k)!).join())
      .map(({ f, k }) => `${f}: ${k}`);
    expect(mismatched).toEqual([]);
  });

  it('IPC terminology', () => {
    const am = (k: string) => amharicFor(k) ?? '';
    expect(am('PAYMENT CERTIFICATE')).toBe('የክፍያ ሰርተፊኬት');
    expect(am('9. Advance Repayment')).toContain('ቅድመ ክፍያ');
    expect(am('4. Retention ({pct} × (1 − 2))')).toContain('ማቆያ');
    expect(am('12. VAT for net sum ({pct} × (1 − 2))')).toContain('ተ.እ.ታ');
    expect(am('Main Contract')).toContain('ውል');
  });
});
