import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  AGREEMENT_DOCUMENT_VERSION,
  HEAD_OFFICE_ROLES,
  INSTALLATION_ITEMS,
  INSTALLATION_ITEM_LABELS,
  OPEN_AGREEMENT_STATES,
  REQUIRED_INSTALLATION_ITEMS,
  PAYABLE_STATES,
  geotagProblem,
  addMonths,
  agreementNumber,
  buildSchedule,
  canTransition,
  firstDueDateProblem,
  hasPermission,
  installationDateProblem,
  installationItemStatus,
  installationReadyForApproval,
  isDueDay,
  maxInstallationPhotos,
  type InstallationItem,
  type InstallationPhotoStatus,
  type AgreementState,
  type DueDay,
  RELATIVE_RELATION_LABELS,
} from '@voltneo/shared';
import type { Agreement, ApprovalRequest, Battery, Prisma } from '../generated/prisma/client';
import type { DriverLanguage } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { DriversService, type UploadedFile } from '../drivers/drivers.service';
import {
  DocumentsService,
  type AgreementDocData,
  type ScheduleDoc,
} from '../documents/documents.service';
import {
  FILE_STORAGE,
  FileLinks,
  checkUpload,
  newFileKey,
  type FileStorage,
} from '../files/file-storage';
import type { AuthenticatedStaff, RequestMeta } from '../common/decorators';
import { nextCounter } from '../common/counters';
import { assembleSignedCopy } from './signed-copy';
import {
  dateOnly,
  istDate,
  isUniqueViolation,
  parseDateOnly,
  serializable,
  type Tx,
} from '../common/util';
import type {
  ChangeBatteryDto,
  ResignAgreementDto,
  CancelAgreementDto,
  CreateAgreementDto,
  InstallationDto,
  ListAgreementsQuery,
  RescheduleDto,
  SignAgreementDto,
  UpdateAgreementDto,
} from './dto';

/** Installation photos of one item, by the multipart field they came in (founder, 10 Nov 2026). */
export type InstallationPhotoFiles = Partial<Record<InstallationItem, UploadedFile[]>>;

function photoStatus(p: { check: { decision: string } | null }): InstallationPhotoStatus {
  return (p.check?.decision as InstallationPhotoStatus | undefined) ?? 'PENDING';
}
/** Times typed into forms are to the minute, so ordering checks allow one minute. */
const MINUTE = 60_000;

/** Identity documents in the order the printed agreement prefers them. */
const ID_PREFERENCE = [
  'AADHAAR',
  'VOTER_ID',
  'DRIVING_LICENCE',
  'PASSPORT',
  'PAN',
  'RATION_CARD',
  'OTHER_ID',
] as const;
const ID_LABELS: Record<(typeof ID_PREFERENCE)[number], string> = {
  AADHAAR: 'Aadhaar',
  VOTER_ID: 'Voter ID (EPIC)',
  DRIVING_LICENCE: 'Driving Licence',
  PASSPORT: 'Passport',
  PAN: 'PAN',
  RATION_CARD: 'Ration Card',
  OTHER_ID: 'ID document',
};
const VEHICLE_LABELS: Record<'TOTO' | 'E_RICKSHAW' | 'E_THREE_WHEELER', string> = {
  TOTO: 'Toto',
  E_RICKSHAW: 'E-rickshaw',
  E_THREE_WHEELER: 'E-three-wheeler',
};

/** Whole years between a date of birth and a date (both YYYY-MM-DD). */
export function ageOn(dob: string, on: string): number {
  const [y1, m1, d1] = dob.split('-').map(Number) as [number, number, number];
  const [y2, m2, d2] = on.split('-').map(Number) as [number, number, number];
  return y2 - y1 - (m2 < m1 || (m2 === m1 && d2 < d1) ? 1 : 0);
}

const fullInclude = {
  driver: true,
  coOwner: true,
  vehicle: true,
  planVersion: { include: { plan: true } },
  batteryType: true,
  battery: true,
  instalments: { orderBy: { sequence: 'asc' } },
  lateFees: { orderBy: { accrualDate: 'asc' } },
  events: { orderBy: { at: 'asc' } },
  installations: {
    include: {
      photos: { include: { check: true }, orderBy: { createdAt: 'asc' } },
      decision: true,
    },
    orderBy: { createdAt: 'desc' },
  },
  batteryChanges: { include: { resigning: true }, orderBy: { changedAt: 'desc' } },
} satisfies Prisma.AgreementInclude;

/** States in which the assigned battery can still be changed (founder, 1 Nov 2026: until installed). */
const BATTERY_CHANGE_STATES = ['DRAFT', 'AWAITING_DOWN_PAYMENT', 'AWAITING_INSTALLATION'];

type AgreementFull = Prisma.AgreementGetPayload<{ include: typeof fullInclude }>;

function openConflict(err: unknown): never {
  if (isUniqueViolation(err)) {
    throw new ConflictException(
      'This driver, vehicle or battery already has an open agreement. Finish or cancel it first.',
    );
  }
  throw err;
}

