import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import {
  KYC_DOC_INFO,
  KYC_DOC_TYPES,
  RELATIVE_RELATIONS,
  type AgreementState,
  type CoOwnerKycItem,
  type DriverLanguage,
  type KycDocType,
  type OnboardingStage,
  type ReadinessItem,
  type RelativeRelation,
} from '@voltneo/shared';
import { dmyToIso, isoToDmy, typeDate } from '@/dates';
import { rupees } from '@/i18n';
import { appendPhotos, type Photo } from '@/photos';
import { PhoneCheck, PlanPicker, StageBadge, type ReferredBy } from '@/onboarding';
import { useSession } from '@/session';
import {
  Badge,
  Body,
  Button,
  C,
  Card,
  Check,
  Choice,
  ErrorNotice,
  Field,
  H1,
  H2,
  Loading,
  Muted,
  Notice,
  Photos,
  Screen,
  useLoad,
} from '@/ui';

interface KycDocView {
  id: string;
  type: KycDocType;
  maskedNumber: string | null;
  status: 'PENDING' | 'VERIFIED' | 'REJECTED';
  rejectionReason: string | null;
}

/** Founder, 30 Nov 2026: an optional joint owner and payer. */
interface CoOwnerView {
  id: string;
  name: string;
  relationToDriver: string;
  relative: { relation: RelativeRelation; name: string } | null;
  phone: string;
  email: string | null;
  dateOfBirth: string | null;
  addressLine: string;
  area: string | null;
  district: string;
  state: string;
  pinCode: string;
  documents: KycDocView[];
  kyc: { item: CoOwnerKycItem; done: boolean }[];
}

interface DriverDetail {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  addressLine: string;
  area: string | null;
  district: string;
  state: string;
  pinCode: string;
  coOwner: CoOwnerView | null;
  coOwnerRequired: boolean;
  coOwnerLocked: boolean;
  vehicle: { registration: string | null; ownedByDriver: boolean } | null;
  documents: KycDocView[];
  readiness: { ready: boolean; items: { item: ReadinessItem; done: boolean; applies: boolean }[] };
  language: DriverLanguage;
  code: string;
  referredBy: ReferredBy | null;
  onboarding: {
    stage: OnboardingStage;
    approval: 'AWAITING' | 'APPROVED' | 'REJECTED';
    approvalReason: string | null;
    plan: { id: string; names: { bn: string; hi: string; en: string } } | null;
    phoneVerifiedAt: string | null;
  };
}

interface AgreementRow {
  id: string;
  number: string;
  state: AgreementState;
  outstanding: number;
}

