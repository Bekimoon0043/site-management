import { describe, expect, it } from 'vitest';
import { calcItem, itemVariance, orderAllowances, type EstimateAllowance } from '../contract-estimating';

describe('calcItem (mirrors app.est_calc)', () => {
  it('two units at 100 plus three hours at 50 is 350; 10 % on direct gives 385', () => {
    const lines = [
      { kind: 'material' as const, description: 'm', factor: 2, rate: 100 },
      { kind: 'labour' as const, description: 'l', factor: 3, rate: 50 },
    ];
    expect(calcItem(lines, []).direct).toBe(350);
    const r = calcItem(lines, [{ kind: 'overhead', basis: 'direct', pct: 10, seq: 1 }]);
    expect(r.internal_cost).toBeCloseTo(385);
    expect(r.incomplete).toBe(false);
  });

  it('waste and freight are never applied twice; profit and VAT on top of internal cost', () => {
    const lines = [
      { kind: 'material' as const, description: 'Cement', factor: 7, rate: 1000, waste_pct: 5, delivered: false },
      { kind: 'material' as const, description: 'Sand', factor: 0.5, rate: 2000, delivered: true },
      { kind: 'labour' as const, description: 'Gang', factor: 3, rate: 50 },
    ];
    const allow: EstimateAllowance[] = [
      { kind: 'tax', basis: 'running', pct: 15, seq: 9 }, { kind: 'profit', basis: 'running', pct: 10, seq: 4 },
      { kind: 'waste', basis: 'running', pct: 10, seq: 1 }, { kind: 'freight', basis: 'running', pct: 10, seq: 2 },
      { kind: 'overhead', basis: 'running', pct: 10, seq: 3 },
    ];
    const r = calcItem(lines, allow, 40);
    expect(r.direct).toBeCloseTo(8500);
    expect(r.breakdown.find((b) => b.kind === 'waste')?.base).toBeCloseTo(1000);
    expect(r.breakdown.find((b) => b.kind === 'freight')?.base).toBeCloseTo(7350);
    expect(r.internal_cost).toBeCloseTo(10268.5);
    expect(r.tender).toBeCloseTo(11295.35);
    expect(r.tender_incl_tax).toBeCloseTo(12989.65);
    expect(r.selling).toBeCloseTo(10268.5 * 1.4);
  });

  it('missing inputs make the rate incomplete', () => {
    expect(calcItem([], []).incomplete).toBe(true);
    expect(calcItem([{ kind: 'plant', description: 'Mixer', factor: 1, rate: null }], []).incomplete).toBe(true);
  });

  it('orders cost additions before profit and tax', () => {
    const o = orderAllowances([{ kind: 'tax', basis: 'running', pct: 15, seq: 1 }, { kind: 'profit', basis: 'running', pct: 10, seq: 2 },
      { kind: 'contingency', basis: 'running', pct: 5, seq: 3 }]);
    expect(o.map((a) => a.kind)).toEqual(['contingency', 'profit', 'tax']);
  });

  it('splits a change into quantity and price variance', () => {
    const v = itemVariance(100, 50, 120, 55);
    expect(v.quantity).toBe(1000);
    expect(v.price).toBe(600);
    expect(v.total).toBe(1600);
  });
});
