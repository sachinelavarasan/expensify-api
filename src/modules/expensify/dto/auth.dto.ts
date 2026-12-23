import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Min,
} from 'class-validator';

export class TransactionDto {
  @IsString()
  @IsNotEmpty()
  exp_ts_title!: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'Amount must be a valid number string' })
  exp_ts_amount!: string;

  @IsString()
  @IsNotEmpty()
  exp_tc_id!: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date must be in YYYY-MM-DD format' })
  exp_ts_date!: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^[0-2][0-9]:[0-5][0-9]$/, {
    message: 'Time must be in HH:MM format',
  })
  exp_ts_time!: string;

  @IsNumber()
  exp_tt_id!: number;

  @IsOptional()
  @IsString()
  exp_ts_note?: string | null;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  exp_ts_tags?: string[];

  @IsOptional()
  @IsString()
  exp_ts_attachment_url?: string | null;

  exp_ts_user_id: string;
  exp_st_id: boolean;
  exp_ts_bank_account_id: string;
}

export class CreateTransferDto {
  @IsString()
  @IsNotEmpty()
  exp_ts_title!: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'Amount must be a valid number string' })
  exp_ts_amount!: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date must be in YYYY-MM-DD format' })
  exp_ts_date!: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^[0-2][0-9]:[0-5][0-9]$/, {
    message: 'Time must be in HH:MM format',
  })
  exp_ts_time!: string;

  @IsOptional()
  @IsString()
  exp_ts_note?: string | null;

  @IsString()
  @IsNotEmpty()
  exp_ts_from_bank_account_id!: string;

  @IsString()
  @IsNotEmpty()
  exp_ts_to_bank_account_id!: string;

  exp_ts_user_id: string;
}

export class CreateBankAccountDto {
  exp_ba_name: string;
  exp_ba_balance: string;
  exp_ba_user_id: string;
  exp_ba_icon: string;
  exp_ba_is_primary?: boolean;
}

export class UpdateBankAccountDto {
  exp_ba_name?: string;
  exp_ba_balance?: number;
  exp_ba_icon?: string;
}

export class CreateStarredTransactionDto {
  exp_st_user_id: string;
  exp_st_transaction_id: string;
}
export class CreateBudgetDto {
  exp_bg_user_id: string;
  exp_bg_category_id: string;
  exp_bg_amount: number;
  exp_bg_date: string;
  exp_bg_rollover?: boolean;
}

export class UpdateBudgetDto {
  exp_bg_id: string;
  exp_bg_amount: number;
  exp_bg_rollover?: boolean;
}

export class CopyPreviousMonthBudgetsDto {
  exp_bg_date: string;
}

export class CreateRecurringTransactionDto {
  @IsString()
  @IsNotEmpty()
  exp_rt_title!: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'Amount must be a valid number string' })
  exp_rt_amount!: string;

  @IsOptional()
  @IsString()
  exp_rt_note?: string | null;

  @IsString()
  @IsNotEmpty()
  exp_rt_category_id!: string;

  @IsNumber()
  exp_rt_transaction_type_id!: number;

  @IsOptional()
  @IsString()
  exp_rt_bank_account_id?: string;

  @IsString()
  @IsNotEmpty()
  exp_rt_frequency!: 'daily' | 'weekly' | 'monthly' | 'yearly';

  @IsString()
  @IsNotEmpty()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date must be in YYYY-MM-DD format' })
  exp_rt_start_date!: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date must be in YYYY-MM-DD format' })
  exp_rt_end_date?: string | null;

  @IsOptional()
  @IsBoolean()
  exp_rt_reminder_enabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  exp_rt_reminder_days_before?: number;

  @IsOptional()
  @IsString()
  exp_rt_reminder_time?: string | null;

  @IsOptional()
  @IsIn(['recurring', 'reminder'])
  exp_rt_kind?: 'recurring' | 'reminder';

  exp_rt_user_id: string;
  exp_rt_next_due_date: string;
}

export class ImportRecurringTransactionsDto {
  recurringIds: string[];
}