export default function DriverPage() {
  // coOwner=1: registration said there is a co-owner, so the form opens at once.
  const { id, coOwner: askCoOwner } = useLocalSearchParams<{ id: string; coOwner?: string }>();
  const { t, api, labels, can } = useSession();
  const driver = useLoad(() => api.get<DriverDetail>(`/v1/drivers/${id}`), [api, id]);
  const agreements = useLoad(
    () => api.get<{ items: AgreementRow[] }>(`/v1/agreements?driverId=${id}&limit=20`),
    [api, id],
  );
  const [adding, setAdding] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const d = driver.data;

  return (
    <Screen
      onRefresh={() => {
        void driver.reload();
        void agreements.reload();
      }}
      refreshing={driver.loading && !!d}
    >
      <Stack.Screen options={{ title: d?.name ?? t('drivers') }} />
      <ErrorNotice error={driver.error} />
      {!d ? (
        <Loading />
      ) : (
        <>
          <H1>{d.name}</H1>
          <Muted>
            {d.phone} · {[d.addressLine, d.area, d.district].filter(Boolean).join(', ')}
          </Muted>
          {message && <Notice tone="success">{message}</Notice>}

          <ReferralCard d={d} />
          <OnboardingCard
            d={d}
            onSaved={(text) => {
              setMessage(text);
              void driver.reload();
            }}
          />

          <Card>
            <H2>{t('agreements')}</H2>
            {agreements.data?.items.length === 0 && <Muted>{t('noAgreements')}</Muted>}
            {agreements.data?.items.map((a) => (
              <Pressable
                key={a.id}
                accessibilityRole="button"
                onPress={() => router.push(`/agreements/${a.id}`)}
                style={{
                  borderTopWidth: 1,
                  borderTopColor: C.border,
                  paddingVertical: 10,
                  gap: 4,
                }}
              >
                <Body style={{ fontWeight: '700' }}>{t('agreement', { number: a.number })} ›</Body>
                <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                  <Badge
                    tone={a.state === 'IN_GRACE' || a.state === 'IMMOBILISED' ? 'danger' : 'info'}
                    text={labels.state[a.state]}
                  />
                  <Muted>
                    {t('stillToPay')}: {rupees(a.outstanding)}
                  </Muted>
                </View>
              </Pressable>
            ))}
          </Card>

          <Card>
            <H2>{t('beforeSigning')}</H2>
            {d.readiness.items
              .filter((i) => i.applies)
              .map((i) => (
                <Body key={i.item}>
                  {i.done ? '✓' : '○'} {labels.readiness[i.item]}
                </Body>
              ))}
          </Card>

          <Card>
            <H2>{t('documents')}</H2>
            <DocList docs={d.documents} />
            {can('drivers.manage') &&
              (adding ? (
                <AddDocument
                  driverId={d.id}
                  onDone={async () => {
                    setAdding(false);
                    setMessage(t('uploaded'));
                    await driver.reload();
                  }}
                  onCancel={() => setAdding(false)}
                />
              ) : (
                <Button
                  testID="add-document"
                  title={t('addDocument')}
                  variant="secondary"
                  onPress={() => {
                    setMessage(null);
                    setAdding(true);
                  }}
                />
              ))}
          </Card>

          <CoOwnerCard
            d={d}
            startOpen={askCoOwner === '1'}
            onSaved={async (text) => {
              setMessage(text);
              await driver.reload();
            }}
          />
        </>
      )}
    </Screen>
  );
}

function DocList({ docs, forCoOwner = false }: { docs: KycDocView[]; forCoOwner?: boolean }) {
  const { t, labels } = useSession();
  return (
    <>
      {docs.map((doc) => (
        <View key={doc.id} style={{ gap: 2, paddingVertical: 4 }}>
          <Body>
            {forCoOwner && doc.type === 'DRIVER_PHOTO' ? t('coOwnerPhoto') : labels.doc[doc.type]}
            {doc.maskedNumber ? ` · ${doc.maskedNumber}` : ''}
          </Body>
          <View>
            {doc.status === 'VERIFIED' ? (
              <Badge tone="success" text={t('docVerified')} />
            ) : doc.status === 'REJECTED' ? (
              <Badge tone="danger" text={t('docRejected', { reason: doc.rejectionReason ?? '' })} />
            ) : (
              <Badge tone="warn" text={t('docPending')} />
            )}
          </View>
        </View>
      ))}
    </>
  );
}

const KYC_ITEM_KEYS = {
  IDENTITY: 'coOwnerKycIdentity',
  PAN: 'coOwnerKycPan',
  ADDRESS: 'coOwnerKycAddress',
  PHOTO: 'coOwnerKycPhoto',
} as const;

/**
 * Founder, 30 Nov 2026: a co-owner signs the agreement with the driver, pays
 * with them and is named on the ownership certificate. Their documents are
 * checked by head office like the driver's.
 */
