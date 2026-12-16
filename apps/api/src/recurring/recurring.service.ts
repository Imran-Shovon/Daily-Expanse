import type {
  PendingRecurringExecution as PendingDto,
  RecurringExecution as RecurringExecutionDto,
  RecurringTransaction as RecurringDto,
  Transaction as TransactionDto,
} from '@expense/shared';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Category, Prisma, RecurringExecution, RecurringTransaction } from '@prisma/client';
import { CategoriesService } from '../categories/categories.service';
import {
  dueOccurrences,
  firstOccurrenceOnOrAfter,
  nextOccurrenceAfter,
  Schedule,
} from '../common/finance/recurrence';
import { toMoney } from '../common/finance/money';
import { toCategorySummary, toTransactionDto } from '../common/mappers';
import {
  addDays,
  fromDbDate,
  maxDate,
  minDate,
  PlainDate,
  toDbDate,
  todayInTimeZone,
} from '../common/utils/plain-date';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import { ApproveExecutionDto, CreateRecurringDto, UpdateRecurringDto } from './dto/recurring.dto';

/** Upper bound on occurrences queued for one schedule in a single pass. */
const MAX_OCCURRENCES_PER_RUN = 500;

const ALREADY_HANDLED = 'This occurrence has already been approved or skipped';

const WITH_COUNTS = {
  category: true,
  executions: { where: { status: 'PENDING' }, select: { id: true } },
  _count: { select: { executions: { where: { status: 'APPROVED' } } } },
} satisfies Prisma.RecurringTransactionInclude;

type RecurringWithRelations = Prisma.RecurringTransactionGetPayload<{
  include: typeof WITH_COUNTS;
}>;

type ExecutionWithSchedule = RecurringExecution & {
  recurringTransaction: RecurringTransaction & { category: Category };
};

function scheduleOf(rt: RecurringTransaction): Schedule {
  return {
    frequency: rt.frequency,
    interval: rt.interval,
    startDate: fromDbDate(rt.startDate),
    endDate: rt.endDate ? fromDbDate(rt.endDate) : null,
  };
}

@Injectable()
export class RecurringService {
  private readonly logger = new Logger(RecurringService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly categories: CategoriesService,
    private readonly users: UsersService,
  ) {}

  async list(userId: string): Promise<RecurringDto[]> {
    const rows = await this.prisma.recurringTransaction.findMany({
      where: { userId },
      include: WITH_COUNTS,
      orderBy: [
        { isActive: 'desc' },
        { nextRunDate: { sort: 'asc', nulls: 'last' } },
        { title: 'asc' },
      ],
    });
    return rows.map((r) => this.toDto(r));
  }

  async findOne(userId: string, id: string): Promise<RecurringDto> {
    return this.toDto(await this.findOwned(userId, id));
  }

  async executions(userId: string, id: string): Promise<RecurringExecutionDto[]> {
    await this.findOwned(userId, id);
    const rows = await this.prisma.recurringExecution.findMany({
      where: { recurringTransactionId: id },
      orderBy: { scheduledDate: 'desc' },
      take: 100,
    });
    return rows.map((e) => ({
      id: e.id,
      scheduledDate: fromDbDate(e.scheduledDate),
      status: e.status,
      transactionId: e.transactionId,
      decidedAt: e.decidedAt?.toISOString() ?? null,
      createdAt: e.createdAt.toISOString(),
    }));
  }

  /** Every occurrence across the user's schedules that is waiting for approval, oldest first. */
  async pending(userId: string): Promise<PendingDto[]> {
    // Catch up first so the list is current even where no background scheduler runs.
    await this.processDueForUser(userId);
    const rows = await this.prisma.recurringExecution.findMany({
      where: { status: 'PENDING', recurringTransaction: { userId } },
      include: { recurringTransaction: { include: { category: true } } },
      orderBy: [{ scheduledDate: 'asc' }, { createdAt: 'asc' }],
      take: 500,
    });
    return rows.map((e) => this.toPendingDto(e));
  }

