import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[A-Za-z0-9_.:-]{1,64}$/;
/** Upper bound against typos and overflow, in minor units (₹ 99,99,99,999.99). */
const MAX_AMOUNT_MINOR = 999_999_999_99;

export const TXN_PAGE_MAX = 100;
export type TxnSort = 'newest' | 'oldest' | 'high' | 'low';

/** GET /v2/web/transactions: one page of the ledger, filtered on the server. */
export class TxnListQueryDto {
  @IsOptional()
  @Matches(DAY)
  from?: string;

  @IsOptional()
  @Matches(DAY)
  to?: string;

  /** 1 expense, 2 income, 3 transfer legs. */
  @IsOptional()
  @Type(() => Number)
  @IsIn([1, 2, 3])
  type?: number;

  @IsOptional()
  @Matches(ID)
  category?: string;

  @IsOptional()
  @Matches(ID)
  account?: string;

  @IsOptional()
  @IsIn(['1'])
  starred?: string;

  /** '1' lists the trash (deleted_at set) instead of live entries. */
  @IsOptional()
  @IsIn(['1'])
  trashed?: string;

  /** Both legs of one transfer. */
  @IsOptional()
  @Matches(ID)
  group?: string;

  /** Exact name, ignoring case (Quick add reuses the last entry's category). */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  /** Matches title, note, tags, or an exact amount ("250", "₹1,200.50"). */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  /**
   * Category ids whose name matches `q`, worked out by the browser: default
   * categories nobody edited exist only on devices, not on the server.
   */
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  qcat?: string;

  @IsOptional()
  @IsIn(['newest', 'oldest', 'high', 'low'])
  sort?: TxnSort;

  /** Opaque, from the previous page's nextCursor. */
  @IsOptional()
  @IsString()
  @MaxLength(400)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(TXN_PAGE_MAX)
  limit?: number;
}

/** POST /v2/web/transactions (income or expense; transfers have their own route). */
export class TxnCreateDto {
  @IsString()
  @MaxLength(200)
  title!: string;

  @IsInt()
  @Min(1)
  @Max(MAX_AMOUNT_MINOR)
  amount_minor!: number;

  @IsIn([1, 2])
  transaction_type!: 1 | 2;

  @Matches(ID)
  category_id!: string;

  @IsOptional()
  @Matches(ID)
  account_id?: string | null;

  @Matches(DAY)
  date!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  tags?: string[];
}

/** PATCH /v2/web/transactions/:id: only the fields sent change. */
export class TxnUpdateDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_AMOUNT_MINOR)
  amount_minor?: number;

  @IsOptional()
  @IsIn([1, 2])
  transaction_type?: 1 | 2;

  @IsOptional()
  @Matches(ID)
  category_id?: string;

  @IsOptional()
  @Matches(ID)
  account_id?: string | null;

  @IsOptional()
  @Matches(DAY)
  date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  tags?: string[];
}

/** POST /v2/web/transfers: two linked legs, like the phone's createTransfer. */
export class TransferCreateDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsInt()
  @Min(1)
  @Max(MAX_AMOUNT_MINOR)
  amount_minor!: number;

  @Matches(ID)
  from_account_id!: string;

  @Matches(ID)
  to_account_id!: string;

  @Matches(DAY)
  date!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string | null;
}

/** Trash / restore / delete forever: a transfer's other leg is included automatically. */
export class TxnIdsDto {
  @IsArray()
  @ArrayMaxSize(500)
  @Matches(ID, { each: true })
  ids!: string[];
}

/** POST /v2/web/rows: changed rows of any table, merged over the stored ones. */
export class RowChangeDto {
  @IsString()
  @MaxLength(48)
  table!: string;

  /** Needs `id`; only the fields sent change. */
  @IsObject()
  row!: Record<string, unknown>;
}

export class RowsSaveDto {
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => RowChangeDto)
  changes!: RowChangeDto[];
}

/** POST /v2/web/categories/:id/delete: where its entries move. */
export class CategoryDeleteDto {
  @Matches(ID)
  target!: string;

  /** The category as the app shows it: stored as-is if it was a default never saved before. */
  @IsOptional()
  @IsObject()
  category?: Record<string, unknown>;
}
