import * as XLSX from 'xlsx';
import { beforeAll, describe, expect, it } from 'vitest';
import { detectBenefitHistory, parseBenefitHistory, readWorkbook, type WorkBook } from '../../src/parsers/benefitHistory';
import type { BenefitHistory } from '../../src/parsers/types';
import { hasValueFixture, readFixture } from '../helpers/fixtures';

const XLSX_FILE = 'etrade/benefit_history.xlsx';
const round4 = (n: number) => Math.round(n * 1e4) / 1e4;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

const RS_HEADERS = [
  'Record Type',
  'Symbol',
  'Grant Date',
  'Granted Qty.',
  'Vested Qty.',
  'Sellable Qty.',
  'Pending Sale Qty.',
  'Blocked Qty.',
  'Grant Number',
  'Unvested Qty.',
  'Cancelled Qty.',
  'Date',
  'Event Type',
  'Qty. or Amount',
  'Vest Period',
  'Vest Date',
  'Granted Qty.',
  'Cancelled Qty.',
  'Vested Qty.',
  'Released Qty',
  'Sellable Qty.',
  'Blocked Qty.',
  'Taxable Gain',
  'Effective Tax Rate',
  'Withholding Amount',
];

const ESPP_HEADERS = [
  'Record Type',
  'Symbol',
  'Purchase Date',
  'Purchase Price',
  'Purchased Qty.',
  'Sellable Qty.',
  'Pending Sale Qty.',
  'Blocked Qty.',
  'Grant Date',
  'Discount Percent',
  'Grant Date FMV',
  'Purchase Date FMV',
  'Date',
  'Event Type',
  'Qty',
];

function rsRow(cells: Record<number, string>): string[] {
  return RS_HEADERS.map((_, i) => cells[i] ?? '');
}

function esppRow(cells: Record<number, string>): string[] {
  return ESPP_HEADERS.map((_, i) => cells[i] ?? '');
}

function makeWorkbook(sheets: { rs?: string[][]; espp?: string[][] }): WorkBook {
  const wb = XLSX.utils.book_new();
  if (sheets.rs) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([RS_HEADERS, ...sheets.rs]), 'Restricted Stock');
  if (sheets.espp) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([ESPP_HEADERS, ...sheets.espp]), 'ESPP');
  const bytes = new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
  return readWorkbook(bytes);
}

describe.skipIf(!hasValueFixture(XLSX_FILE))('parseBenefitHistory on the real XLSX', () => {
  let bh: BenefitHistory;
  beforeAll(() => {
    const wb = readWorkbook(readFixture(XLSX_FILE));
    expect(detectBenefitHistory(wb)).toBeGreaterThan(0);
    bh = parseBenefitHistory(wb);
  });

  it('reads grants, vests and ESPP purchases', () => {
    expect(bh.source).toBe('etrade-xlsx');
    expect(bh.grants.filter((g) => g.type === 'RSU')).toHaveLength(5);
    expect(bh.esppPurchases).toHaveLength(4);
    expect(bh.grants.filter((g) => g.type === 'ESPP')).toHaveLength(4);
    expect(bh.vests).toHaveLength(40);
    expect(bh.validation.checks.filter((c) => !c.ok)).toEqual([]);
    expect(bh.validation.ok).toBe(true);
  });

  it('reconciles held shares and cost with the client statement', () => {
    const rsu = bh.lots.filter((l) => l.source === 'RSU');
    const espp = bh.lots.filter((l) => l.source === 'ESPP');
    expect(round4(sum(rsu.map((l) => l.remainingShares)))).toBe(90);
    expect(round4(sum(espp.map((l) => l.remainingShares)))).toBe(10.5);
    expect(round4(sum(bh.lots.map((l) => l.remainingShares)))).toBe(100.5);
    expect(Math.abs(sum(bh.lots.map((l) => l.remainingCostUsdCents)) - 5000000)).toBeLessThanOrEqual(100);
  });

  it('reads the unvested schedule per grant', () => {
    const unvested: Record<string, number> = {};
    for (const v of bh.vests.filter((v) => v.status === 'unvested')) {
      unvested[v.grantNumber] = (unvested[v.grantNumber] ?? 0) + v.shares - v.cancelledShares;
    }
    expect(unvested).toEqual({ RU000011: 10, RU000012: 20, RU000013: 30, RU000014: 40 });
  });

  it('derives FMV at vest from the taxable gain', () => {
    const v = bh.vests.find((x) => x.grantNumber === 'RU000013' && x.period === 1)!;
    expect(v).toMatchObject({
      vestDate: '2025-01-15',
      shares: 6,
      vestedShares: 6,
      taxableGainUsdCents: 150000,
      fmvUsdCents: 30000,
      sharesWithheld: 2,
      taxRatePct: 30,
      status: 'vested',
    });
    const future = bh.vests.find((x) => x.grantNumber === 'RU000014' && x.period === 3)!;
    expect(future).toMatchObject({ vestDate: '2026-01-15', status: 'unvested', fmvUsdCents: null });
  });

  it('records sale events without proceeds', () => {
    expect(bh.sales.length).toBeGreaterThan(0);
    expect(bh.sales.some((s) => s.plan === 'ESPP' && s.shares! > 0)).toBe(true);
  });
});

