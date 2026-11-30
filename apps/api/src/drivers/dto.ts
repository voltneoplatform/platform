import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  DRIVER_LANGUAGES,
  RELATIVE_RELATIONS,
  type RelativeRelation,
  KYC_DOC_TYPES,
  VEHICLE_TYPES,
  type DriverLanguage,
  type KycDocType,
  type OnboardingStage,
  REFERRER_KINDS,
  type ReferrerKind,
  type VehicleType,
} from '@voltneo/shared';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { emptyToNull, trim } from '../battery-types/dto';

const toBool = ({ value }: { value: unknown }) =>
  value === true || value === 'true' || value === '1'
    ? true
    : value === false || value === 'false' || value === '0'
      ? false
      : value;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const PIN = /^[1-9]\d{5}$/;

export class VehicleDto {
  @ApiPropertyOptional({ example: 'WB 02 AB 1234' })
  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(20)
  registration?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(30)
  chassisNumber?: string | null;

  @ApiProperty({ enum: VEHICLE_TYPES }) @IsIn(VEHICLE_TYPES) type: VehicleType;

  @IsOptional() @Transform(emptyToNull) @IsString() @MaxLength(60) makeModel?: string | null;

  @ApiProperty({ description: 'False for renter-drivers (D21)' })
  @Transform(toBool)
  @IsBoolean()
  ownedByDriver: boolean;

  @IsOptional() @Transform(emptyToNull) @IsString() @Length(2, 100) ownerName?: string | null;
  @IsOptional() @Transform(emptyToNull) @IsString() @MaxLength(20) ownerPhone?: string | null;

  @ApiPropertyOptional({
    description: 'Proceed even though this vehicle is recorded for another driver',
  })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  acknowledgeDuplicates?: boolean;
}

/** Optional email, stored lower-case. */
const lowerEmail = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? (value.trim() ? value.trim().toLowerCase() : null) : value;

class DriverFields {
  @ApiProperty() @Transform(trim) @IsString() @Length(2, 100) name: string;
  @ApiProperty({ example: '9830012345' }) @Transform(trim) @IsString() @MaxLength(20) phone: string;
  @IsOptional() @Transform(emptyToNull) @IsString() @MaxLength(20) altPhone?: string | null;
  @ApiProperty({
    description: 'Required (founder, 29 Nov 2026): codes, AutoPay mandates and emailed receipts',
  })
  @IsOptional()
  @Transform(lowerEmail)
  @IsEmail({}, { message: 'Enter a valid email address' })
  @MaxLength(254)
  email?: string | null;
  @ApiProperty({ enum: DRIVER_LANGUAGES }) @IsIn(DRIVER_LANGUAGES) language: DriverLanguage;

  @ApiProperty({ example: '1988-04-12', description: 'Required (founder, 10 Nov 2026)' })
  @IsOptional()
  @Transform(emptyToNull)
  @Matches(DATE, { message: 'dateOfBirth must be YYYY-MM-DD' })
  dateOfBirth?: string | null;

  @ApiProperty() @Transform(trim) @IsString() @Length(3, 200) addressLine: string;
  @IsOptional() @Transform(emptyToNull) @IsString() @MaxLength(100) area?: string | null;
  @ApiProperty({ example: 'South 24 Parganas' })
  @Transform(trim)
  @IsString()
  @Length(2, 60)
  district: string;
  @IsOptional() @Transform(trim) @IsString() @Length(2, 60) state?: string;
  @ApiProperty({ example: '700001' })
  @Transform(trim)
  @Matches(PIN, { message: 'pinCode must be 6 digits' })
  pinCode: string;

  @ApiPropertyOptional({ enum: RELATIVE_RELATIONS, description: 'Son, daughter or wife of' })
  @IsOptional()
  @Transform(emptyToNull)
  @IsIn(RELATIVE_RELATIONS)
  relativeRelation?: RelativeRelation | null;
  @ApiPropertyOptional({ description: "Father's or husband's name, for the agreement" })
  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @Length(2, 100)
  relativeName?: string | null;

  @IsOptional() @Transform(emptyToNull) @IsString() @Length(2, 100) nomineeName?: string | null;
  @IsOptional() @Transform(emptyToNull) @IsString() @Length(2, 40) nomineeRelation?: string | null;
  @IsOptional() @Transform(emptyToNull) @IsString() @MaxLength(20) nomineePhone?: string | null;
  @IsOptional() @Transform(emptyToNull) @IsString() @MaxLength(1000) notes?: string | null;
}

