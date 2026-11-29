import {
  DRIVER_CODE_SENDER,
  type MemoryDriverCodeSender,
} from '../src/driver-auth/driver-code-sender';
import { bearer, createTestApp, loginAs, resetData, type TestContext } from './helpers';
import { activeAgreement, makeDriver } from './fixtures';

type Login = Awaited<ReturnType<typeof loginAs>>;

/**
 * Founder, 29 Nov 2026: until SMS is switched on (DLT), driver codes go by email —
 * the registration code to the driver's own email, the Driver App code to the
 * email on the driver's record.
 */
describe('Driver codes by email until SMS is switched on', () => {
  let ctx: TestContext;
  let codes: MemoryDriverCodeSender;
  let ops: Login;

  beforeAll(async () => {
    ctx = await createTestApp();
    codes = ctx.app.get<MemoryDriverCodeSender>(DRIVER_CODE_SENDER);
  });
  beforeEach(async () => {
    ctx.clock.reset();
    await resetData(ctx.prisma);
    codes.sent.length = 0;
    codes.emailMode = false;
    ops = await loginAs(ctx, 'OPERATIONS_MANAGER');
  });
  afterEach(() => {
    codes.emailMode = false;
    ctx.clock.reset();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it("sends the registration code to the driver's email, which must be the one saved", async () => {
    codes.emailMode = true;
    const phone = '9830077001';
    const send = (body: Record<string, unknown>) =>
      ctx.http
        .post('/v1/drivers/phone-codes')
        .set(bearer(ops.token))
        .send({ phone, language: 'BN', ...body });
    expect((await send({}).expect(422)).body.code).toBe('EMAIL_NEEDED');
    await send({ email: 'not-an-email' }).expect(400);
    const sent = (await send({ email: ' Rahim.Das@Example.com ' }).expect(201)).body;
    expect(sent).toMatchObject({ sentTo: 'EMAIL', email: 'rahim.das@example.com' });
    expect(codes.sent.at(-1)).toMatchObject({
      phone: '+919830077001',
      email: 'rahim.das@example.com',
      purpose: 'registration',
    });
    await ctx.http
      .post('/v1/drivers/phone-codes/confirm')
      .set(bearer(ops.token))
      .send({ checkId: sent.checkId, code: codes.sent.at(-1)!.code })
      .expect(200);

    // Saved with another email (or none): refused, the check stays unused.
    const refused = await ctx.http
      .post('/v1/drivers')
      .set(bearer(ops.token))
      .send({
        name: 'Rahim Das',
        phone,
        phoneCheckId: sent.checkId,
        email: 'other@example.com',
        language: 'BN',
        dateOfBirth: '1990-01-15',
        addressLine: '12 Station Road',
        district: 'South 24 Parganas',
        pinCode: '743329',
        nomineeName: 'Sita Das',
        nomineeRelation: 'Wife',
        nomineePhone: '9123400000',
        vehicle: { registration: 'WB 19 X 7001', type: 'TOTO', ownedByDriver: true },
      })
      .expect(422);
    expect(refused.body.code).toBe('EMAIL_MISMATCH');
    const d = await makeDriver(ctx, ops.token, {
      phone,
      phoneCheckId: sent.checkId,
      email: 'rahim.das@example.com',
    });
    expect(d.phone).toBe('+919830077001');
  });

  it('sends the Driver App code to the email on the record, with the same reply for every number', async () => {
    const t = { ops: ops.token, finance: '', pm: '' };
    const fin = await loginAs(ctx, 'FINANCE');
    const pm = await loginAs(ctx, 'PLAN_MANAGER');
    t.finance = fin.token;
    t.pm = pm.token;
    const a = await activeAgreement(ctx, t);
    codes.emailMode = true;
    codes.sent.length = 0;
    const request = (phone: string) =>
      ctx.http.post('/v1/driver-auth/code/request').send({ phone }).expect(202);

    // A driver registered before email was compulsory, with no email: nothing goes
    // out, and the reply is the usual one.
    await ctx.prisma.driver.updateMany({ where: { phone: a.driverPhone }, data: { email: null } });
    const none = await request(a.driverPhone);
    expect(none.body).toMatchObject({ sent: true, via: 'EMAIL' });
    expect((await request('9000000009')).body).toEqual(none.body);
    expect(codes.sent.at(-1)?.email ?? null).toBeNull();

    await ctx.prisma.driver.updateMany({
      where: { phone: a.driverPhone },
      data: { email: 'driver@example.com' },
    });
    ctx.clock.set(new Date(Date.now() + 60_000)); // after the resend wait
    await request(a.driverPhone);
    const last = codes.sent.at(-1)!;
    expect(last).toMatchObject({ phone: a.driverPhone, email: 'driver@example.com' });
    const ok = await ctx.http
      .post('/v1/driver-auth/code/verify')
      .send({ phone: a.driverPhone, code: last.code })
      .expect(200);
    expect(ok.body.session.driver.id).toBeTruthy();
  });

  it('says SMS once SMS is switched on', async () => {
    const res = await ctx.http
      .post('/v1/driver-auth/code/request')
      .send({ phone: '9000000009' })
      .expect(202);
    expect(res.body.via).toBe('SMS');
  });
});
