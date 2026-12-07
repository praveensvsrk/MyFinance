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

  it('detects the interest-only certificate without bank name text and with wrapped headers', () => {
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
    expect(cert).toEqual({
      source: 'ubi-cert',
      accountLast4: '4321',
      fyStart: 2025,
      sanctioned: 1_000_000_000,
      releaseDate: '2020-01-15',
      emi: 7_500_000,
      closingDate: '2026-03-31',
      closingOutstanding: 980_000_000,
      interestCharged: 80_000_000,
      totalPaid: 150_000_000,
      principalPaid: 70_000_000,
      interestPaid: 80_000_000,
      validation: {
        ok: true,
        checks: [{ name: 'principal + interest = total paid', expected: 150_000_000, actual: 150_000_000, ok: true }],
        notes: [],
      },
    });
  });

  it('rejects the online interest-only Loan Interest Certificate with a clear message', () => {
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

    expect(() => parseUbiCertificate(linesOf(text))).toThrow(/interest-only certificate/i);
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