/** The phone's location when the Field App saved the record (founder, 1 Nov 2026). */
export class GeotagDto {
  @ApiProperty({ example: 22.5726 }) @IsNumber() @Min(-90) @Max(90) lat: number;
  @ApiProperty({ example: 88.3639 }) @IsNumber() @Min(-180) @Max(180) lng: number;
  @ApiProperty({ description: 'Metres', example: 12 }) @IsNumber() @Min(0) accuracyM: number;
}

export class CreateDriverDto extends DriverFields {
  @ApiPropertyOptional({
    description:
      'A confirmed registration code check for this phone (POST /v1/drivers/phone-codes)',
  })
  @IsOptional()
  @IsUUID()
  phoneCheckId?: string;

  @ApiPropertyOptional({ type: GeotagDto, description: 'Required from the Field App' })
  @IsOptional()
  @ValidateNested()
  @Type(() => GeotagDto)
  location?: GeotagDto;

  @ApiPropertyOptional({ description: 'The plan chosen for the driver' })
  @IsOptional()
  @IsUUID()
  planId?: string;

  @ApiPropertyOptional({
    description:
      'The outside referrer (founder, 7 Nov 2026). Field staff set it at registration; after that only head office (referrals.manage) changes it. null clears it.',
    nullable: true,
  })
  @IsOptional()
  @IsUUID()
  referredByReferrerId?: string | null;

  @ApiPropertyOptional({ type: VehicleDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => VehicleDto)
  vehicle?: VehicleDto;

  @ApiPropertyOptional({
    description: 'Proceed even though the phone number belongs to another driver',
  })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  acknowledgeDuplicates?: boolean;
}

export class UpdateDriverDto {
  @IsOptional() @Transform(trim) @IsString() @Length(2, 100) name?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @Transform(emptyToNull) @IsString() @MaxLength(20) altPhone?: string | null;
  @IsOptional()
  @Transform(lowerEmail)
  @IsEmail({}, { message: 'Enter a valid email address' })
  @MaxLength(254)
  email?: string | null;
  @IsOptional() @IsIn(DRIVER_LANGUAGES) language?: DriverLanguage;
  @IsOptional() @Transform(emptyToNull) @Matches(DATE) dateOfBirth?: string | null;
  @IsOptional() @Transform(trim) @IsString() @Length(3, 200) addressLine?: string;
  @IsOptional() @Transform(emptyToNull) @IsString() @MaxLength(100) area?: string | null;
  @IsOptional() @Transform(trim) @IsString() @Length(2, 60) district?: string;
  @IsOptional() @Transform(trim) @IsString() @Length(2, 60) state?: string;
  @IsOptional() @Transform(trim) @Matches(PIN) pinCode?: string;
  @IsOptional()
  @Transform(emptyToNull)
  @IsIn(RELATIVE_RELATIONS)
  relativeRelation?: RelativeRelation | null;
  @IsOptional() @Transform(emptyToNull) @IsString() @Length(2, 100) relativeName?: string | null;
  @IsOptional() @Transform(emptyToNull) @IsString() @Length(2, 100) nomineeName?: string | null;
  @IsOptional() @Transform(emptyToNull) @IsString() @Length(2, 40) nomineeRelation?: string | null;
  @IsOptional() @Transform(emptyToNull) @IsString() @MaxLength(20) nomineePhone?: string | null;
  @IsOptional() @Transform(emptyToNull) @IsString() @MaxLength(1000) notes?: string | null;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: 'ACTIVE' | 'INACTIVE';
  @IsOptional() @Transform(toBool) @IsBoolean() acknowledgeDuplicates?: boolean;
  @ApiPropertyOptional({ description: 'Needed when the phone number changes' })
  @IsOptional()
  @IsUUID()
  phoneCheckId?: string;
  @ApiPropertyOptional({ description: 'Before final approval only' })
  @IsOptional()
  @IsUUID()
  planId?: string;