  /**
   * Turns a pending occurrence into a real transaction. The amount and date default to the
   * schedule's amount and the scheduled date, but can be adjusted (e.g. a bill that varies).
   */
  async approve(
    userId: string,
    executionId: string,
    dto: ApproveExecutionDto = {},
  ): Promise<TransactionDto> {
    const execution = await this.findOwnedExecution(userId, executionId);
    if (execution.status !== 'PENDING') throw new ConflictException(ALREADY_HANDLED);
    const rt = execution.recurringTransaction;

    const transaction = await this.prisma.$transaction(async (tx) => {
      // Claim the occurrence first so a double click or a second tab cannot approve it twice.
      const claimed = await tx.recurringExecution.updateMany({
        where: { id: execution.id, status: 'PENDING' },
        data: { status: 'APPROVED', decidedAt: new Date() },
      });
      if (claimed.count === 0) throw new ConflictException(ALREADY_HANDLED);

      const created = await tx.transaction.create({
        data: {
          userId,
          categoryId: rt.categoryId,
          title: rt.title,
          amount: dto.amount !== undefined ? new Prisma.Decimal(dto.amount) : rt.amount,
          type: rt.type,
          date: dto.date ? toDbDate(dto.date) : execution.scheduledDate,
          paymentMethod: rt.paymentMethod,
          notes: rt.notes,
          tags: rt.tags,
          recurringTransactionId: rt.id,
        },
        include: { category: true },
      });
      await tx.recurringExecution.update({
        where: { id: execution.id },
        data: { transactionId: created.id },
      });
      return created;
    });
    return toTransactionDto(transaction);
  }

  /** Dismisses a pending occurrence: no transaction is created and it is not queued again. */
  async skip(userId: string, executionId: string): Promise<void> {
    await this.findOwnedExecution(userId, executionId);
    const { count } = await this.prisma.recurringExecution.updateMany({
      where: { id: executionId, status: 'PENDING' },
      data: { status: 'SKIPPED', decidedAt: new Date() },
    });
    if (count === 0) throw new ConflictException(ALREADY_HANDLED);
  }

  /** Approves every pending occurrence (optionally of one schedule) exactly as scheduled. */
  async approveAll(userId: string, recurringTransactionId?: string): Promise<{ approved: number }> {
    const rows = await this.prisma.recurringExecution.findMany({
      where: {
        status: 'PENDING',
        recurringTransaction: {
          userId,
          ...(recurringTransactionId ? { id: recurringTransactionId } : {}),
        },
      },
      select: { id: true },
      orderBy: { scheduledDate: 'asc' },
    });
    let approved = 0;
    for (const { id } of rows) {
      try {
        await this.approve(userId, id);
        approved++;
      } catch (error) {
        // Approved or skipped concurrently elsewhere: nothing to do.
        if (!(error instanceof ConflictException)) throw error;
      }
    }
    return { approved };
  }

  async create(userId: string, dto: CreateRecurringDto): Promise<RecurringDto> {
    await this.categories.assertUsable(userId, dto.categoryId, dto.type);
    if (dto.endDate && dto.endDate < dto.startDate) {
      throw new BadRequestException('End date must be on or after the start date');
    }

    const created = await this.prisma.recurringTransaction.create({
      data: {
        userId,
        title: dto.title,
        amount: new Prisma.Decimal(dto.amount),
        type: dto.type,
        categoryId: dto.categoryId,
        paymentMethod: dto.paymentMethod ?? 'CASH',
        notes: dto.notes || null,
        tags: dto.tags ?? [],
        frequency: dto.frequency,
        interval: dto.interval ?? 1,
        startDate: toDbDate(dto.startDate),
        endDate: dto.endDate ? toDbDate(dto.endDate) : null,
        nextRunDate: toDbDate(dto.startDate),
      },
    });

    // Queue anything already due (start date today or in the past) for approval straight away.
    const { today } = await this.users.today(userId);
    await this.processSchedule(created.id, today);
    return this.findOne(userId, created.id);
  }

