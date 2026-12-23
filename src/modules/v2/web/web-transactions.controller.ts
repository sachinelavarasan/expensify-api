import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { WebClientGuard } from '../link/web-client.guard';
import { JwtUserGuard } from '../sync/jwt-user.guard';
import {
  CategoryDeleteDto,
  RowsSaveDto,
  TransferCreateDto,
  TxnCreateDto,
  TxnIdsDto,
  TxnListQueryDto,
  TxnUpdateDto,
} from './web-transactions.dto';
import { WebDataService } from './web-data.service';
import { WebReportsService } from './web-reports.service';
import { WebTransactionsService } from './web-transactions.service';

type AuthedRequest = {
  user: { exp_us_id: string };
  sessionKind?: 'app' | 'web';
  sessionId?: string;
};

/**
 * The web app's transactions, as a plain API (no client-side sync). Called
 * only by the Next.js server (WebClientGuard), with a web session's token.
 */
@ApiTags('KanakkuKit web')
@ApiBearerAuth('access-token')
@UseGuards(WebClientGuard, JwtUserGuard)
@Controller('v2/web')
export class WebTransactionsController {
  constructor(
    private readonly txns: WebTransactionsService,
    private readonly reports: WebReportsService,
    private readonly data: WebDataService,
  ) {}

  /** The user, and who made the change (shows as updated_by, like a device id). */
  private web(req: AuthedRequest) {
    if (req.sessionKind !== 'web') throw new ForbiddenException('Web sessions only');
    return { userId: req.user.exp_us_id, by: `web:${req.sessionId ?? ''}`.slice(0, 64) };
  }

  @ApiOperation({ summary: 'One page of transactions, filtered and sorted on the server' })
  @Throttle({ default: { limit: 240, ttl: 60000 } })
  @Get('transactions')
  list(@Req() req: AuthedRequest, @Query() query: TxnListQueryDto) {
    return this.txns.list(this.web(req).userId, query);
  }

  @ApiOperation({
    summary: 'Accounts, categories, budgets, goals, debts, recurring, ... and counts',
  })
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Get('data')
  load(@Req() req: AuthedRequest) {
    return this.data.load(this.web(req).userId);
  }

  @ApiOperation({ summary: 'Save changed rows (merged over the stored ones)' })
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @HttpCode(200)
  @Post('rows')
  save(@Req() req: AuthedRequest, @Body() dto: RowsSaveDto) {
    const { userId, by } = this.web(req);
    return this.data.save(userId, by, dto.changes);
  }

  @ApiOperation({ summary: 'Delete a category, moving its entries to another' })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @HttpCode(200)
  @Post('categories/:id/delete')
  deleteCategory(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() dto: CategoryDeleteDto,
  ) {
    const { userId, by } = this.web(req);
    return this.data.deleteCategory(userId, by, id, dto.target, dto.category);
  }

  @ApiOperation({ summary: 'One account: 6 months of income / expense, this month in and out' })
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Get('accounts/:id/activity')
  accountActivity(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Query('month') month: string,
  ) {
    return this.data.accountActivity(this.web(req).userId, id, month);
  }

  @ApiOperation({ summary: 'Home: month totals, budgets spend, balances, cash flow, recent' })
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Get('summary')
  summary(
    @Req() req: AuthedRequest,
    @Query('month') month?: string,
    @Query('periods') periods?: string,
  ) {
    return this.reports.summary(this.web(req).userId, month, periods);
  }

  @ApiOperation({ summary: 'Stats for a range of months (up to 36)' })
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Get('stats')
  stats(@Req() req: AuthedRequest, @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.stats(this.web(req).userId, from, to);
  }

  @ApiOperation({ summary: 'Add an income or expense' })
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Post('transactions')
  create(@Req() req: AuthedRequest, @Body() dto: TxnCreateDto) {
    const { userId, by } = this.web(req);
    return this.txns.create(userId, by, dto);
  }

  @ApiOperation({ summary: 'Change an income or expense (transfers can’t be edited)' })
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Patch('transactions/:id')
  update(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: TxnUpdateDto) {
    const { userId, by } = this.web(req);
    return this.txns.update(userId, by, id, dto);
  }

  @ApiOperation({ summary: 'Add a transfer between two accounts (two linked legs)' })
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Post('transfers')
  transfer(@Req() req: AuthedRequest, @Body() dto: TransferCreateDto) {
    const { userId, by } = this.web(req);
    return this.txns.createTransfer(userId, by, dto);
  }

  @ApiOperation({ summary: 'Move to Trash (restorable for 30 days)' })
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @HttpCode(200)
  @Post('transactions/trash')
  trash(@Req() req: AuthedRequest, @Body() dto: TxnIdsDto) {
    const { userId, by } = this.web(req);
    return this.txns.setDeleted(userId, by, dto.ids, 'trash');
  }

  @ApiOperation({ summary: 'Restore from Trash' })
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @HttpCode(200)
  @Post('transactions/restore')
  restore(@Req() req: AuthedRequest, @Body() dto: TxnIdsDto) {
    const { userId, by } = this.web(req);
    return this.txns.setDeleted(userId, by, dto.ids, 'restore');
  }

  @ApiOperation({ summary: 'Delete for good' })
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @HttpCode(200)
  @Post('transactions/delete')
  remove(@Req() req: AuthedRequest, @Body() dto: TxnIdsDto) {
    const { userId, by } = this.web(req);
    return this.txns.setDeleted(userId, by, dto.ids, 'delete');
  }
}