  @ApiPropertyOptional({
    description:
      'The outside referrer (founder, 7 Nov 2026). Field staff set it at registration; after that only head office (referrals.manage) changes it. null clears it.',
    nullable: true,
  })
  @IsOptional()
  @IsUUID()
  referredByReferrerId?: string | null;
}

export class SendPhoneCodeDto {
  @ApiProperty({ example: '9830012345' }) @Transform(trim) @IsString() @MaxLength(20) phone: string;
  @ApiProperty({ enum: DRIVER_LANGUAGES }) @IsIn(DRIVER_LANGUAGES) language: DriverLanguage;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(100) name?: string;
  /** The driver's own email: the code goes there until SMS is switched on (founder, 29 Nov 2026). */
  @ApiPropertyOptional({ example: 'driver@example.com' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(254)
  email?: string;
}

export class ConfirmPhoneCodeDto {
  @ApiProperty() @IsUUID() checkId: string;
  @ApiProperty({ example: '482913' })
  @Matches(/^\d{6}$/, { message: 'The code has 6 digits' })
  code: string;
}

export class VerifyPhoneDto {
  @ApiProperty() @IsUUID() phoneCheckId: string;
}

export class ApproveDriverDto {
  @ApiPropertyOptional({ description: 'Change the plan while approving' })
  @IsOptional()
  @IsUUID()
  planId?: string;
}

export class RejectDriverDto {
  @ApiProperty() @Transform(trim) @IsString() @Length(5, 300) reason: string;
}

export class ListDriversQuery {
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) search?: string;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: 'ACTIVE' | 'INACTIVE';
  @IsOptional() @IsIn(['ready', 'not_ready']) readiness?: 'ready' | 'not_ready';
  @ApiPropertyOptional({
    enum: ['PAPERWORK', 'AWAITING_APPROVAL', 'REJECTED', 'APPROVED', 'AGREEMENT'],
  })
  @IsOptional()
  @IsIn(['PAPERWORK', 'AWAITING_APPROVAL', 'REJECTED', 'APPROVED', 'AGREEMENT'])
  stage?: OnboardingStage;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
}

/** Sent as multipart form fields alongside the file. */
export class UploadKycDto {
  @ApiProperty({ enum: KYC_DOC_TYPES }) @IsIn(KYC_DOC_TYPES) type: KycDocType;
  @IsOptional() @Transform(emptyToNull) @IsString() @MaxLength(40) number?: string | null;

  @ApiPropertyOptional({ description: 'This document is the proof of address' })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  usedForAddress?: boolean;

  @IsOptional() @Transform(toBool) @IsBoolean() acknowledgeDuplicates?: boolean;

  @ApiPropertyOptional({ description: "The document is the co-owner's, not the driver's" })
  @IsOptional()
  @Transform(toBool)
  @IsBoolean()
  coOwner?: boolean;
}

/** The driver's co-owner: a joint owner and payer (founder, 30 Nov 2026). */
export class CoOwnerDto {
  @ApiProperty() @Transform(trim) @IsString() @Length(2, 100) name: string;
  @ApiProperty({ example: 'Wife', description: 'How the co-owner is related to the driver' })
  @Transform(trim)
  @IsString()
  @Length(2, 40)
  relationToDriver: string;
  @ApiPropertyOptional({ enum: RELATIVE_RELATIONS, description: 'Son, daughter or wife of' })
  @IsOptional()
  @Transform(emptyToNull)
  @IsIn(RELATIVE_RELATIONS)
  relativeRelation?: RelativeRelation | null;
  @IsOptional() @Transform(emptyToNull) @IsString() @Length(2, 100) relativeName?: string | null;
  @ApiProperty({ example: '9830012345' }) @Transform(trim) @IsString() @MaxLength(20) phone: string;
  @IsOptional()
  @Transform(lowerEmail)
  @IsEmail({}, { message: 'Enter a valid email address' })
  @MaxLength(254)
  email?: string | null;
  @ApiProperty({ example: '1990-06-01' })
  @Transform(trim)
  @Matches(DATE, { message: 'dateOfBirth must be YYYY-MM-DD' })
  dateOfBirth: string;
  @ApiProperty() @Transform(trim) @IsString() @Length(3, 200) addressLine: string;
  @IsOptional() @Transform(emptyToNull) @IsString() @MaxLength(100) area?: string | null;
  @ApiProperty() @Transform(trim) @IsString() @Length(2, 60) district: string;
  @IsOptional() @Transform(trim) @IsString() @Length(2, 60) state?: string;
  @ApiProperty({ example: '700001' })
  @Transform(trim)
  @Matches(PIN, { message: 'pinCode must be 6 digits' })
  pinCode: string;
}

export class CoOwnerRequiredDto {
  @ApiProperty({ description: 'Head office asks for a co-owner before approval' })
  @Transform(toBool)
  @IsBoolean()
  required: boolean;
}

export class RejectKycDto {
  @ApiProperty() @Transform(trim) @IsString() @Length(3, 300) reason: string;
}

export class ReferrerDto {
  @ApiProperty() @Transform(trim) @IsString() @Length(2, 100) name: string;
  @ApiProperty({ example: '9830012345' }) @Transform(trim) @IsString() @MaxLength(20) phone: string;
  @ApiProperty({ enum: REFERRER_KINDS }) @IsIn(REFERRER_KINDS) kind: ReferrerKind;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(300) notes?: string;
}

export class UpdateReferrerDto {
  @IsOptional() @Transform(trim) @IsString() @Length(2, 100) name?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @IsIn(REFERRER_KINDS) kind?: ReferrerKind;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(300) notes?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

export class ReferralSearchQuery {
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) search?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
}