  async update(userId: string, id: string, dto: UpdateRecurringDto): Promise<RecurringDto> {
    const existing = await this.findOwned(userId, id);
    const type = dto.type ?? existing.type;
    const categoryId = dto.categoryId ?? existing.categoryId;
    if (dto.type !== undefined || dto.categoryId !== undefined) {
      await this.categories.assertUsable(userId, categoryId, type);
    }

    const schedule: Schedule = {
      frequency: dto.frequency ?? existing.frequency,
      interval: dto.interval ?? existing.interval,
      startDate: dto.startDate ?? fromDbDate(existing.startDate),
      endDate: dto.endDate === undefined ? scheduleOf(existing).endDate : dto.endDate,
    };
    if (schedule.endDate && schedule.endDate < schedule.startDate) {
      throw new BadRequestException('End date must be on or after the start date');
    }

    const { today } = await this.users.today(userId);
    const isActive = dto.isActive ?? existing.isActive;
    const scheduleChanged =
      dto.frequency !== undefined ||
      dto.interval !== undefined ||
      dto.startDate !== undefined ||
      dto.endDate !== undefined;
    const resuming = dto.isActive === true && !existing.isActive;

    let nextRunDate = existing.nextRunDate ? fromDbDate(existing.nextRunDate) : null;
    if (scheduleChanged || resuming) {
      // Never re-queue dates already covered, and skip occurrences missed while paused.
      const lastRun = existing.lastRunDate ? addDays(fromDbDate(existing.lastRunDate), 1) : null;
      let from = lastRun ? maxDate(schedule.startDate, lastRun) : schedule.startDate;
      if (resuming) from = maxDate(from, today);
      nextRunDate = firstOccurrenceOnOrAfter(schedule, from);
    }

    await this.prisma.recurringTransaction.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title } : {}),
        ...(dto.amount !== undefined ? { amount: new Prisma.Decimal(dto.amount) } : {}),
        ...(dto.paymentMethod !== undefined ? { paymentMethod: dto.paymentMethod } : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes || null } : {}),
        ...(dto.tags !== undefined ? { tags: dto.tags } : {}),
        type,
        categoryId,
        frequency: schedule.frequency,
        interval: schedule.interval,
        startDate: toDbDate(schedule.startDate),
        endDate: schedule.endDate ? toDbDate(schedule.endDate) : null,
        nextRunDate: nextRunDate ? toDbDate(nextRunDate) : null,
        isActive,
      },
    });

    if (isActive) await this.processSchedule(id, today);
    return this.findOne(userId, id);
  }

  pause(userId: string, id: string): Promise<RecurringDto> {
    return this.update(userId, id, { isActive: false });
  }

  resume(userId: string, id: string): Promise<RecurringDto> {
    return this.update(userId, id, { isActive: true });
  }

  /**
   * Deletes the schedule. Transactions it already created are kept; occurrences still waiting
   * for approval are discarded.
   */
  async remove(userId: string, id: string): Promise<void> {
    const { count } = await this.prisma.recurringTransaction.deleteMany({ where: { id, userId } });
    if (count === 0) throw new NotFoundException('Recurring transaction not found');
  }

  /** Queues all of one user's due occurrences for approval now. */
  async processDueForUser(userId: string): Promise<{ queued: number }> {
    const { today } = await this.users.today(userId);
    const due = await this.prisma.recurringTransaction.findMany({
      where: { userId, isActive: true, nextRunDate: { lte: toDbDate(today) } },
      select: { id: true },
    });
    let queued = 0;
    for (const { id } of due) queued += await this.processSchedule(id, today);
    return { queued };
  }

  /**
   * Scheduler entry point. Selects candidates whose next run is due in the earliest-ahead
   * time zone, then checks each against its owner's local "today".
   */
  async processAllDue(now: Date = new Date()): Promise<{ schedules: number; queued: number }> {
    const horizon = addDays(todayInTimeZone('UTC', now), 1);
    const due = await this.prisma.recurringTransaction.findMany({
      where: { isActive: true, nextRunDate: { lte: toDbDate(horizon) } },
      select: { id: true, user: { select: { timezone: true } } },
    });
    let queued = 0;
    for (const item of due) {
      try {
        queued += await this.processSchedule(item.id, todayInTimeZone(item.user.timezone, now));
      } catch (error) {
        this.logger.error(
          `Failed to process recurring transaction ${item.id}`,
          (error as Error).stack,
        );
      }
    }
    return { schedules: due.length, queued };
  }

  /**
   * Queues every occurrence from nextRunDate up to `today` (inclusive) as a PENDING execution.
   * No transaction is created here: one appears only when the user approves the occurrence,
   * so pending occurrences never affect transactions, the dashboard, budgets or reports.
   *
   * Idempotency: (recurringTransactionId, scheduledDate) is unique and inserts skip
   * duplicates, so concurrent or repeated runs never queue an occurrence twice, and one the
   * user already approved or skipped is never queued again.
   */
  async processSchedule(id: string, today: PlainDate): Promise<number> {
    const rt = await this.prisma.recurringTransaction.findUnique({ where: { id } });
    if (!rt || !rt.isActive || !rt.nextRunDate) return 0;

    const schedule = scheduleOf(rt);
    const from = fromDbDate(rt.nextRunDate);
    const until = schedule.endDate ? minDate(today, schedule.endDate) : today;
    const dates = dueOccurrences(schedule, from, until, MAX_OCCURRENCES_PER_RUN);
    if (dates.length === 0) return 0;

    const { count: queued } = await this.prisma.recurringExecution.createMany({
      data: dates.map((date) => ({
        recurringTransactionId: rt.id,
        scheduledDate: toDbDate(date),
        status: 'PENDING' as const,
      })),
      skipDuplicates: true,
    });

    const last = dates[dates.length - 1];
    const next = nextOccurrenceAfter(schedule, last);
    // Only advance if nobody else moved the pointer in the meantime.
    await this.prisma.recurringTransaction.updateMany({
      where: { id: rt.id, nextRunDate: rt.nextRunDate },
      data: { lastRunDate: toDbDate(last), nextRunDate: next ? toDbDate(next) : null },
    });
    if (queued > 0) this.logger.log(`Queued ${queued} occurrence(s) for approval on ${rt.id}`);
    return queued;
  }

  private async findOwned(userId: string, id: string): Promise<RecurringWithRelations> {
    const rt = await this.prisma.recurringTransaction.findFirst({
      where: { id, userId },
      include: WITH_COUNTS,
    });
    if (!rt) throw new NotFoundException('Recurring transaction not found');
    return rt;
  }

  private async findOwnedExecution(userId: string, id: string): Promise<ExecutionWithSchedule> {
    const execution = await this.prisma.recurringExecution.findFirst({
      where: { id, recurringTransaction: { userId } },
      include: { recurringTransaction: { include: { category: true } } },
    });
    if (!execution) throw new NotFoundException('Occurrence not found');
    return execution;
  }

  private toPendingDto(e: ExecutionWithSchedule): PendingDto {
    const rt = e.recurringTransaction;
    return {
      id: e.id,
      scheduledDate: fromDbDate(e.scheduledDate),
      createdAt: e.createdAt.toISOString(),
      recurringTransactionId: rt.id,
      title: rt.title,
      amount: toMoney(rt.amount),
      type: rt.type,
      paymentMethod: rt.paymentMethod,
      category: toCategorySummary(rt.category),
    };
  }

  private toDto(rt: RecurringWithRelations): RecurringDto {
    return {
      id: rt.id,
      title: rt.title,
      amount: toMoney(rt.amount),
      type: rt.type,
      paymentMethod: rt.paymentMethod,
      notes: rt.notes,
      tags: rt.tags,
      frequency: rt.frequency,
      interval: rt.interval,
      startDate: fromDbDate(rt.startDate),
      endDate: rt.endDate ? fromDbDate(rt.endDate) : null,
      nextRunDate: rt.nextRunDate ? fromDbDate(rt.nextRunDate) : null,
      lastRunDate: rt.lastRunDate ? fromDbDate(rt.lastRunDate) : null,
      isActive: rt.isActive,
      category: toCategorySummary(rt.category),
      executionCount: rt._count.executions,
      pendingCount: rt.executions.length,
      createdAt: rt.createdAt.toISOString(),
      updatedAt: rt.updatedAt.toISOString(),
    };
  }
}
