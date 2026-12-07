import type { LoanCertificate } from './types';
import { linesText, type Line } from './pdfText';
import { fyStartOf, parseDate, parsePaise } from './normalize';
import { check, validation } from './validation';

const DATE_PART = String.raw`(?:\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}|\d{1,2}[-/][A-Za-z]{3,9}[-/]\d{4}|\d{1,2}[-/]\d{1,2}[-/]\d{4})`;
const PERIOD_RE = new RegExp(
  String.raw`for\s+the\s+period\s*from\s*:?\s*(${DATE_PART})\s+to\s*:?\s*(${DATE_PART})`,
  'i',
);
const FALLBACK_FROM_TO_RE = new RegExp(
  String.raw`from\s*:?\s*(${DATE_PART})\s+to\s*:?\s*(${DATE_PART})`,
  'i',
);
const GEN_DATE_RE = new RegExp(
  String.raw`Generation\s+Date(?:\s+and\s+Time)?\s*:?\s*(${DATE_PART})`,
  'i',
);
const TABLE_ROW_RE =
  /(?:^|\s)([Xx*\d]{2,}\d{4})\s+([A-Za-z][A-Za-z0-9\s/&().-]*?)\s+([A-Z]{3})\s+(-?[\d,]+(?:\.\d+)?)\s+(-?[\d,]+(?:\.\d+)?)(?=\s|$)/g;

function isDetailedFormat(text: string): boolean {
  return /UNION BANK OF INDIA/i.test(text) && /CERTIFICATE/.test(text) && /Limit Sanctioned/i.test(text);
}

function isSummaryFormat(text: string): boolean {
  return (
    /Loan\s+Interest\s+Certificate/i.test(text) &&
    ((/Interest\s+Amount\s+Credited/i.test(text) && /Interest\s+Amount\s+Debited/i.test(text)) ||
      (/Account\s+Number/i.test(text) && /Scheme\s+Type/i.test(text) && /Interest\s+Amount/i.test(text)))
  );
}

export function detectUbiCertificate(text: string): number {
  return isDetailedFormat(text) || isSummaryFormat(text) ? 1 : 0;
}

function need(m: RegExpMatchArray | null, what: string): RegExpMatchArray {
  if (!m) throw new Error(`UBI certificate: "${what}" not found`);
  return m;
}

function parseDetailedCertificate(t: string): LoanCertificate {
  const fy = need(t.match(/From\s*:\s*(\d\d-\d\d-\d{4})\s*To\s*:\s*(\d\d-\d\d-\d{4})/), 'financial year');
  const acct = need(t.match(/A\/c No\.\s*(\d{6,})/), 'account number');
  const sanctioned = need(t.match(/Limit Sanctioned\s*Rs\.?\s*([\d,]+)/i), 'Limit Sanctioned');
  const release = need(t.match(/Date of release\s*(\d\d-\d\d-\d{4})/i), 'Date of release');
  const emi = need(t.match(/Amount of EMI[^\n]*?Rs\.?\s*([\d,]+)/i), 'Amount of EMI');
  const balance = need(t.match(/Balance in the Loan A\/c as on (\d\d-\d\d-\d{4})\s*Rs\.?\s*([\d,]+)/i), 'Balance');
  const interest = need(t.match(/Interest charged during the Financial Year\s*Rs\.?\s*([\d,]+)/i), 'Interest charged');
  const total = need(t.match(/Total amount paid during the Financial\s*Rs\.?\s*([\d,]+)/i), 'Total amount paid');
  const principal = need(t.match(/towards\s*Principal\s*Rs\.\s*Rs\.?\s*([\d,]+)/i), 'towards Principal');
  const interestPaid = need(t.match(/towards\s*Interest\s*Rs\.\s*Rs\.?\s*([\d,]+)/i), 'towards Interest');

  const periodFrom = parseDate(fy[1]);
  const totalPaid = parsePaise(total[1]);
  const principalPaid = parsePaise(principal[1]);
  const interestPaidPaise = parsePaise(interestPaid[1]);

  return {
    source: 'ubi-cert',
    accountLast4: acct[1].slice(-4),
    fyStart: fyStartOf(periodFrom),
    periodFrom,
    sanctioned: parsePaise(sanctioned[1]),
    releaseDate: parseDate(release[1]),
    emi: parsePaise(emi[1]),
    closingDate: parseDate(balance[1]),
    closingOutstanding: parsePaise(balance[2]),
    interestCharged: parsePaise(interest[1]),
    totalPaid,
    principalPaid,
    interestPaid: interestPaidPaise,
    validation: validation([check('principal + interest = total paid', totalPaid, principalPaid + interestPaidPaise)]),
  };
}

