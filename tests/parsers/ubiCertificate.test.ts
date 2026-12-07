import { beforeAll, describe, expect, it } from 'vitest';
import { detectUbiCertificate, parseUbiCertificate } from '../../src/parsers/ubiCertificate';
import { linesText, type Line } from '../../src/parsers/pdfText';
import type { LoanCertificate } from '../../src/parsers/types';
import { fixtureLines, hasValueFixture } from '../helpers/fixtures';

const CERT = 'ubi/loan_certificate.pdf';

function linesOf(text: string): Line[] {
  return text.split('\n').map((line, i) => ({
    page: 1,
    y: (i + 1) * 12,
    cells: [{ x: 40, xe: 400, s: line }],
    text: line,
  }));
}

describe('detectUbiCertificate', () => {
  it('detects the detailed certificate by bank name, CERTIFICATE and Limit Sanctioned', () => {
    expect(detectUbiCertificate('UNION BANK OF INDIA\nCERTIFICATE\n(a) Limit Sanctioned Rs. 1')).toBeGreaterThan(0);
    expect(detectUbiCertificate('UNION BANK OF INDIA\nStatement of Account')).toBe(0);
  });

  it('detects the online summary certificate without bank name text and with wrapped headers', () => {
    expect(
      detectUbiCertificate(
        'Loan Interest Certificate\nAccount Number Scheme Type Currency Interest Amount Credited Interest Amount Debited',
      ),
    ).toBeGreaterThan(0);
    expect(
      detectUbiCertificate(
        'Loan Interest Certificate\nAccount Number Scheme Type\nCurrency Interest Amount\nCredited Debited',
      ),
    ).toBeGreaterThan(0);
    expect(detectUbiCertificate('Loan Interest Certificate\nNo table columns here')).toBe(0);
  });
});