function CoOwnerCard({
  d,
  startOpen,
  onSaved,
}: {
  d: DriverDetail;
  startOpen: boolean;
  onSaved: (text: string) => Promise<void>;
}) {
  const { t, api, can } = useSession();
  const co = d.coOwner;
  const editable = can('drivers.manage') && !d.coOwnerLocked;
  const [editing, setEditing] = useState(startOpen && !co && editable);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  return (
    <Card>
      <H2>{t('coOwner')}</H2>
      <Muted>{t('coOwnerAbout')}</Muted>
      {!co && d.coOwnerRequired && <Notice tone="warn">{t('coOwnerRequiredNote')}</Notice>}
      {d.coOwnerLocked && <Muted>{t('coOwnerLockedNote')}</Muted>}
      {editing ? (
        <CoOwnerForm
          d={d}
          onCancel={() => setEditing(false)}
          onSaved={async () => {
            setEditing(false);
            await onSaved(t('coOwnerSaved'));
          }}
        />
      ) : co ? (
        <>
          <Body style={{ fontWeight: '700' }}>
            {co.name} ({co.relationToDriver})
          </Body>
          <Muted>
            {co.phone} · {[co.addressLine, co.area, co.district].filter(Boolean).join(', ')}
          </Muted>
          {co.kyc.map((k) => (
            <Body key={k.item}>
              {k.done ? '✓' : '○'} {t(KYC_ITEM_KEYS[k.item])}
            </Body>
          ))}
          <H2>{t('coOwnerDocuments')}</H2>
          <DocList docs={co.documents} forCoOwner />
          {can('drivers.manage') &&
            (adding ? (
              <AddDocument
                driverId={d.id}
                forCoOwner
                onDone={async () => {
                  setAdding(false);
                  await onSaved(t('uploaded'));
                }}
                onCancel={() => setAdding(false)}
              />
            ) : (
              <Button
                testID="add-co-owner-document"
                title={t('addDocument')}
                variant="secondary"
                onPress={() => setAdding(true)}
              />
            ))}
          {editable && !adding && (
            <>
              <Button
                title={t('editCoOwner')}
                variant="secondary"
                onPress={() => setEditing(true)}
              />
              {removing ? (
                <>
                  <Notice tone="warn">{t('removeCoOwnerConfirm', { name: co.name })}</Notice>
                  <ErrorNotice error={error} />
                  <Button
                    title={t('removeCoOwner')}
                    variant="danger"
                    busy={busy}
                    onPress={() =>
                      void (async () => {
                        setBusy(true);
                        setError(null);
                        try {
                          await api.delete(`/v1/drivers/${d.id}/co-owner`);
                          setRemoving(false);
                          await onSaved(t('coOwnerRemoved'));
                        } catch (err) {
                          setError(err);
                        } finally {
                          setBusy(false);
                        }
                      })()
                    }
                  />
                  <Button
                    title={t('cancel')}
                    variant="secondary"
                    onPress={() => setRemoving(false)}
                  />
                </>
              ) : (
                <Button
                  title={t('removeCoOwner')}
                  variant="secondary"
                  onPress={() => setRemoving(true)}
                />
              )}
            </>
          )}
        </>
      ) : (
        <>
          <Muted>{t('coOwnerNone')}</Muted>
          {editable && (
            <Button
              testID="add-co-owner"
              title={t('addCoOwner')}
              variant={d.coOwnerRequired ? 'primary' : 'secondary'}
              onPress={() => setEditing(true)}
            />
          )}
        </>
      )}
    </Card>
  );
}