describe('parseBenefitHistory during a trading blackout', () => {
  it('reconstructs RSU remaining shares and cost from Grant.Blocked Qty. when per-vest sellable is blank', () => {
    const wb = makeWorkbook({
      rs: [
        rsRow({
          0: 'Grant',
          1: 'ADBE',
          2: '24-JAN-2025',
          3: '16',
          4: '8',
          5: '0',
          6: '0',
          7: '6',
          8: 'RU100001',
          9: '8',
          10: '0',
        }),
        rsRow({
          0: 'Vest Schedule',
          8: 'RU100001',
          14: '1',
          15: '04/15/2025',
          16: '4',
          17: '0',
          18: '4',
          19: '4',
        }),
        rsRow({ 0: 'Tax Withholding', 8: 'RU100001', 14: '1', 22: '1200.00', 23: '25%', 24: '300.00' }),
        rsRow({
          0: 'Vest Schedule',
          8: 'RU100001',
          14: '2',
          15: '07/15/2025',
          16: '4',
          17: '0',
          18: '4',
          19: '4',
        }),
        rsRow({ 0: 'Tax Withholding', 8: 'RU100001', 14: '2', 22: '1600.00', 23: '25%', 24: '400.00' }),
        rsRow({ 0: 'Vest Schedule', 8: 'RU100001', 14: '3', 15: '10/15/2099', 16: '4', 17: '0', 18: '0', 19: '0' }),
        rsRow({ 0: 'Vest Schedule', 8: 'RU100001', 14: '4', 15: '01/15/2100', 16: '4', 17: '0', 18: '0', 19: '0' }),
      ],
    });

    const bh = parseBenefitHistory(wb);
    expect(bh.validation.checks.filter((c) => !c.ok)).toEqual([]);
    expect(bh.validation.ok).toBe(true);
    expect(bh.grants[0].sellableShares).toBe(6);
    expect(bh.lots).toHaveLength(2);
    expect(bh.lots[0]).toMatchObject({
      key: 'RU100001#1',
      netShares: 3,
      remainingShares: 3,
      costPerShareUsdCents: 30000,
      remainingCostUsdCents: 90000,
    });
    expect(bh.lots[1]).toMatchObject({
      key: 'RU100001#2',
      netShares: 3,
      remainingShares: 3,
      costPerShareUsdCents: 40000,
      remainingCostUsdCents: 120000,
    });
  });

  it('deducts RSU sales FIFO only across lots vested on or before the sale date', () => {
    const wb = makeWorkbook({
      rs: [
        // Grant 1: 3 vests of 4 net shares each; 6 shares sold across two events on 07/11/2023.
        rsRow({
          0: 'Grant',
          1: 'ADBE',
          2: '16-AUG-2021',
          3: '18',
          4: '18',
          5: '0',
          6: '0',
          7: '6',
          8: 'RU200001',
          9: '0',
          10: '0',
        }),
        rsRow({ 0: 'Event', 8: 'RU200001', 11: '07/11/2023', 12: 'Shares sold', 13: '4' }),
        rsRow({ 0: 'Event', 8: 'RU200001', 11: '07/11/2023', 12: 'Shares sold', 13: '2' }),
        rsRow({ 0: 'Vest Schedule', 8: 'RU200001', 14: '1', 15: '01/15/2023', 16: '6', 17: '0', 18: '6', 19: '6' }),
        rsRow({ 0: 'Tax Withholding', 8: 'RU200001', 14: '1', 22: '1800.00', 23: '33.33%', 24: '600.00' }),
        rsRow({ 0: 'Vest Schedule', 8: 'RU200001', 14: '2', 15: '04/15/2023', 16: '6', 17: '0', 18: '6', 19: '6' }),
        rsRow({ 0: 'Tax Withholding', 8: 'RU200001', 14: '2', 22: '1800.00', 23: '33.33%', 24: '600.00' }),
        rsRow({ 0: 'Vest Schedule', 8: 'RU200001', 14: '3', 15: '08/15/2023', 16: '6', 17: '0', 18: '6', 19: '6' }),
        rsRow({ 0: 'Tax Withholding', 8: 'RU200001', 14: '3', 22: '2400.00', 23: '33.33%', 24: '800.00' }),

        // Grant 2: sale of 4 shares on 03/01/2023 when only 3 shares had vested on 01/15/2023;
        // the 06/15/2023 vest (4 net shares) must not be consumed by the earlier sale.
        rsRow({
          0: 'Grant',
          1: 'ADBE',
          2: '16-AUG-2022',
          3: '11',
          4: '11',
          5: '0',
          6: '0',
          7: '4',
          8: 'RU200002',
          9: '0',
          10: '0',
        }),
        rsRow({ 0: 'Event', 8: 'RU200002', 11: '03/01/2023', 12: 'Shares sold', 13: '4' }),
        rsRow({ 0: 'Vest Schedule', 8: 'RU200002', 14: '1', 15: '01/15/2023', 16: '5', 17: '0', 18: '5', 19: '5' }),
        rsRow({ 0: 'Tax Withholding', 8: 'RU200002', 14: '1', 22: '1500.00', 23: '40%', 24: '600.00' }),
        rsRow({ 0: 'Vest Schedule', 8: 'RU200002', 14: '2', 15: '06/15/2023', 16: '6', 17: '0', 18: '6', 19: '6' }),
        rsRow({ 0: 'Tax Withholding', 8: 'RU200002', 14: '2', 22: '2400.00', 23: '33.33%', 24: '800.00' }),
      ],
    });

    const bh = parseBenefitHistory(wb);
    expect(bh.validation.checks.filter((c) => !c.ok)).toEqual([]);
    expect(bh.validation.ok).toBe(true);
    expect(bh.sales).toEqual([
      { date: '2023-07-11', plan: 'RSU', grantNumber: 'RU200001', shares: 4 },
      { date: '2023-07-11', plan: 'RSU', grantNumber: 'RU200001', shares: 2 },
      { date: '2023-03-01', plan: 'RSU', grantNumber: 'RU200002', shares: 4 },
    ]);

    expect(bh.lots.find((l) => l.key === 'RU200001#1')?.remainingShares).toBe(0);
    expect(bh.lots.find((l) => l.key === 'RU200001#2')).toMatchObject({
      remainingShares: 2,
      remainingCostUsdCents: 60000,
    });
    expect(bh.lots.find((l) => l.key === 'RU200001#3')?.remainingShares).toBe(4);

    expect(bh.lots.find((l) => l.key === 'RU200002#1')?.remainingShares).toBe(0);
    expect(bh.lots.find((l) => l.key === 'RU200002#2')?.remainingShares).toBe(4);
  });

  it('handles ESPP Blocked Qty. without double-counting when Sellable Qty. is also populated', () => {
    const wb = makeWorkbook({
      espp: [
        // Both Sellable Qty. and Blocked Qty. hold 9.323 (E*TRADE blackout behaviour)
        esppRow({
          0: 'Purchase',
          1: 'ADBE',
          2: '28-JUN-2024',
          3: '472.209',
          4: '9.323',
          5: '9.323',
          6: '0',
          7: '9.323',
          8: '02-JAN-2024',
          9: '15%',
          10: '580.07',
          11: '$555.54',
        }),
        // Sellable Qty. zeroed, only Blocked Qty. populated
        esppRow({
          0: 'Purchase',
          1: 'ADBE',
          2: '31-DEC-2024',
          3: '377.978',
          4: '5.5',
          5: '0',
          6: '0',
          7: '5.5',
          8: '01-JUL-2024',
          9: '15%',
          10: '560.01',
          11: '$444.68',
        }),
        // Sold lot: Sellable Qty. = 0, Blocked Qty. = ''
        esppRow({
          0: 'Purchase',
          1: 'ADBE',
          2: '30-JUN-2023',
          3: '311.151',
          4: '3.8775',
          5: '0',
          6: '0',
          7: '',
          8: '03-JAN-2022',
          9: '15%',
          10: '564.37',
          11: '$366.06',
        }),
        esppRow({ 0: 'Event', 12: '07/11/2023', 13: 'SELL', 14: '3.8775' }),
        esppRow({ 0: 'Totals', 4: '18.7005' }),
      ],
    });

    const bh = parseBenefitHistory(wb);
    expect(bh.validation.ok).toBe(true);
    expect(bh.lots).toHaveLength(3);
    expect(bh.lots[0]).toMatchObject({ key: 'ESPP#2024-06-28', remainingShares: 9.323 });
    expect(bh.lots[1]).toMatchObject({ key: 'ESPP#2024-12-31', remainingShares: 5.5 });
    expect(bh.lots[2]).toMatchObject({ key: 'ESPP#2023-06-30', remainingShares: 0 });
  });

  it('preserves non-FIFO per-vest Sellable Qty. when per-vest sellable values are populated outside blackout', () => {
    const wb = makeWorkbook({
      rs: [
        rsRow({
          0: 'Grant',
          1: 'ADBE',
          2: '24-JAN-2025',
          3: '8',
          4: '8',
          5: '3',
          6: '0',
          7: '0',
          8: 'RU300001',
          9: '0',
          10: '0',
        }),
        rsRow({ 0: 'Event', 8: 'RU300001', 11: '08/01/2025', 12: 'Shares sold', 13: '3' }),
        rsRow({
          0: 'Vest Schedule',
          8: 'RU300001',
          14: '1',
          15: '04/15/2025',
          16: '4',
          17: '0',
          18: '4',
          19: '4',
          20: '3',
        }),
        rsRow({ 0: 'Tax Withholding', 8: 'RU300001', 14: '1', 22: '1200.00', 23: '25%', 24: '300.00' }),
        rsRow({
          0: 'Vest Schedule',
          8: 'RU300001',
          14: '2',
          15: '07/15/2025',
          16: '4',
          17: '0',
          18: '4',
          19: '4',
          20: '0',
        }),
        rsRow({ 0: 'Tax Withholding', 8: 'RU300001', 14: '2', 22: '1600.00', 23: '25%', 24: '400.00' }),
      ],
    });

    const bh = parseBenefitHistory(wb);
    expect(bh.validation.ok).toBe(true);
    expect(bh.lots.find((l) => l.key === 'RU300001#1')?.remainingShares).toBe(3);
    expect(bh.lots.find((l) => l.key === 'RU300001#2')?.remainingShares).toBe(0);
  });

  it('fails the Σ sellable check when Grant.Blocked Qty. disagrees with reconstructed remaining shares', () => {
    const wb = makeWorkbook({
      rs: [
        rsRow({
          0: 'Grant',
          1: 'ADBE',
          2: '24-JAN-2025',
          3: '8',
          4: '8',
          5: '0',
          6: '0',
          7: '5', // actual net vested without sales is 6
          8: 'RU400001',
          9: '0',
          10: '0',
        }),
        rsRow({ 0: 'Vest Schedule', 8: 'RU400001', 14: '1', 15: '04/15/2025', 16: '4', 17: '0', 18: '4', 19: '4' }),
        rsRow({ 0: 'Tax Withholding', 8: 'RU400001', 14: '1', 22: '1200.00', 23: '25%', 24: '300.00' }),
        rsRow({ 0: 'Vest Schedule', 8: 'RU400001', 14: '2', 15: '07/15/2025', 16: '4', 17: '0', 18: '4', 19: '4' }),
        rsRow({ 0: 'Tax Withholding', 8: 'RU400001', 14: '2', 22: '1600.00', 23: '25%', 24: '400.00' }),
      ],
    });

    const bh = parseBenefitHistory(wb);
    expect(bh.validation.ok).toBe(false);
    expect(bh.validation.checks.find((c) => c.name === 'RU400001: Σ sellable')).toEqual({
      name: 'RU400001: Σ sellable',
      expected: 5,
      actual: 6,
      ok: false,
    });
  });

  it('recovers Shares sold quantity when Excel has an empty numFmt leaving formatted text blank', () => {
    const wb = makeWorkbook({
      rs: [
        rsRow({
          0: 'Grant',
          1: 'ADBE',
          2: '24-JAN-2025',
          3: '10',
          4: '10',
          5: '0',
          6: '0',
          7: '4',
          8: 'RU500001',
          9: '0',
          10: '0',
        }),
        rsRow({ 0: 'Event', 8: 'RU500001', 11: '08/01/2025', 12: 'Shares sold', 13: '4' }),
        rsRow({ 0: 'Vest Schedule', 8: 'RU500001', 14: '1', 15: '04/15/2025', 16: '5', 17: '0', 18: '5', 19: '5' }),
        rsRow({ 0: 'Tax Withholding', 8: 'RU500001', 14: '1', 22: '1500.00', 23: '20%', 24: '300.00' }),
        rsRow({ 0: 'Vest Schedule', 8: 'RU500001', 14: '2', 15: '07/15/2025', 16: '5', 17: '0', 18: '5', 19: '5' }),
        rsRow({ 0: 'Tax Withholding', 8: 'RU500001', 14: '2', 22: '1500.00', 23: '20%', 24: '300.00' }),
      ],
    });
    const addr = XLSX.utils.encode_cell({ r: 2, c: 13 });
    wb.Sheets['Restricted Stock'][addr] = { t: 'n', v: 4, w: '' };

    const bh = parseBenefitHistory(wb);
    expect(bh.validation.ok).toBe(true);
    expect(bh.sales).toEqual([{ date: '2025-08-01', plan: 'RSU', grantNumber: 'RU500001', shares: 4 }]);
    expect(bh.lots.find((l) => l.key === 'RU500001#1')?.remainingShares).toBe(0);
    expect(bh.lots.find((l) => l.key === 'RU500001#2')?.remainingShares).toBe(4);
  });
});
