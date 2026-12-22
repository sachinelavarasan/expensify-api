import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { KK_TABLE_NAMES, KkTable } from '../../../kk-database/tables';

/** The app's SYNCED_TABLES (lib/db/schema.ts). Anything else is rejected. */
export const SYNC_TABLES = KK_TABLE_NAMES;
export type SyncTable = KkTable;

export const MAX_PUSH_ROWS = 500;
export const MAX_PULL_ROWS = 1000;

export class SyncChangeDto {
  @IsIn(SYNC_TABLES as readonly string[])
  table!: SyncTable;

  /** The full row as the app stores it: needs `id` and `updated_at` (checked in the service). */
  @IsObject()
  row!: Record<string, unknown>;
}

export class SyncPushDto {
  @IsArray()
  @ArrayMaxSize(MAX_PUSH_ROWS)
  @ValidateNested({ each: true })
  @Type(() => SyncChangeDto)
  changes!: SyncChangeDto[];
}

export class SyncPullQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  after?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PULL_ROWS)
  limit?: number;
}

export class GoogleSignInDto {
  @IsString()
  @MaxLength(4096)
  idToken!: string;
}

export class DeleteAccountV2Dto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  password?: string;
}
