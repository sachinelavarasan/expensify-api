import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';

import { DB } from '../database.constants';
import { Database } from '../types/Database';
import {
  expBankAccounts,
  expGoalContributions,
  expGoals,
  InsertExpensifyGoalContributions,
  InsertExpensifyGoals,
} from '../schemas/schema';
import {
  CreateGoalContributionDto,
  CreateGoalDto,
  UpdateGoalDto,
} from '../../modules/expensify/dto/auth.dto';

// Columns a client may change; anything else in the body is ignored so a
// request can't reassign ownership or timestamps.
const EDITABLE_GOAL_FIELDS = [
  'exp_gl_name',
  'exp_gl_target_amount',
  'exp_gl_target_date',
  'exp_gl_icon',
  'exp_gl_color',
  'exp_gl_note',
] as const;

function pickEditable(dto: UpdateGoalDto | CreateGoalDto) {
  const out: Partial<InsertExpensifyGoals> = {};
  for (const key of EDITABLE_GOAL_FIELDS) {
    if (dto[key] !== undefined) (out as Record<string, unknown>)[key] = dto[key];
  }
  return out;
}

@Injectable()
export class GoalsRepository {
  constructor(
    @Inject(DB)
    private readonly dbObject: Database,
  ) {}

  private async assertOwned(id: string, userId: string) {
    const goal = await this.dbObject.db.query.expGoals.findFirst({
      where: and(
        eq(expGoals.exp_gl_id, id),
        eq(expGoals.exp_gl_user_id, userId),
        isNull(expGoals.exp_gl_deleted_at),
      ),
    });
    if (!goal) {
      throw new NotFoundException(`Goal with ID ${id} not found`);
    }
    return goal;
  }

  async getAllForUser(userId: string) {
    const results = await this.dbObject.db.execute(sql`
      SELECT
        g.*,
        COALESCE(SUM(c.exp_gc_amount::numeric), 0) AS saved_amount,
        MIN(c.exp_gc_date) AS first_contribution_date,
        COUNT(c.exp_gc_id)::int AS contribution_count
      FROM exp_goals g
      LEFT JOIN exp_goal_contributions c ON c.exp_gc_goal_id = g.exp_gl_id
      WHERE g.exp_gl_user_id = ${userId} AND g.exp_gl_deleted_at IS NULL
      GROUP BY g.exp_gl_id
      ORDER BY g.exp_gl_created_at DESC
    `);

    return results.rows as unknown as (typeof expGoals.$inferSelect & {
      saved_amount: string;
      first_contribution_date: string | null;
      contribution_count: number;
    })[];
  }

  async getOne(id: string, userId: string) {
    const goal = await this.assertOwned(id, userId);

    const contributions = await this.dbObject.db
      .select({
        exp_gc_id: expGoalContributions.exp_gc_id,
        exp_gc_goal_id: expGoalContributions.exp_gc_goal_id,
        exp_gc_amount: expGoalContributions.exp_gc_amount,
        exp_gc_date: expGoalContributions.exp_gc_date,
        exp_gc_account_id: expGoalContributions.exp_gc_account_id,
        exp_gc_note: expGoalContributions.exp_gc_note,
        exp_gc_created_at: expGoalContributions.exp_gc_created_at,
        account_name: expBankAccounts.exp_ba_name,
      })
      .from(expGoalContributions)
      .leftJoin(
        expBankAccounts,
        eq(expBankAccounts.exp_ba_id, expGoalContributions.exp_gc_account_id),
      )
      .where(eq(expGoalContributions.exp_gc_goal_id, id))
      .orderBy(
        desc(expGoalContributions.exp_gc_date),
        desc(expGoalContributions.exp_gc_created_at),
      );

    const savedAmount = contributions.reduce((sum, c) => sum + (Number(c.exp_gc_amount) || 0), 0);

    return { ...goal, contributions, savedAmount };
  }

  async create(dto: CreateGoalDto, userId: string) {
    const data = { ...pickEditable(dto), exp_gl_user_id: userId } as InsertExpensifyGoals;
    const [goal] = await this.dbObject.db.insert(expGoals).values(data).returning();
    return goal;
  }

  async update(dto: UpdateGoalDto, id: string, userId: string) {
    await this.assertOwned(id, userId);
    const data = pickEditable(dto);
    if (Object.keys(data).length === 0) return { message: 'Nothing to update' };
    await this.dbObject.db.update(expGoals).set(data).where(eq(expGoals.exp_gl_id, id));
    return { message: 'Goal updated' };
  }

  async softDelete(id: string, userId: string) {
    await this.assertOwned(id, userId);
    await this.dbObject.db
      .update(expGoals)
      .set({ exp_gl_deleted_at: sql`now()` })
      .where(eq(expGoals.exp_gl_id, id));
    return { message: 'Goal removed' };
  }

  async addContribution(goalId: string, userId: string, dto: CreateGoalContributionDto) {
    await this.assertOwned(goalId, userId);

    if (Number(dto.exp_gc_amount) === 0) {
      throw new BadRequestException('Amount must not be zero');
    }

    // The account, if given, must belong to the same user.
    if (dto.exp_gc_account_id) {
      const account = await this.dbObject.db.query.expBankAccounts.findFirst({
        where: and(
          eq(expBankAccounts.exp_ba_id, dto.exp_gc_account_id),
          eq(expBankAccounts.exp_ba_user_id, userId),
        ),
      });
      if (!account) throw new BadRequestException('Account not found');
    }

    const data: InsertExpensifyGoalContributions = {
      exp_gc_goal_id: goalId,
      exp_gc_amount: dto.exp_gc_amount,
      exp_gc_date: dto.exp_gc_date,
      exp_gc_account_id: dto.exp_gc_account_id || null,
      exp_gc_note: dto.exp_gc_note ?? null,
    };
    const [contribution] = await this.dbObject.db
      .insert(expGoalContributions)
      .values(data)
      .returning();
    return contribution;
  }

  async deleteContribution(contributionId: string, goalId: string, userId: string) {
    await this.assertOwned(goalId, userId);
    await this.dbObject.db
      .delete(expGoalContributions)
      .where(
        and(
          eq(expGoalContributions.exp_gc_id, contributionId),
          eq(expGoalContributions.exp_gc_goal_id, goalId),
        ),
      );
    return { message: 'Contribution removed' };
  }
}
