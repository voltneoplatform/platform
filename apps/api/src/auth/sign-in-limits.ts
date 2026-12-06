import { Global, Inject, Injectable, Module } from '@nestjs/common';
import { CLOCK, type Clock } from '../common/clock';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { PrismaService } from '../prisma/prisma.service';

const WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * A cap on wrong sign-in codes per account (security review, 6 Dec 2026, T151).
 * Each code allows a few guesses, but new codes can be asked for every 30
 * seconds, so without a daily cap a patient attacker could keep guessing. After
 * SIGN_IN_FAILURE_LIMIT wrong codes in 24 hours, no new code is sent and no
 * code is accepted for that account until the oldest failure is 24 hours old.
 * A correct code clears the count.
 *
 * Subjects: `staff:<id>`, `driver:<phone>` (Driver App) and `register:<phone>`
 * (registration codes).
 */
@Injectable()
export class SignInLimits {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async blocked(subject: string): Promise<boolean> {
    const since = new Date(this.clock.now().getTime() - WINDOW_MS);
    const failures = await this.prisma.signInFailure.count({
      where: { subject, at: { gt: since } },
    });
    return failures >= this.config.signInFailureLimit;
  }

  async failed(subject: string, ip: string | null | undefined): Promise<void> {
    await this.prisma.signInFailure.create({
      data: { subject, ip: ip ?? null, at: this.clock.now() },
    });
  }

  async succeeded(subject: string): Promise<void> {
    await this.prisma.signInFailure.deleteMany({ where: { subject } });
  }
}

@Global()
@Module({ providers: [SignInLimits], exports: [SignInLimits] })
export class SignInLimitsModule {}
