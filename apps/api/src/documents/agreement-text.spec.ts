import { describe, expect, it } from 'vitest';
import {
  SCHEDULE6_PROVIDERS,
  agreementParts,
  ordinal,
  schedule6,
  type Block,
} from './agreement-text';

const parts = agreementParts({
  graceDays: 3,
  lateFee: '₹100',
  lateFeeCapDays: 30,
  lateFeeCap: '₹3,000',
  recoveryAfterDays: 30,
  serviceHours: 48,
  headOfficeAddress: 'Head Office, Kolkata',
});

const flat = (b: Block) =>
  typeof b === 'string' ? b : 'ol' in b ? b.ol.join(' ') : b.ul.join(' ');
const clause = (no: string) => {
  const c = parts.flatMap((p) => p.clauses).find((x) => x.no === no);
  if (!c) throw new Error(`no clause ${no}`);
  return c.blocks.map(flat).join(' ');
};
const all = parts.flatMap((p) => p.clauses.map((c) => c.blocks.map(flat).join(' '))).join(' ');

describe('agreement text (founder decisions T106)', () => {
  it('treats capacity below 60% as a fault', () => {
    expect(clause('C6')).toContain('below 60% of its rated capacity');
  });

  it('does not replace a stolen battery, and instalments continue', () => {
    expect(clause('C9')).toContain('does not replace a Battery that is stolen, lost or destroyed');
    expect(clause('C9')).toContain('continue to pay');
  });

  it('allows disabling at once for a serious breach, with 7 days to explain', () => {
    expect(clause('E3')).toContain('disable the Battery at once');
    expect(clause('E3')).toContain('within 7 days of the notice');
  });

  it('settles disputes by optional mediation, then the courts at Kolkata, keeping consumer rights', () => {
    expect(clause('F5')).toContain('mediation');
    expect(clause('F5')).toContain('courts at Kolkata');
    expect(clause('F5')).toContain('consumer protection law');
    expect(all).not.toMatch(/arbitrat/i);
  });

  it('says Volt Neo pays the stamp duty', () => {
    expect(clause('F11')).toContain('Volt Neo pays the stamp duty');
  });

  it('prints no support numbers or response times, and no open blanks (lawyer approved, 28 Nov 2026)', () => {
    expect(all).not.toMatch(/to be confirmed/i);
  });

  it('keeps the warranty with Volt Neo after transfer, and data for 8 years with no deletion', () => {
    expect(clause('E10')).toContain('warranty on the Battery stays with Volt Neo');
    const s6 = schedule6(SCHEDULE6_PROVIDERS).join(' ');
    expect(s6).toContain('8 years after this Agreement ends');
    expect(s6).toContain('You cannot ask for it to be deleted');
    expect(s6).toContain('our GPS device provider');
  });

  it('writes the final-notice day as an English ordinal', () => {
    expect([1, 2, 3, 4, 5, 11, 12, 13, 21, 22, 23].map(ordinal)).toEqual([
      '1st',
      '2nd',
      '3rd',
      '4th',
      '5th',
      '11th',
      '12th',
      '13th',
      '21st',
      '22nd',
      '23rd',
    ]);
    expect(all).not.toMatch(/\b3th\b/);
  });
});

describe('co-owner clause (founder, 30 Nov 2026)', () => {
  const values = {
    graceDays: 3,
    lateFee: '₹100',
    lateFeeCapDays: 30,
    lateFeeCap: '₹3,000',
    recoveryAfterDays: 30,
    serviceHours: 48,
    headOfficeAddress: 'Head Office, Kolkata',
  };
  const numbers = (v: Parameters<typeof agreementParts>[0]) =>
    agreementParts(v)[0]!.clauses.map((c) => c.no);

  it('is printed only when there is a co-owner', () => {
    expect(numbers(values)).not.toContain('A8');
    expect(numbers({ ...values, coOwnerName: null })).not.toContain('A8');
    expect(numbers({ ...values, coOwnerName: 'Mita Das' }).at(-1)).toBe('A8');
  });

  it('makes both responsible for every payment and joint owners at the end', () => {
    const a8 = agreementParts({ ...values, coOwnerName: 'Mita Das' })[0]!.clauses.at(-1)!;
    const text = a8.blocks.map(flat).join(' ');
    expect(text).toContain('Mita Das (the Co-owner)');
    expect(text).toMatch(/each responsible for the whole of the Down Payment, every Instalment/);
    expect(text).toMatch(/property of the Driver and the Co-owner together/);
    expect(text).not.toContain('[to be confirmed');
  });
});
