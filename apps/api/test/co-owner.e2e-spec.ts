import { bearer, createTestApp, loginAs, resetData, type TestContext } from './helpers';
import {
  approvedDriver,
  makeBattery,
  makeBatteryType,
  nextSeventeenth,
  publishedPlan,
  readyDriver,
  uploadKyc,
} from './fixtures';

/** Founder, 30 Nov 2026: an optional co-owner, a joint owner and payer. */
describe('Co-owner', () => {
  let ctx: TestContext;
  let ops: Awaited<ReturnType<typeof loginAs>>;
  let n = 0;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  beforeEach(async () => {
    await resetData(ctx.prisma);
    ops = await loginAs(ctx, 'OPERATIONS_MANAGER');
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  const coOwner = (driverId: string, extra: Record<string, unknown> = {}, token = ops.token) =>
    ctx.http
      .put(`/v1/drivers/${driverId}/co-owner`)
      .set(bearer(token))
      .send({
        name: 'Mita Das',
        relationToDriver: 'Wife',
        relativeRelation: 'WIFE_OF',
        relativeName: 'Ramesh Das',
        phone: '9123499999',
        dateOfBirth: '1992-03-04',
        addressLine: '12 Station Road',
        district: 'South 24 Parganas',
        pinCode: '743329',
        ...extra,
      });

  /** Uploads and verifies the co-owner's voter ID (address), PAN and photo. */
  const verifiedCoOwnerDocs = async (driverId: string) => {
    n += 1;
    await uploadKyc(ctx, ops.token, driverId, {
      type: 'VOTER_ID',
      number: `XYZ${String(2000000 + n).slice(-7)}`,
      usedForAddress: 'true',
      coOwner: 'true',
    }).expect(201);
    await uploadKyc(ctx, ops.token, driverId, {
      type: 'PAN',
      number: `PQRST${String(5000 + n).padStart(4, '0')}K`,
      coOwner: 'true',
    }).expect(201);
    const res = await uploadKyc(ctx, ops.token, driverId, {
      type: 'DRIVER_PHOTO',
      coOwner: 'true',
    }).expect(201);
    let last = res.body;
    for (const doc of res.body.coOwner.documents as { id: string }[]) {
      last = (
        await ctx.http.post(`/v1/kyc-documents/${doc.id}/verify`).set(bearer(ops.token)).expect(200)
      ).body;
    }
    return last;
  };

  const item = (body: { readiness: { items: { item: string }[] } }, name: string) =>
    body.readiness.items.find((i) => i.item === name);

  it("needs the co-owner's documents verified before approval", async () => {
    const d = await readyDriver(ctx, ops.token);
    const added = await coOwner(d.id).expect(200);
    expect(added.body.coOwner).toMatchObject({
      name: 'Mita Das',
      relationToDriver: 'Wife',
      phone: '+919123499999',
      dateOfBirth: '1992-03-04',
      relative: { relation: 'WIFE_OF', name: 'Ramesh Das' },
      documents: [],
    });
    expect(added.body.readiness.ready).toBe(false);
    expect(item(added.body, 'CO_OWNER_KYC_VERIFIED')).toEqual({
      item: 'CO_OWNER_KYC_VERIFIED',
      applies: true,
      done: false,
    });
    const refused = await ctx.http
      .post(`/v1/drivers/${d.id}/approve`)
      .set(bearer(ops.token))
      .send({})
      .expect(422);
    expect(refused.body.code).toBe('NOT_READY');

    const done = await verifiedCoOwnerDocs(d.id);
    // The driver's own documents stay separate from the co-owner's.
    expect(done.documents).toHaveLength(3);
    expect(done.coOwner.documents).toHaveLength(3);
    expect(done.coOwner.documents.map((x: { label: string }) => x.label)).toContain(
      'Co-owner photo',
    );
    expect(done.coOwner.kyc.every((k: { done: boolean }) => k.done)).toBe(true);
    expect(done.readiness.ready).toBe(true);
    await ctx.http.post(`/v1/drivers/${d.id}/approve`).set(bearer(ops.token)).send({}).expect(200);
  });

  it('checks the details and keeps the two files apart', async () => {
    const d = await readyDriver(ctx, ops.token);
    const early = await uploadKyc(ctx, ops.token, d.id, {
      type: 'DRIVER_PHOTO',
      coOwner: 'true',
    }).expect(422);
    expect(early.body.code).toBe('NO_CO_OWNER');
    await coOwner(d.id, { dateOfBirth: '2015-01-01' }).expect(400);
    await coOwner(d.id, { relativeName: null }).expect(400);
    await coOwner(d.id, { phone: '12345' }).expect(400);
    await coOwner(d.id).expect(200);
    // The driver's own PAN cannot go on the co-owner's file.
    const driverPan = await ctx.prisma.kycDocument.findFirstOrThrow({
      where: { driverId: d.id, type: 'PAN' },
    });
    expect(driverPan.coOwnerId).toBeNull();
    const pan = await ctx.prisma.kycDocument.findFirstOrThrow({
      where: { driverId: d.id, type: 'PAN' },
      select: { id: true },
    });
    const full = (
      await ctx.http.post(`/v1/kyc-documents/${pan.id}/reveal`).set(bearer(ops.token)).expect(200)
    ).body.number as string;
    const same = await uploadKyc(ctx, ops.token, d.id, {
      type: 'PAN',
      number: full,
      coOwner: 'true',
    }).expect(409);
    expect(same.body.message).toContain("driver's file");
    // Correcting the details keeps the same co-owner.
    const first = (await coOwner(d.id).expect(200)).body.coOwner.id;
    const fixed = await coOwner(d.id, { phone: '9123488888' }).expect(200);
    expect(fixed.body.coOwner).toMatchObject({ id: first, phone: '+919123488888' });
  });

  it('lets head office ask for a co-owner, which re-opens an approval', async () => {
    const pm = await loginAs(ctx, 'PLAN_MANAGER');
    const typeId = (await makeBatteryType(ctx, pm.token)).id;
    const { plan } = await publishedPlan(ctx, pm.token, typeId);
    const d = await approvedDriver(ctx, ops.token, plan.id);
    const agent = await loginAs(ctx, 'FIELD_AGENT');
    await ctx.http
      .post(`/v1/drivers/${d.id}/co-owner-required`)
      .set(bearer(agent.token))
      .send({ required: true })
      .expect(403);
    const asked = await ctx.http
      .post(`/v1/drivers/${d.id}/co-owner-required`)
      .set(bearer(ops.token))
      .send({ required: true })
      .expect(200);
    expect(asked.body.coOwnerRequired).toBe(true);
    expect(asked.body.onboarding.approval).toBe('AWAITING');
    expect(asked.body.onboarding.approvalReason).toBe('Head office asked for a co-owner');
    expect(item(asked.body, 'CO_OWNER_ADDED')).toMatchObject({ applies: true, done: false });
    await ctx.http.post(`/v1/drivers/${d.id}/approve`).set(bearer(ops.token)).send({}).expect(422);

    await coOwner(d.id, {}, agent.token).expect(200);
    const ready = await verifiedCoOwnerDocs(d.id);
    expect(ready.readiness.ready).toBe(true);
    await ctx.http.post(`/v1/drivers/${d.id}/approve`).set(bearer(ops.token)).send({}).expect(200);

    // A co-owner's name changing after approval re-opens it; a new phone does not.
    const phone = await coOwner(d.id, { phone: '9123477777' }).expect(200);
    expect(phone.body.onboarding.approval).toBe('APPROVED');
    const renamed = await coOwner(d.id, { name: 'Mita Rani Das' }).expect(200);
    expect(renamed.body.onboarding.approval).toBe('AWAITING');
  });

  it('is fixed on the agreement, printed on it, and kept when removed', async () => {
    const pm = await loginAs(ctx, 'PLAN_MANAGER');
    const typeId = (await makeBatteryType(ctx, pm.token)).id;
    const { plan } = await publishedPlan(ctx, pm.token, typeId);
    const d = await approvedDriver(ctx, ops.token, plan.id);
    await coOwner(d.id).expect(200);
    await verifiedCoOwnerDocs(d.id);
    await ctx.http.post(`/v1/drivers/${d.id}/approve`).set(bearer(ops.token)).send({}).expect(200);
    const battery = await makeBattery(ctx, ops.token, typeId);
    const a = (
      await ctx.http
        .post('/v1/agreements')
        .set(bearer(ops.token))
        .send({
          driverId: d.id,
          batteryId: battery.id,
          dueDay: 17,
          firstDueDate: nextSeventeenth(),
        })
        .expect(201)
    ).body;
    expect(a.coOwner).toMatchObject({ name: 'Mita Das', relationToDriver: 'Wife' });

    const locked = await coOwner(d.id, { phone: '9123466666' }).expect(409);
    expect(locked.body.code).toBe('CO_OWNER_LOCKED');
    await ctx.http.delete(`/v1/drivers/${d.id}/co-owner`).set(bearer(ops.token)).expect(409);
    const profile = await ctx.http.get(`/v1/drivers/${d.id}`).set(bearer(ops.token)).expect(200);
    expect(profile.body.coOwnerLocked).toBe(true);

    // Both PANs are printed in full for this manager, and each print is logged.
    await ctx.http
      .get(`/v1/agreements/${a.id}/documents/agreement`)
      .set(bearer(ops.token))
      .buffer(true)
      .expect(200);
    const reveals = await ctx.prisma.auditLog.findMany({
      where: { action: 'kyc.number_revealed', after: { path: ['driverId'], equals: d.id } },
    });
    expect(reveals).toHaveLength(2);
    expect(reveals.filter((r) => (r.after as { coOwnerId?: string }).coOwnerId)).toHaveLength(1);

    // After the draft is cancelled the co-owner can be removed; the record stays.
    await ctx.http
      .post(`/v1/agreements/${a.id}/cancel`)
      .set(bearer(ops.token))
      .send({ reason: 'Driver changed his mind' })
      .expect(200);
    const removed = await ctx.http
      .delete(`/v1/drivers/${d.id}/co-owner`)
      .set(bearer(ops.token))
      .expect(200);
    expect(removed.body.coOwner).toBeNull();
    expect(removed.body.onboarding.approval).toBe('AWAITING');
    const kept = await ctx.prisma.coOwner.findFirstOrThrow({ where: { driverId: d.id } });
    expect(kept.removedAt).not.toBeNull();
    expect(await ctx.prisma.kycDocument.count({ where: { coOwnerId: kept.id } })).toBe(3);
    await expect(ctx.prisma.coOwner.delete({ where: { id: kept.id } })).rejects.toThrow(
      /append-only/,
    );
    // Without a co-owner the driver is ready again with their own documents.
    expect(removed.body.readiness.ready).toBe(true);
  });
});