function CoOwnerForm({
  d,
  onSaved,
  onCancel,
}: {
  d: DriverDetail;
  onSaved: () => Promise<void>;
  onCancel: () => void;
}) {
  const { t, api, labels } = useSession();
  const co = d.coOwner;
  const [f, setF] = useState({
    name: co?.name ?? '',
    relationToDriver: co?.relationToDriver ?? '',
    relativeName: co?.relative?.name ?? '',
    phone: co?.phone.replace(/^\+91/, '') ?? '',
    email: co?.email ?? '',
    dateOfBirth: isoToDmy(co?.dateOfBirth),
    addressLine: co?.addressLine ?? '',
    area: co?.area ?? '',
    district: co?.district ?? d.district,
    state: co?.state ?? d.state,
    pinCode: co?.pinCode ?? '',
  });
  const [relation, setRelation] = useState<RelativeRelation | null>(co?.relative?.relation ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const set = (k: keyof typeof f) => (v: string) => setF((x) => ({ ...x, [k]: v }));
  const dob = f.dateOfBirth ? dmyToIso(f.dateOfBirth) : null;
  return (
    <View style={{ gap: 10 }}>
      {d.onboarding.approval === 'APPROVED' && (
        <Notice tone="warn">{t('coOwnerReapproval')}</Notice>
      )}
      <Field label={t('name')} value={f.name} onChangeText={set('name')} autoCapitalize="words" />
      <Field
        label={t('coOwnerRelation')}
        value={f.relationToDriver}
        onChangeText={set('relationToDriver')}
        autoCapitalize="words"
      />
      <Field
        label={t('phone')}
        value={f.phone}
        onChangeText={set('phone')}
        keyboardType="phone-pad"
      />
      <Field
        label={`${t('email')} ${t('optional')}`}
        value={f.email}
        onChangeText={set('email')}
        keyboardType="email-address"
        autoCapitalize="none"
      />
      <Field
        label={t('dateOfBirth')}
        value={f.dateOfBirth}
        onChangeText={(v) => setF((x) => ({ ...x, dateOfBirth: typeDate(v) }))}
        keyboardType="number-pad"
        placeholder="31-01-1990"
        maxLength={10}
      />
      {f.dateOfBirth.length === 10 && !dob && <Notice tone="danger">{t('dobInvalid')}</Notice>}
      <Choice
        label={`${t('relativeRelation')} ${t('optional')}`}
        value={relation}
        onChange={setRelation}
        options={RELATIVE_RELATIONS.map((r) => ({ value: r, label: labels.relative[r] }))}
      />
      {relation && (
        <Field
          label={t('relativeName')}
          value={f.relativeName}
          onChangeText={set('relativeName')}
        />
      )}
      <Button
        title={t('sameAddressAsDriver')}
        variant="secondary"
        onPress={() =>
          setF((x) => ({
            ...x,
            addressLine: d.addressLine,
            area: d.area ?? '',
            district: d.district,
            state: d.state,
            pinCode: d.pinCode,
          }))
        }
      />
      <Field label={t('addressLine')} value={f.addressLine} onChangeText={set('addressLine')} />
      <Field label={`${t('area')} ${t('optional')}`} value={f.area} onChangeText={set('area')} />
      <Field label={t('district')} value={f.district} onChangeText={set('district')} />
      <Field
        label={t('pinCode')}
        value={f.pinCode}
        onChangeText={set('pinCode')}
        keyboardType="number-pad"
        maxLength={6}
      />
      <ErrorNotice error={error} />
      <Button
        testID="save-co-owner"
        title={t('save')}
        busy={busy}
        disabled={
          f.name.trim().length < 2 ||
          f.relationToDriver.trim().length < 2 ||
          !dob ||
          f.addressLine.trim().length < 3 ||
          !/^[1-9]\d{5}$/.test(f.pinCode) ||
          (!!relation && f.relativeName.trim().length < 2)
        }
        onPress={() =>
          void (async () => {
            setBusy(true);
            setError(null);
            try {
              await api.put(`/v1/drivers/${d.id}/co-owner`, {
                name: f.name,
                relationToDriver: f.relationToDriver,
                relativeRelation: relation,
                relativeName: relation ? f.relativeName.trim() : null,
                phone: f.phone,
                email: f.email.trim() || null,
                dateOfBirth: dob,
                addressLine: f.addressLine,
                area: f.area || null,
                district: f.district,
                state: f.state,
                pinCode: f.pinCode,
              });
              await onSaved();
            } catch (err) {
              setError(err);
            } finally {
              setBusy(false);
            }
          })()
        }
      />
      <Button title={t('cancel')} variant="secondary" onPress={onCancel} />
    </View>
  );
}

function AddDocument({
  driverId,
  forCoOwner = false,
  onDone,
  onCancel,
}: {
  driverId: string;
  /** The document goes on the co-owner's file (founder, 30 Nov 2026). */
  forCoOwner?: boolean;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { t, api, labels } = useSession();
  const [type, setType] = useState<KycDocType>('VOTER_ID');
  const [number, setNumber] = useState('');
  const [address, setAddress] = useState(false);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const info = KYC_DOC_INFO[type];
  return (
    <View style={{ gap: 10, borderTopWidth: 1, borderTopColor: C.border, paddingTop: 10 }}>
      <Choice
        label={t('documentType')}
        value={type}
        onChange={(v) => {
          setType(v);
          if (!KYC_DOC_INFO[v].canProveAddress) setAddress(false);
        }}
        options={KYC_DOC_TYPES.map((k) => ({
          value: k,
          label: forCoOwner && k === 'DRIVER_PHOTO' ? t('coOwnerPhoto') : labels.doc[k],
        }))}
      />
      {info.hasNumber && (
        <Field
          label={`${t('documentNumber')}${info.formatHint ? ` (${info.formatHint})` : ''}`}
          value={number}
          onChangeText={setNumber}
          autoCapitalize="characters"
        />
      )}
      {info.canProveAddress && (
        <Check label={t('usedForAddress')} value={address} onChange={setAddress} />
      )}
      <Photos photos={photos} onChange={setPhotos} max={1} />
      <ErrorNotice error={error} />
      <Button
        testID="upload-document"
        title={t('upload')}
        busy={busy}
        disabled={photos.length !== 1 || (info.hasNumber && number.trim().length < 4)}
        onPress={() =>
          void (async () => {
            setBusy(true);
            setError(null);
            try {
              const form = new FormData();
              form.append('type', type);
              if (info.hasNumber) form.append('number', number.trim());
              if (address) form.append('usedForAddress', 'true');
              if (forCoOwner) form.append('coOwner', 'true');
              await appendPhotos(form, 'file', photos);
              await api.upload(`/v1/drivers/${driverId}/kyc`, form);
              onDone();
            } catch (err) {
              setError(err);
              setBusy(false);
            }
          })()
        }
      />
      <Button title={t('cancel')} variant="secondary" onPress={onCancel} />
    </View>
  );
}

/** Founder, 1 Nov 2026: code, plan and head office's final approval. */
function OnboardingCard({ d, onSaved }: { d: DriverDetail; onSaved: (text: string) => void }) {
  const { t, api, can, lang } = useSession();
  const o = d.onboarding;
  const [check, setCheck] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const manage = can('drivers.manage');
  const editable = manage && o.approval !== 'APPROVED' && o.stage !== 'AGREEMENT';
  const planName = o.plan
    ? lang === 'BN'
      ? o.plan.names.bn
      : lang === 'HI'
        ? o.plan.names.hi
        : o.plan.names.en
    : null;

  async function run(fn: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onSaved(done);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <H2>{t('onboarding')}</H2>
      {o.stage !== 'AGREEMENT' && (
        <View>
          <StageBadge
            stage={o.stage}
            done={d.readiness.items.filter((i) => i.done).length}
            total={d.readiness.items.length}
          />
        </View>
      )}
      {o.approval === 'REJECTED' && o.approvalReason && (
        <Notice tone="danger">{t('rejectedReason', { reason: o.approvalReason })}</Notice>
      )}
      {o.approval === 'AWAITING' && o.approvalReason && (
        <Notice tone="warn">{t('approveAgainReason', { reason: o.approvalReason })}</Notice>
      )}
      <ErrorNotice error={error} />
      {editable ? (
        <PlanPicker
          value={o.plan?.id ?? null}
          onChange={(planId) =>
            void run(() => api.patch(`/v1/drivers/${d.id}`, { planId }), t('planSaved'))
          }
        />
      ) : (
        planName && (
          <Body>
            {t('plan')}: {planName}
          </Body>
        )
      )}
      {!o.phoneVerifiedAt && manage && (
        <>
          <Badge tone="warn" text={t('phoneNotConfirmed')} />
          <PhoneCheck
            phone={d.phone}
            language={d.language}
            name={d.name}
            email={d.email}
            checkId={null}
            onConfirmed={(id) => setCheck(id)}
          />
          {check && (
            <Button
              title={t('confirmPhoneNow')}
              busy={busy}
              onPress={() =>
                void run(
                  () => api.post(`/v1/drivers/${d.id}/verify-phone`, { phoneCheckId: check }),
                  t('phoneConfirmed'),
                )
              }
            />
          )}
        </>
      )}
      {manage && o.approval === 'REJECTED' && o.stage !== 'AGREEMENT' && (
        <Button
          testID="send-again"
          title={t('sendAgain')}
          variant="secondary"
          busy={busy}
          onPress={() =>
            void run(() => api.post(`/v1/drivers/${d.id}/resubmit`, {}), t('sentAgain'))
          }
        />
      )}
    </Card>
  );
}

/** Founder, 7 Nov 2026: the Driver ID and who referred the driver (changed by head office only). */
function ReferralCard({ d }: { d: DriverDetail }) {
  const { t, labels } = useSession();
  const r = d.referredBy;
  return (
    <Card>
      <Muted>{t('driverId', { code: d.code })}</Muted>
      {r && (
        <Body>
          {t('referredByLabel', { name: r.name, code: r.code })} ·{' '}
          {labels.referrerKind[r.kind as keyof typeof labels.referrerKind]}
        </Body>
      )}
    </Card>
  );
}
