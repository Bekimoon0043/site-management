import { describe, expect, it } from 'vitest';
import { checkAnswers, csvCell, fieldKey, type FormSchema } from '../contract-forms';

describe('csvCell', () => {
  it('neutralises spreadsheet formulas', () => {
    expect(csvCell('=HYPERLINK("http://x","click")')).toBe(`"'=HYPERLINK(""http://x"",""click"")"`);
    expect(csvCell('+1+2')).toBe("'+1+2");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('-cmd')).toBe("'-cmd");
    expect(csvCell('\tx')).toBe("'\tx");
  });
  it('keeps numbers numeric and quotes separators', () => {
    expect(csvCell(-5)).toBe('-5');
    expect(csvCell(3.5)).toBe('3.5');
    expect(csvCell('a, b')).toBe('"a, b"');
    expect(csvCell(true)).toBe('Yes');
    expect(csvCell(['x', 'y'])).toBe('x; y');
    expect(csvCell(null)).toBe('');
  });
});

describe('fieldKey', () => {
  it('builds unique snake_case keys', () => {
    expect(fieldKey('Edge protection OK?')).toBe('edge_protection_ok');
    expect(fieldKey('Edge protection OK?', ['edge_protection_ok'])).toBe('edge_protection_ok_2');
    expect(fieldKey('3 m height')).toBe('f_3_m_height');
    expect(fieldKey('ሀ')).toBe('field');
  });
});

describe('checkAnswers', () => {
  const schema: FormSchema = { sections: [{ title: 'S', fields: [
    { key: 'a', label: 'A', type: 'text', required: true },
    { key: 'n', label: 'N', type: 'number', min: 0, max: 10 },
    { key: 'c', label: 'C', type: 'checklist', required: true },
    { key: 'p', label: 'P', type: 'photo', required: true },
  ] }] };
  it('flags missing, out of range, failed without note and missing photos', () => {
    expect(checkAnswers(schema, { n: 11, c: 'fail' })).toEqual({ a: 'Required', n: 'At most 10', c__note: 'Say what failed', p: 'Add a photo' });
  });
  it('passes a complete form', () => {
    expect(checkAnswers(schema, { a: 'x', n: 3, c: 'fail', c__note: 'fixed' }, () => 1)).toEqual({});
  });
});
