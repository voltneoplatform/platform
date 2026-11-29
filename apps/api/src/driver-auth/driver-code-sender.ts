import { Logger } from '@nestjs/common';
import { SendEmailCommand } from '@aws-sdk/client-sesv2';
import type { SesConfig } from '../config/app-config';
import { SMS_LANGUAGES } from '@voltneo/shared';
import { TEXTS, type Lang } from '../documents/texts';
import type { SmsGatewayHubClient } from '../messaging/smsgatewayhub';
import type { SesLike } from '../auth/otp-sender';
import { SESv2Client } from '@aws-sdk/client-sesv2';

export interface DriverCodeMessage {
  /** +91XXXXXXXXXX */
  phone: string;
  code: string;
  /** The language of the drivers on this phone (the first one's if they differ). */
  language: Lang;
  /** Names on this phone, for the test-site email only. */
  names: string[];
  /** Driver App sign-in (default) or a registration check read out to staff. */
  purpose?: CodePurpose;
  /**
   * The driver's own email, for when codes go by email until SMS is switched on
   * (founder, 29 Nov 2026). Without one, an email sender sends nothing.
   */
  email?: string | null;
}

export type CodePurpose = 'sign_in' | 'registration';

/**
 * Delivers driver codes (Driver App sign-in, registration). By SMS once the DLT
 * template is approved; until then by email to the driver (to the founder on the
 * test site); in development, to the server log.
 */
export interface DriverCodeSender {
  /** Whether a code can be delivered for a driver who reads this language. */
  canSend(language: Lang, purpose?: CodePurpose): boolean;
  /** Whether such a code goes to the driver's email (SMS not switched on yet). */
  viaEmail(language: Lang, purpose?: CodePurpose): boolean;
  send(m: DriverCodeMessage): Promise<void>;
}

export const DRIVER_CODE_SENDER = Symbol('DRIVER_CODE_SENDER');

/** Automated tests: keeps codes in memory. */
export class MemoryDriverCodeSender implements DriverCodeSender {
  readonly sent: DriverCodeMessage[] = [];
  /** Tests switch this on to act as production does before SMS is approved. */
  emailMode = false;
  canSend(): boolean {
    return true;
  }
  viaEmail(): boolean {
    return this.emailMode;
  }
  async send(m: DriverCodeMessage): Promise<void> {
    this.sent.push(m);
  }
  lastCodeFor(phone: string): string | undefined {
    for (let i = this.sent.length - 1; i >= 0; i--) {
      if (this.sent[i]!.phone === phone && (!this.emailMode || this.sent[i]!.email)) {
        return this.sent[i]!.code;
      }
    }
    return undefined;
  }
}

/** Development only: the code goes to the server log. */
export class LogDriverCodeSender implements DriverCodeSender {
  private readonly logger = new Logger('DriverCode');
  canSend(): boolean {
    return true;
  }
  viaEmail(): boolean {
    return false;
  }
  async send(m: DriverCodeMessage): Promise<void> {
    const what = m.purpose === 'registration' ? 'Registration' : 'Driver App';
    this.logger.warn(`[dev] ${what} code for ${m.phone} (${m.names.join(', ')}): ${m.code}`);
  }
}

/** SMS through SMSGatewayHub on the approved DLT sign-in template, in the driver's language. */
export class SmsDriverCodeSender implements DriverCodeSender {
  constructor(
    private readonly client: SmsGatewayHubClient,
    private readonly ttlMinutes: number,
  ) {}
  canSend(language: Lang, purpose: CodePurpose = 'sign_in'): boolean {
    // Founder, 29 Nov 2026: English SMS only for now; callers fall back to English.
    return (
      SMS_LANGUAGES.includes(language) &&
      this.client.ready(purpose === 'registration' ? 'registration_code' : 'sign_in_code', language)
    );
  }
  viaEmail(): boolean {
    return false;
  }
  async send(m: DriverCodeMessage): Promise<void> {
    const registration = m.purpose === 'registration';
    const p = { code: m.code, minutes: String(this.ttlMinutes) };
    const text = registration
      ? TEXTS[m.language].registrationCodeSms(p)
      : TEXTS[m.language].signInCodeSms(p);
    await this.client.send({
      to: m.phone,
      text,
      key: registration ? 'registration_code' : 'sign_in_code',
      lang: m.language,
      otp: true,
    });
  }
}

/**
 * Until SMS is switched on (founder, 29 Nov 2026): the code goes by email to the
 * driver's own address. On the test site every code goes to the founder instead
 * (`redirectTo`), naming the driver's address, so test drivers need no real email.
 */
export class EmailDriverCodeSender implements DriverCodeSender {
  private readonly logger = new Logger('DriverCode');
  private readonly client: SesLike;
  constructor(
    private readonly ses: SesConfig,
    private readonly ttlMinutes: number,
    private readonly redirectTo: string | null = null,
    client?: SesLike,
  ) {
    this.client =
      client ??
      new SESv2Client({
        region: ses.region,
        credentials: { accessKeyId: ses.accessKeyId, secretAccessKey: ses.secretAccessKey },
      });
  }
  canSend(): boolean {
    return true;
  }
  viaEmail(): boolean {
    return true;
  }
  async send(m: DriverCodeMessage): Promise<void> {
    const to = this.redirectTo ?? m.email ?? null;
    const registration = m.purpose === 'registration';
    if (!to) {
      // Same reply as an unknown number: the account has no email to send to.
      this.logger.warn(
        `No email for ${registration ? 'registration' : 'sign-in'} code to ${m.phone}`,
      );
      return;
    }
    const p = { code: m.code, minutes: String(this.ttlMinutes) };
    // The SMS wording (English, T144/T145), so drivers see one message either way.
    const lines = [registration ? TEXTS.EN.registrationCodeSms(p) : TEXTS.EN.signInCodeSms(p)];
    if (this.redirectTo) {
      lines.push(
        '',
        `Test site: this code is for ${m.names.join(', ')} (${m.phone}${m.email ? `, ${m.email}` : ''}). ` +
          "On the real site it goes to the driver's own email until SMS is switched on.",
      );
    }
    const subject = `${registration ? 'Registration' : 'Sign-in'} code ${m.code}`;
    await this.client.send(
      new SendEmailCommand({
        FromEmailAddress: this.ses.from,
        Destination: { ToAddresses: [to] },
        Content: {
          Simple: {
            Subject: {
              Data: this.redirectTo ? `[Test site] ${subject}` : subject,
              Charset: 'UTF-8',
            },
            Body: { Text: { Data: lines.join('\n'), Charset: 'UTF-8' } },
          },
        },
      }),
    );
  }
}

/** SMS when the template for that language is approved, otherwise the fallback (if any). */
export class RoutingDriverCodeSender implements DriverCodeSender {
  constructor(
    private readonly sms: SmsDriverCodeSender | null,
    private readonly fallback: DriverCodeSender | null,
  ) {}
  canSend(language: Lang, purpose?: CodePurpose): boolean {
    return Boolean(
      this.sms?.canSend(language, purpose) || this.fallback?.canSend(language, purpose),
    );
  }
  viaEmail(language: Lang, purpose?: CodePurpose): boolean {
    if (this.sms?.canSend(language, purpose)) return false;
    return Boolean(this.fallback?.viaEmail(language, purpose));
  }
  async send(m: DriverCodeMessage): Promise<void> {
    if (this.sms?.canSend(m.language, m.purpose)) return this.sms.send(m);
    if (this.fallback) return this.fallback.send(m);
    throw new Error('No way to send Driver App codes yet');
  }
}
