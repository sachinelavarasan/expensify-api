import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

// Size limits keep a single request from becoming an expensive prompt.

export class RegisterDeviceDto {
  @IsString()
  @Matches(/^[A-Za-z0-9-]{8,64}$/)
  installId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  pushToken!: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  platform?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  appVersion?: string;
}

class CategoryRefDto {
  @IsString()
  @MaxLength(64)
  id!: string;

  @IsOptional()
  @IsInt()
  @IsIn([1, 2, 3])
  type?: number;

  @IsString()
  @MaxLength(60)
  label!: string;
}

class AccountRefDto {
  @IsString()
  @MaxLength(64)
  id!: string;

  @IsString()
  @MaxLength(60)
  name!: string;
}

export class ParseTransactionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  text!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  today!: string;

  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CategoryRefDto)
  categories!: CategoryRefDto[];

  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => AccountRefDto)
  accounts!: AccountRefDto[];
}

export class SuggestCategoryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  title!: string;

  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CategoryRefDto)
  candidates!: CategoryRefDto[];
}

export class MonthlySummaryDto {
  @IsObject()
  snapshot!: Record<string, unknown>;
}

export class CleanMerchantsDto {
  @IsArray()
  @ArrayMaxSize(40)
  @IsString({ each: true })
  @MaxLength(120, { each: true })
  descriptions!: string[];
}

export class BroadcastDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  title!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(240)
  body!: string;
}