describe('parseUbiCertificate (synthetic)', () => {
  it('parses the detailed certificate format', () => {
    const text = [
      'UNION BANK OF INDIA',
      'CERTIFICATE',
      'From : 01-04-2025 To : 31-03-2026',
      'A/c No. 12345678904321',
      '(a) Limit Sanctioned Rs. 1,00,00,000',
      '(b) Date of release 15-01-2020',
      '(c) Amount of EMI Rs. 75,000',
      '(d) Balance in the Loan A/c as on 31-03-2026 Rs. 98,00,000',
      '(e) Interest charged during the Financial Year Rs. 8,00,000',
      '(f) Total amount paid during the Financial Rs. 15,00,000',
      'towards Principal Rs. Rs. 7,00,000',
      'towards Interest Rs. Rs. 8,00,000',
    ].join('\n');

    const cert = parseUbiCertificate(linesOf(text));
    expect(cert).toMatchObject({
      source: 'ubi-cert',
      accountLast4: '4321',
      fyStart: 2025,
      periodFrom: '2025-04-01',
      sanctioned: 1_000_000_000,
      releaseDate: '2020-01-15',
      emi: 7_500_000,
      closingDate: '2026-03-31',
      closingOutstanding: 980_000_000,
      interestCharged: 80_000_000,
      totalPaid: 150_000_000,
      principalPaid: 70_000_000,
      interestPaid: 80_000_000,
    });
    expect(cert.validation.ok).toBe(true);
  });

  it('parses the online summary Loan Interest Certificate without principal or closing balance', () => {
    const text = [
      'A. BORROWER',
      '10 EXAMPLE ROAD',
      'Loan Interest Certificate',
      'This is to certify that A. BORROWER is maintaining following loan account/s with',
      'us. The interest paid/accured/charged for the under mentioned account for the period from 01 Apr 2026 to 31 Mar 2027 is as',
      'follows -',
      'Account Number Scheme Type Currency Interest Amount Credited Interest Amount Debited',
      '123456789004321 Home Loan INR 0.0 450000.00',
      'Certificate Details',
      'Customer ID 112233445',
      'Branch SAMPLE BRANCH',
      'Generation Date and Time 07 Dec 2026 05:26 PM',
    ].join('\n');

    const cert = parseUbiCertificate(linesOf(text));
    expect(cert).toEqual({
      source: 'ubi-cert',
      accountLast4: '4321',
      fyStart: 2026,
      periodFrom: '2026-04-01',
      closingDate: '2027-03-31',
      interestCharged: 45_000_000,
      validation: {
        ok: true,
        checks: [
          { name: 'certificate period matches one financial year', expected: 2026, actual: 2026, ok: true },
          { name: 'currency is INR', expected: 'INR', actual: 'INR', ok: true },
        ],
        notes: [
          'Interest-only certificate (no principal, EMI or closing balance).',
          'Generated on 2026-12-07, before 2027-03-31.',
        ],
      },
    });
    expect(cert.sanctioned).toBeUndefined();
    expect(cert.emi).toBeUndefined();
    expect(cert.closingOutstanding).toBeUndefined();
    expect(cert.principalPaid).toBeUndefined();
    expect(cert.totalPaid).toBeUndefined();
  });

  it('nets non-zero Interest Amount Credited and notes it', () => {
    const text = [
      'Loan Interest Certificate',
      'for the period from 01 Apr 2025 to 31 Mar 2026 is as follows -',
      'Account Number Scheme Type Currency Interest Amount Credited Interest Amount Debited',
      '998877665501234 Home Loan INR 1250.50 450000.00',
      'Certificate Details',
      'Generation Date and Time 15 Apr 2026 10:00 AM',
    ].join('\n');

    const cert = parseUbiCertificate(linesOf(text));
    expect(cert.interestCharged).toBe(44_874_950);
    expect(cert.validation.ok).toBe(true);
    expect(cert.validation.notes).toEqual([
      'Interest-only certificate (no principal, EMI or closing balance).',
      'Net of interest credited (1250.50).',
    ]);
  });

  it('handles wrapped lines, comma-grouped amounts and masked account numbers', () => {
    const text = [
      'Loan Interest Certificate',
      'for the period from 01',
      'Apr 2025 to 31 Mar 2026',
      'Account Number Scheme Type Currency Interest Amount Credited Interest Amount',
      'Debited',
      'XXXXXXXX4321 Housing Loan',
      '(Floating) INR 0.0 1,25,000.50',
      'Customer ID 999888777',
    ].join('\n');

    const cert = parseUbiCertificate(linesOf(text));
    expect(cert.accountLast4).toBe('4321');
    expect(cert.fyStart).toBe(2025);
    expect(cert.closingDate).toBe('2026-03-31');
    expect(cert.interestCharged).toBe(12_500_050);
    expect(cert.validation.ok).toBe(true);
  });

  it('prefers the Home Loan row when multiple loan accounts appear', () => {
    const text = [
      'Loan Interest Certificate',
      'for the period from 01 Apr 2025 to 31 Mar 2026',
      'Account Number Scheme Type Currency Interest Amount Credited Interest Amount Debited',
      '111122223309999 Car Loan INR 0.0 25000.00',
      '111122223304321 Home Loan INR 0.0 320000.00',
      'Certificate Details',
    ].join('\n');

    const cert = parseUbiCertificate(linesOf(text));
    expect(cert.accountLast4).toBe('4321');
    expect(cert.interestCharged).toBe(32_000_000);
    expect(cert.validation.notes).toContain(
      'Certificate listed 2 loan accounts; imported Home Loan ending in 4321.',
    );
  });

  it('flags multi-FY ranges and non-INR currencies in validation checks', () => {
    const text = [
      'Loan Interest Certificate',
      'for the period from 01 Apr 2025 to 31 Mar 2027',
      'Account Number Scheme Type Currency Interest Amount Credited Interest Amount Debited',
      '****4321 Home Loan USD 0.0 1000.00',
    ].join('\n');

    const cert = parseUbiCertificate(linesOf(text));
    expect(cert.validation.ok).toBe(false);
    expect(cert.validation.checks).toEqual([
      { name: 'certificate period matches one financial year', expected: 2025, actual: 2026, ok: false },
      { name: 'currency is INR', expected: 'INR', actual: 'USD', ok: false },
    ]);
  });

  it('reports clear errors when period or loan row is missing', () => {
    expect(() =>
      parseUbiCertificate(linesOf('Loan Interest Certificate\nAccount Number Scheme Type Currency\n123456 Home Loan INR 0.0 100.00')),
    ).toThrow('UBI certificate: "financial year" not found');

    expect(() =>
      parseUbiCertificate(
        linesOf(
          'Loan Interest Certificate\nfor the period from 01 Apr 2026 to 31 Mar 2027\nAccount Number Scheme Type Currency Interest Amount Credited Interest Amount Debited\nCertificate Details',
        ),
      ),
    ).toThrow('UBI certificate: "loan account row" not found');
  });
});

describe.skipIf(!hasValueFixture(CERT))('parseUbiCertificate on the real certificate', () => {
  let c: LoanCertificate;
  beforeAll(async () => {
    const lines = await fixtureLines(CERT);
    expect(detectUbiCertificate(linesText(lines))).toBeGreaterThan(0);
    c = parseUbiCertificate(lines);
  });

  it('reads every labelled field', () => {
    expect(c).toMatchObject({
      source: 'ubi-cert',
      fyStart: 2025,
      sanctioned: 1000000000,
      releaseDate: '2020-01-15',
      emi: 7500000,
      closingDate: '2026-03-31',
      closingOutstanding: 980000000,
      interestCharged: 80000000,
      totalPaid: 150000000,
      principalPaid: 70000000,
      interestPaid: 80000000,
    });
    expect(c.accountLast4).toMatch(/^\d{4}$/);
    expect(c.validation.ok).toBe(true);
  });
});
