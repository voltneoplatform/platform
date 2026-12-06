import { createStaff, createTestApp, resetData, type TestContext } from './helpers';

/** Security review, 6 Dec 2026 (T151): at most 10 wrong codes per account in 24 hours. */
describe('Daily cap on wrong sign-in codes', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  beforeEach(async () => {
    await resetData(ctx.prisma);
    ctx.otp.sent.length = 0;
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  const ask = (identifier: string) =>
    ctx.http.post('/v1/auth/otp/request').send({ identifier }).expect(202);
  const guess = (identifier: string, code: string) =>
    ctx.http.post('/v1/auth/otp/verify').send({ identifier, code });
  const wrong = (right: string) => (right === '000000' ? '111111' : '000000');

  it('stops sending and accepting staff codes after 10 wrong ones, quietly', async () => {
    const email = 'target@voltneo.test';
    const staff = await createStaff(ctx.prisma, 'FINANCE', { email });
    // Five wrong guesses use up a code, so the attacker asks for new ones.
    for (let round = 0; round < 2; round++) {
      await ask(email);
      const right = ctx.otp.sent.at(-1)!.code;
      for (let i = 0; i < 5; i++) await guess(email, wrong(right)).expect(401);
    }
    expect(await ctx.prisma.signInFailure.count({ where: { subject: `staff:${staff.id}` } })).toBe(
      10,
    );

    // Same reply as always, but no code goes out, and even a right code is refused.
    const sentBefore = ctx.otp.sent.length;
    const reply = await ask(email);
    expect(reply.body).toEqual({ sent: true, expiresInSeconds: 300, via: 'EMAIL' });
    expect(ctx.otp.sent).toHaveLength(sentBefore);
    expect(await ctx.prisma.otpChallenge.count({ where: { staffId: staff.id } })).toBe(2);

    // A day later the old failures no longer count.
    await ctx.prisma.signInFailure.updateMany({
      data: { at: new Date(Date.now() - 25 * 60 * 60 * 1000) },
    });
    await ask(email);
    expect(ctx.otp.sent).toHaveLength(sentBefore + 1);
    await guess(email, ctx.otp.sent.at(-1)!.code).expect(200);
    // A correct code clears the record.
    expect(await ctx.prisma.signInFailure.count()).toBe(0);
  });

  it('refuses a right staff code once the cap is reached', async () => {
    const email = 'capped@voltneo.test';
    const staff = await createStaff(ctx.prisma, 'SUPPORT', { email });
    await ask(email);
    const right = ctx.otp.sent.at(-1)!.code;
    await ctx.prisma.signInFailure.createMany({
      data: Array.from({ length: 10 }, () => ({ subject: `staff:${staff.id}` })),
    });
    await guess(email, right).expect(401);
  });

  it('caps Driver App codes per phone number the same way', async () => {
    const phone = '+919830077777';
    await ctx.prisma.signInFailure.createMany({
      data: Array.from({ length: 10 }, () => ({ subject: `driver:${phone}` })),
    });
    const before = await ctx.prisma.driverOtpChallenge.count();
    await ctx.http.post('/v1/driver-auth/code/request').send({ phone }).expect(202);
    // Nothing is created for a capped number (or an unknown one); the reply is the same.
    expect(await ctx.prisma.driverOtpChallenge.count()).toBe(before);
  });
});
