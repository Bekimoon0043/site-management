// Print-language choice on print/preview screens (IPC, payment certificates, monthly report). Starts in the
// console language; the document below follows it on screen and on paper.
import { useMemo, useState } from 'react';
import { Languages } from 'lucide-react';
import { L } from '../lib/i18n';
import { defaultPrintLang, PRINT_LANGS, printT, type PrintLang, type PrintT } from '../lib/print-i18n';

export function usePrintLang(): [PrintLang, (l: PrintLang) => void, PrintT] {
  const [lang, setLang] = useState<PrintLang>(defaultPrintLang);
  const t = useMemo(() => printT(lang), [lang]);
  return [lang, setLang, t];
}

export function PrintLangPicker({ value, onChange }: { value: PrintLang; onChange: (l: PrintLang) => void }) {
  const label = { en: L('English'), am: L('Amharic'), bi: L('Bilingual (English + Amharic)') };
  return (
    <label className="print-lang no-print" title={L('Language of the printed document')}>
      <Languages size={14} aria-hidden />
      <span className="sr-only">{L('Print language')}</span>
      <select value={value} aria-label={L('Print language')} onChange={(e) => onChange(e.target.value as PrintLang)}>
        {PRINT_LANGS.map((l) => <option key={l} value={l}>{label[l]}</option>)}
      </select>
    </label>
  );
}