interface SummaryRow {
  account: string;
  schemeType: string;
  currency: string;
  creditedRaw: string;
  debitedRaw: string;
}

function parseSummaryCertificate(t: string): LoanCertificate {
  const period = need(t.match(PERIOD_RE) ?? t.match(FALLBACK_FROM_TO_RE), 'financial year');
  const periodFrom = parseDate(period[1].replace(/\s+/g, ' '));
  const periodTo = parseDate(period[2].replace(/\s+/g, ' '));
  const fyStart = fyStartOf(periodFrom);
  const fyEnd = fyStartOf(periodTo);

  const headerMatch = t.match(/Interest\s+Amount\s+Debited/i) ?? t.match(/\bDebited\b/i);
  const afterHeader =
    headerMatch && headerMatch.index !== undefined ? t.slice(headerMatch.index + headerMatch[0].length) : t;
  const footerMatch = afterHeader.match(/(?:Certificate\s+Details|Customer\s+ID)/i);
  const tableSlice =
    footerMatch && footerMatch.index !== undefined ? afterHeader.slice(0, footerMatch.index) : afterHeader;

  const rows: SummaryRow[] = [];
  TABLE_ROW_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TABLE_ROW_RE.exec(tableSlice)) !== null) {
    rows.push({
      account: match[1],
      schemeType: match[2],
      currency: match[3],
      creditedRaw: match[4],
      debitedRaw: match[5],
    });
  }
  if (rows.length === 0) {
    throw new Error('UBI certificate: "loan account row" not found');
  }

  const chosen = rows.find((row) => /home|housing/i.test(row.schemeType)) ?? rows[0];
  const credited = parsePaise(chosen.creditedRaw);
  const debited = parsePaise(chosen.debitedRaw);
  const interestCharged = Math.max(0, debited - credited);
  const accountLast4 = chosen.account.slice(-4);

  const checks = [
    check('certificate period matches one financial year', fyStart, fyEnd),
    check('currency is INR', 'INR', chosen.currency.toUpperCase()),
  ];

  const notes: string[] = ['Interest-only certificate (no principal, EMI or closing balance).'];
  const genMatch = t.match(GEN_DATE_RE);
  if (genMatch) {
    const genDate = parseDate(genMatch[1].replace(/\s+/g, ' '));
    if (genDate < periodTo) {
      notes.push(`Generated on ${genDate}, before ${periodTo}.`);
    }
  }
  if (credited > 0) {
    notes.push(`Net of interest credited (${chosen.creditedRaw}).`);
  }
  if (rows.length > 1) {
    notes.push(
      `Certificate listed ${rows.length} loan accounts; imported ${chosen.schemeType.replace(/\s+/g, ' ').trim()} ending in ${accountLast4}.`,
    );
  }

  return {
    source: 'ubi-cert',
    accountLast4,
    fyStart,
    periodFrom,
    closingDate: periodTo,
    interestCharged,
    validation: validation(checks, notes),
  };
}

export function parseUbiCertificate(lines: Line[]): LoanCertificate {
  const t = linesText(lines);
  if (isSummaryFormat(t) || (!/Limit Sanctioned/i.test(t) && /Loan\s+Interest\s+Certificate/i.test(t))) {
    return parseSummaryCertificate(t);
  }
  return parseDetailedCertificate(t);
}