export class UpdateRecurringTransactionDto {
  exp_rt_title?: string;
  exp_rt_amount?: string;
  exp_rt_note?: string | null;
  exp_rt_category_id?: string;
  exp_rt_transaction_type_id?: number;
  exp_rt_bank_account_id?: string;
  exp_rt_frequency?: 'daily' | 'weekly' | 'monthly' | 'yearly';
  exp_rt_start_date?: string;
  exp_rt_end_date?: string | null;
  exp_rt_next_due_date?: string;
  exp_rt_is_active?: boolean;
  exp_rt_reminder_enabled?: boolean;
  exp_rt_reminder_days_before?: number;
  exp_rt_reminder_time?: string | null;
  exp_rt_kind?: 'recurring' | 'reminder';
}

export class CreateDebtDto {
  @IsString()
  @IsNotEmpty()
  exp_dt_person_name!: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^(owed_to_me|owed_by_me)$/, {
    message: 'Direction must be owed_to_me or owed_by_me',
  })
  exp_dt_direction!: 'owed_to_me' | 'owed_by_me';

  @IsString()
  @IsNotEmpty()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'Amount must be a valid number string' })
  exp_dt_amount!: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date must be in YYYY-MM-DD format' })
  exp_dt_due_date?: string | null;

  @IsOptional()
  @IsString()
  exp_dt_note?: string | null;

  exp_dt_user_id: string;
}

export class UpdateDebtDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  exp_dt_person_name?: string;

  @IsOptional()
  @Matches(/^(owed_to_me|owed_by_me)$/, {
    message: 'Direction must be owed_to_me or owed_by_me',
  })
  exp_dt_direction?: 'owed_to_me' | 'owed_by_me';

  @IsOptional()
  @IsString()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'Amount must be a valid number string' })
  exp_dt_amount?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date must be in YYYY-MM-DD format' })
  exp_dt_due_date?: string | null;

  @IsOptional()
  @IsString()
  exp_dt_note?: string | null;
}

export class CreateRepaymentDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'Amount must be a valid number string' })
  exp_dr_amount!: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date must be in YYYY-MM-DD format' })
  exp_dr_date!: string;

  @IsOptional()
  @IsString()
  exp_dr_note?: string | null;
}

const AMOUNT_PATTERN = /^\d+(\.\d{1,2})?$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export class CreateGoalDto {
  @IsString()
  @IsNotEmpty()
  exp_gl_name!: string;

  @IsString()
  @Matches(AMOUNT_PATTERN, { message: 'Target amount must be a valid number string' })
  exp_gl_target_amount!: string;

  @IsOptional()
  @IsString()
  @Matches(DATE_PATTERN, { message: 'Date must be in YYYY-MM-DD format' })
  exp_gl_target_date?: string | null;

  @IsOptional()
  @IsString()
  exp_gl_icon?: string | null;

  @IsOptional()
  @IsString()
  exp_gl_color?: string | null;

  @IsOptional()
  @IsString()
  exp_gl_note?: string | null;

  // Set by the controller from the auth token, never from the body.
  exp_gl_user_id?: string;
}

export class UpdateGoalDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  exp_gl_name?: string;

  @IsOptional()
  @IsString()
  @Matches(AMOUNT_PATTERN, { message: 'Target amount must be a valid number string' })
  exp_gl_target_amount?: string;

  @IsOptional()
  @IsString()
  @Matches(DATE_PATTERN, { message: 'Date must be in YYYY-MM-DD format' })
  exp_gl_target_date?: string | null;

  @IsOptional()
  @IsString()
  exp_gl_icon?: string | null;

  @IsOptional()
  @IsString()
  exp_gl_color?: string | null;

  @IsOptional()
  @IsString()
  exp_gl_note?: string | null;
}

export class CreateGoalContributionDto {
  // Negative = withdrawal from the goal.
  @IsString()
  @Matches(/^-?\d+(\.\d{1,2})?$/, { message: 'Amount must be a valid number string' })
  exp_gc_amount!: string;

  @IsString()
  @Matches(DATE_PATTERN, { message: 'Date must be in YYYY-MM-DD format' })
  exp_gc_date!: string;

  @IsOptional()
  @IsString()
  exp_gc_account_id?: string | null;

  @IsOptional()
  @IsString()
  exp_gc_note?: string | null;
}

export class DeleteAccountDto {
  @IsString()
  @IsNotEmpty()
  password: string;
}