@Injectable()
export class AgreementsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly approvals: ApprovalsService,
    private readonly drivers: DriversService,
    private readonly documents: DocumentsService,
    private readonly links: FileLinks,
    @Inject(FILE_STORAGE) private readonly storage: FileStorage,
  ) {}

  onModuleInit() {
    // A signed agreement changes only through a head-office variation approved
    // by a second person (clause A6, D26). M2 supports moving the first due
    // date before installation; other variations follow with collections.
    this.approvals.register('VARIATION', {
      onApprove: async (tx, request, approver) => {
        const payload = request.payload as { kind?: string; firstDueDate?: string } | null;
        if (payload?.kind !== 'FIRST_DUE_DATE' || !payload.firstDueDate) {
          throw new BadRequestException('This variation type is not supported yet');
        }
        await this.applyNewFirstDueDate(tx, request, payload.firstDueDate, approver);
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  private async staffNames(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter(Boolean))] as string[];
    if (!unique.length) return new Map();
    const rows = await this.prisma.staffUser.findMany({
      where: { id: { in: unique } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  private lines(a: Agreement & { instalments: AgreementFull['instalments'] }) {
    if (a.instalments.length) {
      return a.instalments.map((i) => ({
        id: i.id,
        sequence: i.sequence,
        dueDate: dateOnly(i.dueDate),
        amount: i.amount,
        amountPaid: i.amountPaid,
        status: i.status,
        paidAt: i.paidAt,
      }));
    }
    // Drafts have no rows yet: show the schedule they would get.
    return buildSchedule({
      downPayment: a.downPayment,
      instalment: a.instalment,
      termMonths: a.termMonths,
      firstDueDate: dateOnly(a.firstDueDate)!,
    })
      .lines.filter((l) => l.amount > 0)
      .map((l) => ({
        id: null,
        sequence: l.sequence,
        dueDate: l.dueDate,
        amount: l.amount,
        amountPaid: 0,
        status: 'UNPAID' as const,
        paidAt: null,
      }));
  }

  private money(a: AgreementFull) {
    const lines = this.lines(a);
    const paid = lines.reduce((s, l) => s + l.amountPaid, 0);
    const lateFeesDue = a.lateFees.reduce((s, f) => s + f.amount - f.amountPaid, 0);
    const next = lines.find((l) => l.status !== 'PAID');
    return {
      paid,
      outstanding: a.totalPayable - paid,
      lateFeesDue,
      nextDue: next
        ? {
            sequence: next.sequence,
            dueDate: next.dueDate,
            amountLeft: next.amount - next.amountPaid,
          }
        : null,
      instalmentsPaid: lines.filter((l) => l.sequence > 0 && l.status === 'PAID').length,
    };
  }

  private allowed(a: Agreement, hasPayments: boolean, installWaiting = false) {
    return {
      edit: a.state === 'DRAFT',
      sign: a.state === 'DRAFT',
      changeBattery: BATTERY_CHANGE_STATES.includes(a.state) && !installWaiting,
      /** The battery changed after signing: upload the corrected agreement the driver signed. */
      resign: a.resignRequired,
      cancel: a.state === 'DRAFT' || (a.state === 'AWAITING_DOWN_PAYMENT' && !hasPayments),
      reschedule: a.state === 'AWAITING_DOWN_PAYMENT' || a.state === 'AWAITING_INSTALLATION',
      install: a.state === 'AWAITING_INSTALLATION' && !installWaiting && !a.resignRequired,
      /** Check photos, add photos, approve or reject the installation waiting for head office. */
      verifyInstallation: a.state === 'AWAITING_INSTALLATION' && installWaiting,
      pay: (PAYABLE_STATES as readonly string[]).includes(a.state),
    };
  }

  async list(q: ListAgreementsQuery) {
    const limit = q.limit ?? 50;
    const page = q.page ?? 1;
    const s = q.search?.trim();
    const digits = s?.replace(/\D/g, '');
    const where: Prisma.AgreementWhereInput = {
      state: q.state,
      driverId: q.driverId,
      OR: s
        ? [
            { number: { contains: s, mode: 'insensitive' } },
            { driver: { name: { contains: s, mode: 'insensitive' } } },
            ...(digits && digits.length >= 3 ? [{ driver: { phone: { contains: digits } } }] : []),
            { battery: { serial: { contains: s.toUpperCase() } } },
          ]
        : undefined,
    };
    const [total, rows] = await Promise.all([
      this.prisma.agreement.count({ where }),
      this.prisma.agreement.findMany({
        where,
        include: {
          driver: { select: { id: true, name: true, phone: true } },
          planVersion: {
            select: { version: true, plan: { select: { code: true, nameEn: true } } },
          },
          batteryType: { select: { name: true } },
          battery: { select: { serial: true } },
          instalments: { select: { amountPaid: true } },
          installations: {
            where: { needsVerification: true, decision: { is: null } },
            select: { id: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return {
      total,
      page,
      limit,
      items: rows.map((a) => {
        const paid = a.instalments.reduce((sum, i) => sum + i.amountPaid, 0);
        return {
          id: a.id,
          number: a.number,
          state: a.state,
          driver: a.driver,
          plan: `${a.planVersion.plan.code} v${a.planVersion.version}`,
          planName: a.planVersion.plan.nameEn,
          batteryType: a.batteryType.name,
          batterySerial: a.battery?.serial ?? null,
          totalPayable: a.totalPayable,
          paid,
          outstanding: a.totalPayable - paid,
          dueDay: a.dueDay,
          firstDueDate: dateOnly(a.firstDueDate),
          createdAt: a.createdAt,
          /** A field installation is waiting for head office to verify it. */
          installationWaiting: a.installations.length > 0,
        };
      }),
    };
  }

  private async loadFull(id: string, tx: Tx | PrismaService = this.prisma) {
    const a = await tx.agreement.findUnique({ where: { id }, include: fullInclude });
    if (!a) throw new NotFoundException('Agreement not found');
    return a;
  }

  async get(id: string) {
    const a = await this.loadFull(id);
    const installation = a.installations[0] ?? null;
    const [names, paymentCount, pendingVariation, driverFull] = await Promise.all([
      this.staffNames([
        a.createdById,
        a.explainedById,
        a.signRecordedById,
        ...a.events.map((e) => e.actorId),
        installation?.technicianId,
        installation?.recordedById,
        installation?.decision?.decidedById,
        ...(installation?.photos ?? []).map((p) => p.check?.decidedById),
        ...a.batteryChanges.flatMap((c) => [c.changedById, c.resigning?.recordedById]),
      ]),
      this.prisma.payment.count({ where: { agreementId: id } }),
      this.prisma.approvalRequest.findFirst({
        where: { type: 'VARIATION', targetTable: 'agreements', targetId: id, status: 'PENDING' },
      }),
      a.state === 'DRAFT'
        ? this.prisma.driver.findUnique({
            where: { id: a.driverId },
            include: this.drivers.fullInclude,
          })
        : null,
    ]);
    const firstDue = dateOnly(a.firstDueDate)!;
    const plan = a.planVersion.plan;
    return {
      id: a.id,
      number: a.number,
      state: a.state,
      driver: {
        id: a.driver.id,
        name: a.driver.name,
        phone: a.driver.phone,
        language: a.driver.language,
      },
      /** Signs with the driver and is named on the certificate (founder, 30 Nov 2026). */
      coOwner: a.coOwner
        ? {
            id: a.coOwner.id,
            name: a.coOwner.name,
            relationToDriver: a.coOwner.relationToDriver,
            phone: a.coOwner.phone,
          }
        : null,
      vehicle: {
        id: a.vehicle.id,
        registration: a.vehicle.registration,
        chassisNumber: a.vehicle.chassisNumber,
        type: a.vehicle.type,
        ownedByDriver: a.vehicle.ownedByDriver,
        isCurrent: a.vehicle.isCurrent,
      },
      plan: {
        id: plan.id,
        code: plan.code,
        planVersionId: a.planVersionId,
        version: a.planVersion.version,
        versionStatus: a.planVersion.status,
        names: {
          BN: a.planVersion.nameBn ?? plan.nameBn,
          HI: a.planVersion.nameHi ?? plan.nameHi,
          EN: a.planVersion.nameEn ?? plan.nameEn,
        },
      },
      batteryType: {
        id: a.batteryType.id,
        name: a.batteryType.name,
        voltage: a.batteryType.voltage.toString(),
        capacityAh: a.batteryType.capacityAh.toString(),
      },
      battery: a.battery
        ? {
            id: a.battery.id,
            serial: a.battery.serial,
            gpsDeviceId: a.battery.gpsDeviceId,
            status: a.battery.status,
          }
        : null,
      resignRequired: a.resignRequired,
      batteryChanges: await this.batteryChangeViews(a, names),
      terms: {
        downPayment: a.downPayment,
        instalment: a.instalment,
        termMonths: a.termMonths,
        totalPayable: a.totalPayable,
        dueDay: a.dueDay,
        firstDueDate: firstDue,
        lastDueDate: addMonths(firstDue, a.termMonths - 1),
        graceDays: a.graceDays,
        lateFeePerDayPaise: a.lateFeePerDayPaise,
        lateFeeCapDays: a.lateFeeCapDays,
      },
      language: a.language,
      documentVersion: a.documentVersion,
      scheduleRevision: a.scheduleRevision,
      signed: a.signedAt
        ? {
            signedAt: a.signedAt,
            method: a.signatureMethod,
            fileName: a.signedFileName,
            explainedInLanguage: a.explainedInLanguage,
            explainedByName: names.get(a.explainedById ?? '') ?? null,
            recordedByName: names.get(a.signRecordedById ?? '') ?? null,
            stamp: a.stampPaperNumber
              ? {
                  number: a.stampPaperNumber,
                  value: a.stampValue,
                  purchasedOn: dateOnly(a.stampPurchasedOn),
                }
              : null,
          }
        : null,
      activatedAt: a.activatedAt,
      completedAt: a.completedAt,
      cancelledAt: a.cancelledAt,
      cancelReason: a.cancelReason,
      notes: a.notes,
      createdAt: a.createdAt,
      createdByName: names.get(a.createdById ?? '') ?? null,
      money: this.money(a),
      schedule: this.lines(a),
      lateFees: a.lateFees.map((f) => ({
        id: f.id,
        date: dateOnly(f.accrualDate),
        amount: f.amount,
        amountPaid: f.amountPaid,
      })),
      events: a.events.map((e) => ({
        id: e.id,
        event: e.event,
        fromState: e.fromState,
        toState: e.toState,
        reason: e.reason,
        actorType: e.actorType,
        actorName: e.actorId ? (names.get(e.actorId) ?? null) : null,
        at: e.at,
      })),
      installation: installation
        ? {
            id: installation.id,
            installedAt: installation.installedAt,
            location: installation.location,
            voltageReading: installation.voltageReading.toString(),
            readingsNote: installation.readingsNote,
            conditionNote: installation.conditionNote,
            driverConfirmed: installation.driverConfirmed,
            technicianName: names.get(installation.technicianId) ?? null,
            recordedByName: names.get(installation.recordedById) ?? null,
            /** Field installations wait for head office (founder, 31 Oct 2026). */
            status: !installation.needsVerification
              ? 'VERIFIED'
              : !installation.decision
                ? 'PENDING_VERIFICATION'
                : installation.decision.decision,
            decidedByName: installation.decision
              ? (names.get(installation.decision.decidedById) ?? null)
              : null,
            decidedAt: installation.decision?.decidedAt ?? null,
            rejectedReason: installation.decision?.reason ?? null,
            geotag:
              installation.geoLat !== null && installation.geoLng !== null
                ? {
                    lat: installation.geoLat,
                    lng: installation.geoLng,
                    accuracyM: installation.geoAccuracyM,
                  }
                : null,
            photos: installation.photos.map((p) => ({
              id: p.id,
              item: p.item,
              fileName: p.fileName,
              status: photoStatus(p),
              reason: p.check?.reason ?? null,
              checkedByName: p.check ? (names.get(p.check.decidedById) ?? null) : null,
              checkedAt: p.check?.decidedAt ?? null,
              uploadedAt: p.createdAt,
            })),
            /** Founder, 10 Nov 2026: each item is checked like a KYC document. */
            items: INSTALLATION_ITEMS.map((item) => ({
              item,
              label: INSTALLATION_ITEM_LABELS[item],
              required: REQUIRED_INSTALLATION_ITEMS.includes(item),
              status: installationItemStatus(
                installation.photos.filter((p) => p.item === item).map(photoStatus),
              ),
            })),
            readyForApproval: installationReadyForApproval(
              installation.photos.map((p) => ({ item: p.item, status: photoStatus(p) })),
            ),
          }
        : null,
      readiness: driverFull ? this.drivers.readinessOf(driverFull) : null,
      pendingVariation: pendingVariation
        ? {
            id: pendingVariation.id,
            summary: pendingVariation.summary,
            payload: pendingVariation.payload,
            requestedById: pendingVariation.requestedById,
          }
        : null,
      allowed: this.allowed(
        a,
        paymentCount > 0,
        !!installation?.needsVerification && !installation.decision,
      ),
    };
  }

  /** Published plan versions and their prices, for the new-agreement form. */
  async options() {
    const versions = await this.prisma.planVersion.findMany({
      where: { status: 'PUBLISHED', plan: { status: 'ACTIVE' } },
      include: {
        plan: true,
        prices: { include: { batteryType: true } },
      },
      orderBy: [{ plan: { seq: 'asc' } }, { version: 'desc' }],
    });
    return versions.map((v) => ({
      planVersionId: v.id,
      planId: v.planId,
      planCode: v.plan.code,
      version: v.version,
      names: {
        BN: v.nameBn ?? v.plan.nameBn,
        HI: v.nameHi ?? v.plan.nameHi,
        EN: v.nameEn ?? v.plan.nameEn,
      },
      termMonths: v.termMonths,
      graceDays: v.graceDays,
      lateFeePerDayPaise: v.lateFeePerDayPaise,
      lateFeeCapDays: v.lateFeeCapDays,
      prices: v.prices
        .filter((p) => p.batteryType.status === 'ACTIVE')
        .map((p) => ({
          batteryTypeId: p.batteryTypeId,
          batteryTypeName: p.batteryType.name,
          compatibleVehicles: p.batteryType.compatibleVehicles,
          downPayment: p.downPayment,
          instalment: p.instalment,
          totalPayable: p.totalPayable,
        })),
    }));
  }

  // ---------------------------------------------------------------------------
  // Drafts
  // ---------------------------------------------------------------------------

  /** Figures copied from the plan version's price grid (T16) for the chosen battery type. */
  private async terms(
    tx: Tx,
    input: { planVersionId: string; batteryTypeId: string; vehicleType: string },
  ) {
    const version = await tx.planVersion.findUnique({
      where: { id: input.planVersionId },
      include: { plan: true, prices: { where: { batteryTypeId: input.batteryTypeId } } },
    });
    if (!version) throw new NotFoundException('Plan version not found');
    if (version.status !== 'PUBLISHED' || version.plan.status !== 'ACTIVE') {
      throw new UnprocessableEntityException(
        'Only the current published version of an active plan can be used for a new agreement',
      );
    }
    const price = version.prices[0];
    if (!price) {
      throw new UnprocessableEntityException(
        'This plan version has no price for that battery type',
      );
    }
    if (!version.termMonths) throw new UnprocessableEntityException('This plan has no term set');
    const type = await tx.batteryType.findUnique({ where: { id: input.batteryTypeId } });
    if (!type || type.status !== 'ACTIVE') {
      throw new UnprocessableEntityException('That battery type is archived');
    }
    if (!type.compatibleVehicles.includes(input.vehicleType as never)) {
      throw new UnprocessableEntityException(
        "That battery type does not fit the driver's vehicle type",
      );
    }
    return {
      planVersionId: version.id,
      batteryTypeId: type.id,
      downPayment: price.downPayment,
      instalment: price.instalment,
      termMonths: version.termMonths,
      totalPayable: price.totalPayable,
      graceDays: version.graceDays,
      lateFeePerDayPaise: version.lateFeePerDayPaise,
      lateFeeCapDays: version.lateFeeCapDays,
    };
  }

  private async currentVehicle(tx: Tx, driverId: string) {
    const v = await tx.vehicle.findFirst({ where: { driverId, isCurrent: true } });
    if (!v) throw new UnprocessableEntityException("Record the driver's vehicle first");
    return v;
  }

  private checkFirstDue(firstDueDate: string, dueDay: number) {
    if (!isDueDay(dueDay)) throw new BadRequestException('The due day must be the 2nd or the 17th');
    const problem = firstDueDateProblem(firstDueDate, dueDay as DueDay, istDate());
    if (problem) throw new UnprocessableEntityException(problem);
  }

  private async event(
    tx: Tx,
    agreementId: string,
    e: { event: string; from: AgreementState | null; to: AgreementState; reason?: string | null },
    actorId: string | null,
  ) {
    await tx.agreementEvent.create({
      data: {
        agreementId,
        event: e.event,
        fromState: e.from,
        toState: e.to,
        reason: e.reason ?? null,
        actorType: actorId ? 'STAFF' : 'SYSTEM',
        actorId,
      },
    });
  }

  /**
   * A battery that can be assigned to an agreement: in stock, with its IMEI,
   * and not held for another agreement or in a waiting installation.
   */
  private async assignableBattery(tx: Tx, batteryId: string, agreementId?: string) {
    const battery = await tx.battery.findUnique({ where: { id: batteryId } });
    if (!battery) throw new NotFoundException('Battery not found');
    if (battery.status !== 'IN_STOCK') {
      throw new ConflictException(`Battery ${battery.serial} is not in stock`);
    }
    if (!battery.gpsDeviceId) {
      throw new UnprocessableEntityException(
        `Battery ${battery.serial} has no IMEI recorded. Add the GPS device's IMEI first.`,
      );
    }
    const held = await tx.agreement.findFirst({
      where: {
        batteryId,
        state: { in: [...OPEN_AGREEMENT_STATES] },
        ...(agreementId ? { id: { not: agreementId } } : {}),
      },
      select: { number: true },
    });
    if (held) {
      throw new ConflictException(
        `Battery ${battery.serial} is already assigned to agreement ${held.number}`,
      );
    }
    if (await this.pendingInstallation(tx, { batteryId })) {
      throw new ConflictException(
        `Battery ${battery.serial} is in an installation waiting for verification`,
      );
    }
    return battery;
  }

  /** The approved driver and the current published version of their approved plan. */
  private async approvedDriverPlan(tx: Tx, driverId: string) {
    const driver = await tx.driver.findUnique({ where: { id: driverId } });
    if (!driver) throw new NotFoundException('Driver not found');
    if (driver.status !== 'ACTIVE') {
      throw new UnprocessableEntityException('This driver is marked inactive');
    }
    if (driver.approval !== 'APPROVED' || !driver.planId) {
      throw new UnprocessableEntityException({
        message: 'Head office must give the driver final approval before a battery is assigned',
        code: 'NOT_APPROVED',
      });
    }
    const version = await tx.planVersion.findFirst({
      where: { planId: driver.planId, status: 'PUBLISHED', plan: { status: 'ACTIVE' } },
    });
    if (!version) {
      throw new UnprocessableEntityException(
        "The driver's approved plan is no longer on offer. Approve the driver on another plan.",
      );
    }
    return { driver, versionId: version.id };
  }

  /**
   * Founder, 1 Nov 2026: head office assigns a battery to an approved driver,
   * and the agreement is prepared on the driver's approved plan with that
   * battery's serial number and IMEI.
   */
  async create(dto: CreateAgreementDto, actor: AuthenticatedStaff, meta: RequestMeta) {
    this.checkFirstDue(dto.firstDueDate, dto.dueDay);
    const id = await serializable(this.prisma, async (tx) => {
      const { driver, versionId } = await this.approvedDriverPlan(tx, dto.driverId);
      const vehicle = await this.currentVehicle(tx, driver.id);
      const coOwner = await tx.coOwner.findFirst({
        where: { driverId: driver.id, removedAt: null },
        select: { id: true },
      });
      const battery = await this.assignableBattery(tx, dto.batteryId);
      const terms = await this.terms(tx, {
        planVersionId: versionId,
        batteryTypeId: battery.batteryTypeId,
        vehicleType: vehicle.type,
      });
      const seq = await nextCounter(tx, 'agreement');
      let a: Agreement;
      try {
        a = await tx.agreement.create({
          data: {
            number: agreementNumber(seq),
            driverId: driver.id,
            coOwnerId: coOwner?.id ?? null,
            vehicleId: vehicle.id,
            ...terms,
            batteryId: battery.id,
            dueDay: dto.dueDay,
            firstDueDate: parseDateOnly(dto.firstDueDate),
            language: driver.language,
            documentVersion: AGREEMENT_DOCUMENT_VERSION,
            notes: dto.notes ?? null,
            createdById: actor.id,
          },
        });
      } catch (err) {
        openConflict(err);
      }
      await this.event(
        tx,
        a.id,
        { event: 'CREATED', from: null, to: 'DRAFT', reason: `Battery ${battery.serial} assigned` },
        actor.id,
      );
      await this.audit.record(
        {
          actorType: 'STAFF',
          actorId: actor.id,
          action: 'agreement.create',
          tableName: 'agreements',
          recordId: a.id,
          after: a,
          ip: meta.ip,
          requestId: meta.requestId,
        },
        tx,
      );
      return a.id;
    });
    return this.get(id);
  }

  async update(id: string, dto: UpdateAgreementDto, actor: AuthenticatedStaff, meta: RequestMeta) {
    await serializable(this.prisma, async (tx) => {
      const before = await tx.agreement.findUnique({ where: { id } });
      if (!before) throw new NotFoundException('Agreement not found');
      if (before.state !== 'DRAFT') {
        throw new ConflictException(
          'Only a draft can be edited; a signed agreement needs a variation',
        );
      }
      const dueDay = dto.dueDay ?? before.dueDay;
      const firstDueDate = dto.firstDueDate ?? dateOnly(before.firstDueDate)!;
      this.checkFirstDue(firstDueDate, dueDay);
      // A draft always follows the driver's current vehicle, approved plan and current prices.
      const vehicle = await this.currentVehicle(tx, before.driverId);
      const { versionId } = await this.approvedDriverPlan(tx, before.driverId);
      const terms = await this.terms(tx, {
        planVersionId: versionId,
        batteryTypeId: before.batteryTypeId,
        vehicleType: vehicle.type,
      });
      let after: Agreement;
      try {
        after = await tx.agreement.update({
          where: { id },
          data: {
            ...terms,
            vehicleId: vehicle.id,
            dueDay,
            firstDueDate: parseDateOnly(firstDueDate),
            notes: dto.notes === undefined ? before.notes : dto.notes,
          },
        });
      } catch (err) {
        openConflict(err);
      }
      await this.audit.record(
        {
          actorType: 'STAFF',
          actorId: actor.id,
          action: 'agreement.update',
          tableName: 'agreements',
          recordId: id,
          before,
          after,
          ip: meta.ip,
          requestId: meta.requestId,
        },
        tx,
      );
    });
    return this.get(id);
  }

  async cancel(id: string, dto: CancelAgreementDto, actor: AuthenticatedStaff, meta: RequestMeta) {
    await serializable(this.prisma, async (tx) => {
      const before = await tx.agreement.findUnique({ where: { id } });
      if (!before) throw new NotFoundException('Agreement not found');
      const payments = await tx.payment.count({ where: { agreementId: id } });
      if (!canTransition(before.state, 'CANCELLED') || payments > 0) {
        throw new ConflictException(
          'Only a draft, or a signed agreement before any money is received, can be cancelled',
        );
      }
      const after = await tx.agreement.update({
        where: { id },
        data: { state: 'CANCELLED', cancelledAt: new Date(), cancelReason: dto.reason },
      });
      await this.event(
        tx,
        id,
        { event: 'CANCELLED', from: before.state, to: 'CANCELLED', reason: dto.reason },
        actor.id,
      );
      await this.audit.record(
        {
          actorType: 'STAFF',
          actorId: actor.id,
          action: 'agreement.cancel',
          tableName: 'agreements',
          recordId: id,
          before,
          after,
          ip: meta.ip,
          requestId: meta.requestId,
        },
        tx,
      );
    });
    return this.get(id);
  }

  // ---------------------------------------------------------------------------
  // Signing
  // ---------------------------------------------------------------------------

  async sign(
    id: string,
    dto: SignAgreementDto,
    files: UploadedFile[] | undefined,
    actor: AuthenticatedStaff,
    meta: RequestMeta,
  ) {
    const signedAt = new Date(dto.signedAt);
    if (signedAt.getTime() > Date.now() + 60_000) {
      throw new BadRequestException('The signing time cannot be in the future');
    }
    if (dto.stampPurchasedOn > istDate(signedAt)) {
      throw new BadRequestException('The stamp paper must be bought on or before the signing date');
    }
    const number = (
      await this.prisma.agreement.findUnique({ where: { id }, select: { number: true } })
    )?.number;
    if (!number) throw new NotFoundException('Agreement not found');
    const copy = await assembleSignedCopy(files, number);
    const key = newFileKey('agreements', id, 'pdf');
    let stored = false;

    await serializable(this.prisma, async (tx) => {
      const before = await tx.agreement.findUnique({ where: { id } });
      if (!before) throw new NotFoundException('Agreement not found');
      if (before.state !== 'DRAFT') throw new ConflictException('This agreement is already signed');
      if (signedAt.getTime() < before.createdAt.getTime() - MINUTE) {
        throw new BadRequestException('The signing time is before the agreement was prepared');
      }

      // Readiness checklist (T25) must be complete at signing.
      const driver = await tx.driver.findUnique({
        where: { id: before.driverId },
        include: this.drivers.fullInclude,
      });
      const ready = this.drivers.readinessOf(driver!);
      if (!ready.ready) {
        throw new UnprocessableEntityException({
          message: 'The driver is not ready for an agreement yet',
          code: 'NOT_READY',
          readiness: ready,
        });
      }
      if (driver!.approval !== 'APPROVED') {
        throw new UnprocessableEntityException({
          message: 'Head office must give the driver final approval before signing',
          code: 'NOT_APPROVED',
        });
      }
      if (!before.batteryId) {
        throw new UnprocessableEntityException('Assign a battery before signing');
      }
      const vehicle = await this.currentVehicle(tx, before.driverId);
      if (vehicle.id !== before.vehicleId) {
        throw new ConflictException(
          "The driver's vehicle changed after this draft was made. Save the draft again first.",
        );
      }
      const version = await tx.planVersion.findUnique({
        where: { id: before.planVersionId },
        include: { plan: true },
      });
      if (version?.status !== 'PUBLISHED' || version.plan.status !== 'ACTIVE') {
        throw new ConflictException(
          'This plan version is no longer offered. Choose the current version in the draft first.',
        );
      }
      const firstDue = dateOnly(before.firstDueDate)!;
      this.checkFirstDue(firstDue, before.dueDay);

      const explainer = await tx.staffUser.findUnique({
        where: { id: dto.explainedById ?? actor.id },
      });
      if (!explainer || explainer.status !== 'ACTIVE') {
        throw new BadRequestException('The staff member who explained it must be an active user');
      }

      if (!stored) {
        await this.storage.put(key, copy.buffer, 'application/pdf');
        stored = true;
      }

      const schedule = buildSchedule({
        downPayment: before.downPayment,
        instalment: before.instalment,
        termMonths: before.termMonths,
        firstDueDate: firstDue,
      });
      await tx.instalment.createMany({
        data: schedule.lines
          .filter((l) => l.amount > 0)
          .map((l) => ({
            agreementId: id,
            sequence: l.sequence,
            dueDate: l.dueDate ? parseDateOnly(l.dueDate) : null,
            amount: l.amount,
          })),
      });

      const to: AgreementState =
        before.downPayment > 0 ? 'AWAITING_DOWN_PAYMENT' : 'AWAITING_INSTALLATION';
      const after = await tx.agreement.update({
        where: { id },
        data: {
          state: to,
          signedAt,
          signatureMethod: 'PAPER',
          signedFileKey: key,
          signedFileName: copy.name,
          signedFileType: 'application/pdf',
          stampPaperNumber: dto.stampPaperNumber,
          stampValue: dto.stampValueRupees * 100,
          stampPurchasedOn: parseDateOnly(dto.stampPurchasedOn),
          explainedInLanguage: dto.explainedInLanguage,
          explainedById: explainer.id,
          signRecordedById: actor.id,
        },
      });
      await this.event(
        tx,
        id,
        {
          event: 'SIGNED',
          from: 'DRAFT',
          to,
          reason: before.downPayment > 0 ? null : 'No down payment on this plan',
        },
        actor.id,
      );
      await this.audit.record(
        {
          actorType: 'STAFF',
          actorId: actor.id,
          action: 'agreement.sign',
          tableName: 'agreements',
          recordId: id,
          before,
          after,
          ip: meta.ip,
          requestId: meta.requestId,
        },
        tx,
      );
    });
    return this.get(id);
  }

  async signedCopyLink(id: string, actor: AuthenticatedStaff, meta: RequestMeta) {
    const a = await this.prisma.agreement.findUnique({ where: { id } });
    if (!a) throw new NotFoundException('Agreement not found');
    if (!a.signedFileKey) throw new NotFoundException('No signed copy has been uploaded');
    await this.audit.record({
      actorType: 'STAFF',
      actorId: actor.id,
      action: 'agreement.signed_copy.view',
      tableName: 'agreements',
      recordId: id,
      ip: meta.ip,
      requestId: meta.requestId,
    });
    const f = await this.currentSignedCopy(a);
    return this.links.issue(f.key, f.type, f.name);
  }

  /** The signed copy in force: the latest corrected agreement after a battery change, if any. */
  async currentSignedCopy(a: Agreement): Promise<{ key: string; type: string; name: string }> {
    const latest = await this.prisma.agreementResigning.findFirst({
      where: { agreementId: a.id },
      orderBy: { recordedAt: 'desc' },
    });
    if (latest) return { key: latest.fileKey, type: latest.fileType, name: latest.fileName };
    return {
      key: a.signedFileKey!,
      type: a.signedFileType ?? 'application/octet-stream',
      name: a.signedFileName ?? 'signed-agreement',
    };
  }

  private async batteryChangeViews(a: AgreementFull, names: Map<string, string>) {
    if (!a.batteryChanges.length) return [];
    const ids = [...new Set(a.batteryChanges.flatMap((c) => [c.fromBatteryId, c.toBatteryId]))];
    const batteries = await this.prisma.battery.findMany({
      where: { id: { in: ids } },
      select: { id: true, serial: true },
    });
    const serial = new Map(batteries.map((b) => [b.id, b.serial]));
    return a.batteryChanges.map((c) => ({
      id: c.id,
      fromSerial: serial.get(c.fromBatteryId) ?? null,
      toSerial: serial.get(c.toBatteryId) ?? null,
      reason: c.reason,
      afterSigning: c.afterSigning,
      changedByName: names.get(c.changedById) ?? null,
      changedAt: c.changedAt,
      resigned: c.resigning
        ? {
            signedAt: c.resigning.signedAt,
            recordedByName: names.get(c.resigning.recordedById) ?? null,
            fileName: c.resigning.fileName,
          }
        : null,
    }));
  }

  /**
   * Changes the assigned battery before installation (founder, 1 Nov 2026).
   * A draft can take any priced battery type (its figures follow). Once signed,
   * the battery must be of the same type, and the driver signs a corrected
   * agreement before installation.
   */
  async changeBattery(
    id: string,
    dto: ChangeBatteryDto,
    actor: AuthenticatedStaff,
    meta: RequestMeta,
  ) {
    await serializable(this.prisma, async (tx) => {
      const before = await tx.agreement.findUnique({ where: { id } });
      if (!before) throw new NotFoundException('Agreement not found');
      if (!BATTERY_CHANGE_STATES.includes(before.state)) {
        throw new ConflictException('The battery can only be changed before it is installed');
      }
      if (await this.pendingInstallation(tx, { agreementId: id })) {
        throw new ConflictException(
          'An installation is waiting for verification. Reject it before changing the battery.',
        );
      }
      if (before.batteryId === dto.batteryId) {
        throw new ConflictException('That battery is already assigned to this agreement');
      }
      const battery = await this.assignableBattery(tx, dto.batteryId, id);
      const signed = before.state !== 'DRAFT';
      let after: Agreement;
      if (signed) {
        if (battery.batteryTypeId !== before.batteryTypeId) {
          throw new UnprocessableEntityException(
            'A signed agreement keeps its battery type and price. Choose a battery of the same type, or cancel and prepare a new agreement.',
          );
        }
        await tx.$executeRaw`SELECT set_config('voltneo.reassigning_battery_for', ${id}, true)`;
        // Agreements prepared before 1 Nov 2026 had no battery printed: assigning one
        // needs no corrected agreement; changing a printed one does.
        after = await tx.agreement.update({
          where: { id },
          data: { batteryId: battery.id, resignRequired: before.batteryId !== null },
        });
        await tx.$executeRaw`SELECT set_config('voltneo.reassigning_battery_for', '', true)`;
      } else {
        const vehicle = await this.currentVehicle(tx, before.driverId);
        const { versionId } = await this.approvedDriverPlan(tx, before.driverId);
        const terms = await this.terms(tx, {
          planVersionId: versionId,
          batteryTypeId: battery.batteryTypeId,
          vehicleType: vehicle.type,
        });
        after = await tx.agreement.update({
          where: { id },
          data: { ...terms, batteryId: battery.id, vehicleId: vehicle.id },
        });
      }
      if (before.batteryId) {
        await tx.agreementBatteryChange.create({
          data: {
            agreementId: id,
            fromBatteryId: before.batteryId,
            toBatteryId: battery.id,
            reason: dto.reason,
            afterSigning: signed,
            changedById: actor.id,
          },
        });
      }
      await this.audit.record(
        {
          actorType: 'STAFF',
          actorId: actor.id,
          action: 'agreement.battery_change',
          tableName: 'agreements',
          recordId: id,
          before,
          after: { ...after, reason: dto.reason },
          ip: meta.ip,
          requestId: meta.requestId,
        },
        tx,
      );
    });
    return this.get(id);
  }

  /** The corrected agreement the driver signed after the battery changed. */
  async recordResigning(
    id: string,
    dto: ResignAgreementDto,
    files: UploadedFile[] | undefined,
    actor: AuthenticatedStaff,
    meta: RequestMeta,
  ) {
    const signedAt = new Date(dto.signedAt);
    if (signedAt.getTime() > Date.now() + 60_000) {
      throw new BadRequestException('The signing time cannot be in the future');
    }
    const number = (
      await this.prisma.agreement.findUnique({ where: { id }, select: { number: true } })
    )?.number;
    if (!number) throw new NotFoundException('Agreement not found');
    const copy = await assembleSignedCopy(files, number);
    const key = newFileKey('agreements', id, 'pdf');
    let stored = false;
    await serializable(this.prisma, async (tx) => {
      const before = await tx.agreement.findUniqueOrThrow({ where: { id } });
      if (!before.resignRequired) {
        throw new ConflictException('No corrected agreement is needed for this agreement');
      }
      const change = await tx.agreementBatteryChange.findFirst({
        where: { agreementId: id, afterSigning: true, resigning: { is: null } },
        orderBy: { changedAt: 'desc' },
      });
      if (!change) throw new ConflictException('No battery change is waiting for signature');
      if (signedAt.getTime() < change.changedAt.getTime() - MINUTE) {
        throw new BadRequestException('The corrected agreement must be signed after the change');
      }
      if (!stored) {
        await this.storage.put(key, copy.buffer, 'application/pdf');
        stored = true;
      }
      await tx.agreementResigning.create({
        data: {
          agreementId: id,
          batteryChangeId: change.id,
          fileKey: key,
          fileName: copy.name,
          fileType: 'application/pdf',
          signedAt,
          recordedById: actor.id,
        },
      });
      await tx.agreement.update({ where: { id }, data: { resignRequired: false } });
      await this.audit.record(
        {
          actorType: 'STAFF',
          actorId: actor.id,
          action: 'agreement.resign',
          tableName: 'agreements',
          recordId: id,
          after: { batteryChangeId: change.id, signedAt, fileName: copy.name },
          ip: meta.ip,
          requestId: meta.requestId,
        },
        tx,
      );
    });
    return this.get(id);
  }

  // ---------------------------------------------------------------------------
  // Moving the first due date (variation, maker-checker)
  // ---------------------------------------------------------------------------

  async requestReschedule(
    id: string,
    dto: RescheduleDto,
    actor: AuthenticatedStaff,
    meta: RequestMeta,
  ) {
    return serializable(this.prisma, async (tx) => {
      const a = await tx.agreement.findUnique({ where: { id } });
      if (!a) throw new NotFoundException('Agreement not found');
      if (a.state !== 'AWAITING_DOWN_PAYMENT' && a.state !== 'AWAITING_INSTALLATION') {
        throw new ConflictException(
          'The first due date can only be moved after signing and before installation',
        );
      }
      const current = dateOnly(a.firstDueDate)!;
      if (dto.firstDueDate === current) {
        throw new BadRequestException('That is already the first due date');
      }
      this.checkFirstDue(dto.firstDueDate, a.dueDay);
      return this.approvals.create(
        tx,
        {
          type: 'VARIATION',
          targetTable: 'agreements',
          targetId: id,
          summary: `Move first due date of ${a.number} from ${current} to ${dto.firstDueDate}`,
          reason: dto.reason,
          payload: {
            kind: 'FIRST_DUE_DATE',
            agreementNumber: a.number,
            firstDueDate: dto.firstDueDate,
            previous: current,
          },
        },
        actor,
        meta,
      );
    });
  }

  private async applyNewFirstDueDate(
    tx: Tx,
    request: ApprovalRequest,
    firstDueDate: string,
    approver: AuthenticatedStaff,
  ) {
    const before = await tx.agreement.findUnique({
      where: { id: request.targetId },
      include: { instalments: { orderBy: { sequence: 'asc' } } },
    });
    if (!before) throw new NotFoundException('Agreement not found');
    if (before.state !== 'AWAITING_DOWN_PAYMENT' && before.state !== 'AWAITING_INSTALLATION') {
      throw new ConflictException('The agreement has moved on; this change no longer applies');
    }
    this.checkFirstDue(firstDueDate, before.dueDay);
    for (const i of before.instalments) {
      if (i.sequence === 0) continue;
      if (i.amountPaid > 0) throw new ConflictException('An instalment has already been paid');
      await tx.instalment.update({
        where: { id: i.id },
        data: { dueDate: parseDateOnly(addMonths(firstDueDate, i.sequence - 1)) },
      });
    }
    const after = await tx.agreement.update({
      where: { id: before.id },
      data: {
        firstDueDate: parseDateOnly(firstDueDate),
        scheduleRevision: before.scheduleRevision + 1,
      },
    });
    await this.event(
      tx,
      before.id,
      {
        event: 'FIRST_DUE_DATE_MOVED',
        from: before.state,
        to: before.state,
        reason: `${dateOnly(before.firstDueDate)} → ${firstDueDate}: ${request.reason}`,
      },
      approver.id,
    );
    const { instalments: _i, ...beforeRow } = before;
    await this.audit.record(
      {
        actorType: 'STAFF',
        actorId: approver.id,
        action: 'agreement.reschedule',
        tableName: 'agreements',
        recordId: before.id,
        before: beforeRow,
        after,
        ip: null,
        requestId: null,
      },
      tx,
    );
  }

  // ---------------------------------------------------------------------------
  // Documents
  // ---------------------------------------------------------------------------

  private docData(a: AgreementFull): AgreementDocData {
    const firstDue = dateOnly(a.firstDueDate)!;
    const plan = a.planVersion.plan;
    return {
      number: a.number,
      signed: a.state !== 'DRAFT',
      documentVersion: a.documentVersion,
      scheduleRevision: a.scheduleRevision,
      driver: { name: a.driver.name, phone: a.driver.phone },
      vehicle: {
        identifier: a.vehicle.registration ?? `Chassis ${a.vehicle.chassisNumber ?? ''}`.trim(),
      },
      plan: {
        code: plan.code,
        version: a.planVersion.version,
        names: {
          BN: a.planVersion.nameBn ?? plan.nameBn,
          HI: a.planVersion.nameHi ?? plan.nameHi,
          EN: a.planVersion.nameEn ?? plan.nameEn,
        },
      },
      batteryType: {
        name: a.batteryType.name,
        voltage: a.batteryType.voltage.toString(),
        capacityAh: a.batteryType.capacityAh.toString(),
      },
      downPayment: a.downPayment,
      instalment: a.instalment,
      termMonths: a.termMonths,
      totalPayable: a.totalPayable,
      dueDay: a.dueDay,
      firstDueDate: firstDue,
      lastDueDate: addMonths(firstDue, a.termMonths - 1),
      graceDays: a.graceDays,
      lateFeePerDayPaise: a.lateFeePerDayPaise,
      lateFeeCapDays: a.lateFeeCapDays,
      nominee: {
        name: a.driver.nomineeName,
        relation: a.driver.nomineeRelation,
        phone: a.driver.nomineePhone,
      },
      lines: this.lines(a).map((l) => ({
        sequence: l.sequence,
        dueDate: l.dueDate,
        amount: l.amount,
      })),
    };
  }

  /** The whole agreement for printing on stamp paper (English, founder 31 Oct 2026). */
  async agreementDocument(id: string, actor: AuthenticatedStaff, meta: RequestMeta) {
    const a = await this.loadFull(id);
    if (a.state === 'CANCELLED') throw new ConflictException('This agreement was cancelled');
    const today = istDate(new Date());
    // The driver's and the co-owner's details are printed the same way.
    const partyOf = async (
      person: NonNullable<AgreementFull['coOwner']> | AgreementFull['driver'],
      coOwnerId: string | null,
    ) => {
      const ids = await this.prisma.kycDocument.findMany({
        where: { driverId: a.driverId, coOwnerId, status: 'VERIFIED', numberLast4: { not: null } },
        select: { type: true, numberLast4: true },
      });
      // The PAN has its own place in the parties line, so another ID comes first.
      const id0 =
        ID_PREFERENCE.filter((t) => t !== 'PAN')
          .map((t) => ids.find((d) => d.type === t))
          .find(Boolean) ?? null;
      const dob = dateOnly(person.dateOfBirth);
      return {
        name: person.name,
        age: dob ? ageOn(dob, today) : null,
        relative:
          person.relativeRelation && person.relativeName
            ? {
                relation: RELATIVE_RELATION_LABELS[person.relativeRelation],
                name: person.relativeName,
              }
            : null,
        address: [
          person.addressLine,
          person.area,
          person.district,
          `${person.state} ${person.pinCode}`,
        ]
          .filter(Boolean)
          .join(', '),
        phone: person.phone,
        id: id0
          ? {
              label: ID_LABELS[id0.type as (typeof ID_PREFERENCE)[number]],
              last4: id0.numberLast4!,
            }
          : null,
        pan: await this.drivers.panForAgreement(a.driverId, actor, meta, coOwnerId),
      };
    };
    const pdf = await this.documents.agreement({
      ...this.docData(a),
      party: await partyOf(a.driver, null),
      coOwner: a.coOwner
        ? {
            ...(await partyOf(a.coOwner, a.coOwner.id)),
            relationToDriver: a.coOwner.relationToDriver,
          }
        : null,
      vehicleDetail: {
        type: VEHICLE_LABELS[a.vehicle.type],
        registration: a.vehicle.registration,
        chassis: a.vehicle.chassisNumber,
        ownedByDriver: a.vehicle.ownedByDriver,
        ownerName: a.vehicle.ownerName,
        ownerPhone: a.vehicle.ownerPhone,
      },
      batteryDetail: {
        chemistry: a.batteryType.chemistry,
        serial: a.battery?.serial ?? null,
        imei: a.battery?.gpsDeviceId ?? null,
      },
      driverLanguage: a.language,
    });
    return { pdf, fileName: `${a.number}-agreement.pdf` };
  }

  async document(id: string, doc: ScheduleDoc, lang: DriverLanguage | undefined) {
    const a = await this.loadFull(id);
    if (a.state === 'CANCELLED') throw new ConflictException('This agreement was cancelled');
    const language = lang ?? a.language;
    const pdf = await this.documents.schedule(doc, this.docData(a), language);
    return {
      pdf,
      fileName: `${a.number}-${doc}-${language.toLowerCase()}.pdf`,
    };
  }

  // ---------------------------------------------------------------------------
  // Installation (spec module 7, Schedule 3)
  // ---------------------------------------------------------------------------

  /**
   * The checks every installation passes, when recorded and again when head
   * office verifies it: state, dates, vehicle, battery in stock of the right
   * type with its GPS device, and an installer who may install.
   */
  private async installChecks(
    tx: Tx,
    before: Agreement,
    input: { batteryId?: string; technicianId: string; installedAt: Date },
  ) {
    if (before.resignRequired) {
      throw new ConflictException(
        'The battery was changed after signing. Upload the corrected agreement the driver signed first.',
      );
    }
    if (before.state !== 'AWAITING_INSTALLATION') {
      throw new ConflictException(
        before.state === 'AWAITING_DOWN_PAYMENT'
          ? 'The down payment must be received before installation (clause C2)'
          : 'This agreement is not waiting for installation',
      );
    }
    if (before.signedAt && input.installedAt.getTime() < before.signedAt.getTime() - MINUTE) {
      throw new BadRequestException('Installation cannot be before the agreement was signed');
    }
    const problem = installationDateProblem(
      istDate(input.installedAt),
      dateOnly(before.firstDueDate)!,
    );
    if (problem) throw new UnprocessableEntityException(problem);

    const vehicle = await this.currentVehicle(tx, before.driverId);
    if (vehicle.id !== before.vehicleId) {
      throw new ConflictException(
        "The driver's vehicle changed after signing. Changing vehicle needs head office (clause C5).",
      );
    }
    // Founder, 1 Nov 2026: the battery assigned in the agreement is the one installed.
    const batteryId = before.batteryId ?? input.batteryId;
    if (!batteryId)
      throw new UnprocessableEntityException('No battery is assigned to this agreement');
    const battery = await tx.battery.findUnique({ where: { id: batteryId } });
    if (!battery) throw new NotFoundException('Battery not found');
    if (input.batteryId && input.batteryId !== batteryId) {
      throw new UnprocessableEntityException(
        `Fit battery ${battery.serial}, the one assigned in this agreement`,
      );
    }
    if (battery.status !== 'IN_STOCK') {
      throw new ConflictException(`Battery ${battery.serial} is not in stock`);
    }
    if (battery.batteryTypeId !== before.batteryTypeId) {
      throw new UnprocessableEntityException(
        `Battery ${battery.serial} is not the battery type in this agreement`,
      );
    }
    if (!battery.gpsDeviceId) {
      throw new UnprocessableEntityException(
        `Battery ${battery.serial} has no IMEI recorded (D13)`,
      );
    }
    const technician = await tx.staffUser.findUnique({ where: { id: input.technicianId } });
    if (
      !technician ||
      technician.status !== 'ACTIVE' ||
      !hasPermission(technician.role, 'installations.record')
    ) {
      throw new BadRequestException('Choose an active technician who may install batteries');
    }
    return { vehicle, battery, technician };
  }

  /** An installation still waiting for head office, if any (not yet verified or rejected). */
  private pendingInstallation(tx: Tx | PrismaService, where: Prisma.InstallationWhereInput) {
    return tx.installation.findFirst({
      where: { ...where, needsVerification: true, decision: { is: null } },
    });
  }

  /** The battery goes to the driver and the agreement becomes active from the installation time. */
  private async activate(
    tx: Tx,
    before: Agreement,
    installation: { id: string; installedAt: Date },
    battery: Battery,
    vehicle: { registration: string | null; chassisNumber: string | null },
    actorId: string,
    meta: RequestMeta,
    action: string,
  ) {
    // The battery is now with the driver (custody log, spec rule 17).
    const where = vehicle.registration ?? vehicle.chassisNumber ?? null;
    await tx.battery.update({
      where: { id: battery.id },
      data: {
        status: 'INSTALLED',
        holder: 'DRIVER',
        holderDriverId: before.driverId,
        holderStaffId: null,
        location: where ? `Vehicle ${where}` : null,
      },
    });
    await tx.batteryCustody.create({
      data: {
        batteryId: battery.id,
        event: 'INSTALLED',
        fromStatus: battery.status,
        toStatus: 'INSTALLED',
        fromHolder: battery.holder,
        toHolder: 'DRIVER',
        toLocation: where ? `Vehicle ${where}` : null,
        toDriverId: before.driverId,
        note: `Agreement ${before.number}`,
        byId: actorId,
      },
    });

    let after: Agreement;
    try {
      after = await tx.agreement.update({
        where: { id: before.id },
        data: { state: 'ACTIVE', batteryId: battery.id, activatedAt: installation.installedAt },
      });
    } catch (err) {
      openConflict(err);
    }
    await this.event(
      tx,
      before.id,
      {
        event: 'INSTALLED',
        from: before.state,
        to: 'ACTIVE',
        reason: `Battery ${battery.serial} installed`,
      },
      actorId,
    );
    await this.audit.record(
      {
        actorType: 'STAFF',
        actorId,
        action,
        tableName: 'agreements',
        recordId: before.id,
        before,
        after: { ...after, installationId: installation.id },
        ip: meta.ip,
        requestId: meta.requestId,
      },
      tx,
    );
  }

  /**
   * Records an installation (Schedule 3) with a photo of each item. Every
   * installation, also one recorded by head office, waits for its photos to be
   * checked and for the final approval (founder, 10 Nov 2026); the agreement
   * stays "awaiting installation" until then.
   */
  async recordInstallation(
    id: string,
    dto: InstallationDto,
    files: InstallationPhotoFiles,
    actor: AuthenticatedStaff,
    meta: RequestMeta,
  ) {
    const photos = this.installationPhotos(files);
    const missing = REQUIRED_INSTALLATION_ITEMS.filter(
      (item) => !photos.some((p) => p.item === item),
    );
    if (missing.length) {
      throw new BadRequestException(
        `Add a photo of: ${missing.map((i) => INSTALLATION_ITEM_LABELS[i].toLowerCase()).join(', ')}`,
      );
    }
    const installedAt = new Date(dto.installedAt);
    if (installedAt.getTime() > Date.now() + 60_000) {
      throw new BadRequestException('The installation time cannot be in the future');
    }
    // Founder, 1 Nov 2026: the Field App records an installation only with the phone's location.
    const geo =
      dto.geoLat !== undefined || dto.geoLng !== undefined || dto.geoAccuracyM !== undefined
        ? { lat: dto.geoLat, lng: dto.geoLng, accuracyM: dto.geoAccuracyM }
        : null;
    if (!HEAD_OFFICE_ROLES.includes(actor.role) || geo) {
      const problem = geotagProblem(geo);
      if (problem)
        throw new UnprocessableEntityException({ message: problem, code: 'NO_LOCATION' });
    }
    const keys = photos.map((p) => newFileKey('installations', id, p.upload.ext));
    let stored = false;

    await serializable(this.prisma, async (tx) => {
      const before = await tx.agreement.findUnique({ where: { id } });
      if (!before) throw new NotFoundException('Agreement not found');
      const { vehicle, battery, technician } = await this.installChecks(tx, before, {
        batteryId: dto.batteryId,
        technicianId: dto.technicianId,
        installedAt,
      });
      if (await this.pendingInstallation(tx, { agreementId: id })) {
        throw new ConflictException(
          'An installation for this agreement is already waiting for head office to check it',
        );
      }
      if (await this.pendingInstallation(tx, { batteryId: battery.id })) {
        throw new ConflictException(
          `Battery ${battery.serial} is in another installation waiting for head office`,
        );
      }

      if (!stored) {
        for (let i = 0; i < photos.length; i++) {
          await this.storage.put(keys[i]!, photos[i]!.file.buffer, photos[i]!.upload.mime);
        }
        stored = true;
      }

      const installation = await tx.installation.create({
        data: {
          agreementId: id,
          batteryId: battery.id,
          vehicleId: vehicle.id,
          technicianId: technician.id,
          installedAt,
          location: dto.location,
          voltageReading: dto.voltageReading,
          readingsNote: dto.readingsNote ?? null,
          conditionNote: dto.conditionNote,
          driverConfirmed: true,
          recordedById: actor.id,
          needsVerification: true,
          geoLat: geo?.lat ?? null,
          geoLng: geo?.lng ?? null,
          geoAccuracyM: geo?.accuracyM ?? null,
          photos: {
            create: photos.map((p, i) => ({
              item: p.item,
              fileKey: keys[i]!,
              fileName: p.upload.originalName,
              fileType: p.upload.mime,
              fileSize: p.upload.size,
              uploadedById: actor.id,
            })),
          },
        },
      });
      await this.audit.record(
        {
          actorType: 'STAFF',
          actorId: actor.id,
          action: 'agreement.install.recorded',
          tableName: 'installations',
          recordId: installation.id,
          after: {
            agreementId: id,
            batteryId: battery.id,
            photos: photos.map((p) => p.item),
            awaiting: 'photo checks and final approval',
          },
          ip: meta.ip,
          requestId: meta.requestId,
        },
        tx,
      );
    });
    return this.get(id);
  }

  /** Checks the uploaded photos and labels each with its item. */
  private installationPhotos(files: InstallationPhotoFiles) {
    const photos: {
      item: InstallationItem;
      file: UploadedFile;
      upload: ReturnType<typeof checkUpload>;
    }[] = [];
    for (const item of INSTALLATION_ITEMS) {
      const list = files[item] ?? [];
      if (list.length > maxInstallationPhotos(item)) {
        throw new BadRequestException(
          `At most ${maxInstallationPhotos(item)} photos of ${INSTALLATION_ITEM_LABELS[item].toLowerCase()}`,
        );
      }
      for (const file of list) {
        const upload = checkUpload(file);
        if (upload.ext === 'pdf') {
          throw new BadRequestException('Installation photos must be JPEG, PNG or WebP images');
        }
        photos.push({ item, file, upload });
      }
    }
    return photos;
  }

  /** The installation waiting for head office on this agreement, or 404/409. */
  private async waitingInstallation(tx: Tx, agreementId: string, installationId: string) {
    const inst = await tx.installation.findUnique({
      where: { id: installationId },
      include: { decision: true, photos: { include: { check: true } } },
    });
    if (!inst || inst.agreementId !== agreementId) {
      throw new NotFoundException('Installation not found');
    }
    if (!inst.needsVerification || inst.decision) {
      throw new ConflictException('This installation is not waiting for head office');
    }
    return inst;
  }

  /**
   * Adds photos of one item to an installation waiting for head office: in
   * place of a rejected photo, or one that was missing (founder, 10 Nov 2026).
   */
  async addInstallationPhotos(
    id: string,
    installationId: string,
    item: InstallationItem,
    files: UploadedFile[] | undefined,
    actor: AuthenticatedStaff,
    meta: RequestMeta,
  ) {
    const photos = this.installationPhotos({ [item]: files ?? [] });
    if (!photos.length) throw new BadRequestException('Attach at least one photo');
    const keys = photos.map((p) => newFileKey('installations', id, p.upload.ext));
    let stored = false;
    await serializable(this.prisma, async (tx) => {
      const inst = await this.waitingInstallation(tx, id, installationId);
      const current = inst.photos.filter((p) => p.item === item);
      if (current.some((p) => photoStatus(p) === 'VERIFIED')) {
        throw new ConflictException(
          `The ${INSTALLATION_ITEM_LABELS[item].toLowerCase()} photo is already verified`,
        );
      }
      if (current.some((p) => photoStatus(p) === 'PENDING') && item !== 'OTHER') {
        throw new ConflictException(
          `A ${INSTALLATION_ITEM_LABELS[item].toLowerCase()} photo is already waiting to be checked`,
        );
      }
      if (!stored) {
        for (let i = 0; i < photos.length; i++) {
          await this.storage.put(keys[i]!, photos[i]!.file.buffer, photos[i]!.upload.mime);
        }
        stored = true;
      }
      const created = [];
      for (let i = 0; i < photos.length; i++) {
        created.push(
          await tx.installationPhoto.create({
            data: {
              installationId: inst.id,
              item,
              fileKey: keys[i]!,
              fileName: photos[i]!.upload.originalName,
              fileType: photos[i]!.upload.mime,
              fileSize: photos[i]!.upload.size,
              uploadedById: actor.id,
            },
          }),
        );
      }
      await this.audit.record(
        {
          actorType: 'STAFF',
          actorId: actor.id,
          action: 'agreement.install.photos_added',
          tableName: 'installations',
          recordId: inst.id,
          after: { agreementId: id, item, photoIds: created.map((c) => c.id) },
          ip: meta.ip,
          requestId: meta.requestId,
        },
        tx,
      );
    });
    return this.get(id);
  }

  /** Head office verifies or rejects one installation photo, like a KYC document. */
  async checkInstallationPhoto(
    id: string,
    photoId: string,
    decision: 'VERIFIED' | 'REJECTED',
    reason: string | null,
    actor: AuthenticatedStaff,
    meta: RequestMeta,
  ) {
    if (decision === 'REJECTED' && !reason?.trim()) {
      throw new BadRequestException('Say what is wrong with the photo');
    }
    await serializable(this.prisma, async (tx) => {
      const photo = await tx.installationPhoto.findUnique({
        where: { id: photoId },
        include: { check: true },
      });
      if (!photo) throw new NotFoundException('Photo not found');
      await this.waitingInstallation(tx, id, photo.installationId);
      if (photo.check) throw new ConflictException('This photo has already been checked');
      await tx.installationPhotoCheck.create({
        data: {
          photoId: photo.id,
          decision,
          reason: decision === 'REJECTED' ? reason!.trim() : null,
          decidedById: actor.id,
        },
      });
      await this.audit.record(
        {
          actorType: 'STAFF',
          actorId: actor.id,
          action:
            decision === 'VERIFIED'
              ? 'agreement.install.photo_verified'
              : 'agreement.install.photo_rejected',
          tableName: 'installation_photos',
          recordId: photo.id,
          after: {
            agreementId: id,
            item: photo.item,
            reason: decision === 'REJECTED' ? reason : null,
          },
          ip: meta.ip,
          requestId: meta.requestId,
        },
        tx,
      );
    });
    return this.get(id);
  }

  /**
   * Final approval (founder, 10 Nov 2026): once every required photo is
   * verified and none waits, the agreement becomes active from the installation time.
   */
  async approveInstallation(
    id: string,
    installationId: string,
    actor: AuthenticatedStaff,
    meta: RequestMeta,
  ) {
    await serializable(this.prisma, async (tx) => {
      const inst = await this.waitingInstallation(tx, id, installationId);
      const photos = inst.photos.map((p) => ({ item: p.item, status: photoStatus(p) }));
      if (!installationReadyForApproval(photos)) {
        const open = REQUIRED_INSTALLATION_ITEMS.filter(
          (item) =>
            installationItemStatus(photos.filter((p) => p.item === item).map((p) => p.status)) !==
            'VERIFIED',
        );
        throw new ConflictException(
          open.length
            ? `Check these photos first: ${open.map((i) => INSTALLATION_ITEM_LABELS[i].toLowerCase()).join(', ')}`
            : 'Check every photo first',
        );
      }
      const before = await tx.agreement.findUniqueOrThrow({ where: { id } });
      const { vehicle, battery } = await this.installChecks(tx, before, {
        batteryId: inst.batteryId,
        technicianId: inst.technicianId,
        installedAt: inst.installedAt,
      });
      await tx.installationDecision.create({
        data: { installationId: inst.id, decision: 'VERIFIED', decidedById: actor.id },
      });
      await this.activate(
        tx,
        before,
        inst,
        battery,
        vehicle,
        actor.id,
        meta,
        'agreement.install.approve',
      );
    });
    return this.get(id);
  }

  /** Head office sends the whole installation back; it is recorded again. */
  async rejectInstallation(
    id: string,
    installationId: string,
    reason: string,
    actor: AuthenticatedStaff,
    meta: RequestMeta,
  ) {
    await serializable(this.prisma, async (tx) => {
      const inst = await this.waitingInstallation(tx, id, installationId);
      await tx.installationDecision.create({
        data: { installationId: inst.id, decision: 'REJECTED', reason, decidedById: actor.id },
      });
      await this.audit.record(
        {
          actorType: 'STAFF',
          actorId: actor.id,
          action: 'agreement.install.reject',
          tableName: 'installations',
          recordId: inst.id,
          after: { agreementId: id, reason },
          ip: meta.ip,
          requestId: meta.requestId,
        },
        tx,
      );
    });
    return this.get(id);
  }

  /** Installations recorded in the field and waiting for head office. */
  async pendingInstallations() {
    const rows = await this.prisma.installation.findMany({
      where: { needsVerification: true, decision: { is: null } },
      include: {
        agreement: { select: { id: true, number: true, driver: { select: { name: true } } } },
        battery: { select: { serial: true } },
        photos: { select: { item: true, check: { select: { decision: true } } } },
      },
      orderBy: { createdAt: 'asc' },
    });
    const names = await this.staffNames(rows.flatMap((r) => [r.recordedById, r.technicianId]));
    return rows.map((r) => ({
      id: r.id,
      agreementId: r.agreement.id,
      agreementNumber: r.agreement.number,
      driverName: r.agreement.driver.name,
      batterySerial: r.battery.serial,
      installedAt: r.installedAt,
      location: r.location,
      recordedAt: r.createdAt,
      recordedByName: names.get(r.recordedById) ?? null,
      technicianName: names.get(r.technicianId) ?? null,
      /** Photos still to be checked, and whether the final approval can be given. */
      photosToCheck: r.photos.filter((p) => !p.check).length,
      readyForApproval: installationReadyForApproval(
        r.photos.map((p) => ({ item: p.item, status: photoStatus(p) })),
      ),
    }));
  }

  async installationPhotoLink(agreementId: string, photoId: string) {
    const photo = await this.prisma.installationPhoto.findUnique({
      where: { id: photoId },
      include: { installation: { select: { agreementId: true } } },
    });
    if (!photo || photo.installation.agreementId !== agreementId) {
      throw new NotFoundException('Photo not found');
    }
    return this.links.issue(photo.fileKey, photo.fileType, photo.fileName);
  }
}
