'use client';

import type { TransactionTotals as Totals, TransactionType } from '@expense/shared';
import { useFormatters } from '@/components/common/money';
import { useLanguage } from '@/lib/i18n/language-provider';
import { cn } from '@/lib/utils';

function Stat({
  label,
  count,
  value,
  className,
}: {
  label: string;
  count?: number;
  value: string;
  className?: string;
}) {
  const { t: tr } = useLanguage();
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">
        {label}
        {count !== undefined && (
          <span className="ml-1">
            ({tr(count === 1 ? '{count} transaction' : '{count} transactions', { count })})
          </span>
        )}
      </dt>
      <dd className={cn('truncate text-base font-semibold tabular', className)}>{value}</dd>
    </div>
  );
}

/**
 * Totals for every transaction matching the current filters (all pages, not only the one
 * shown). With a type filter only that side is shown, since the other is always zero.
 */
export function TransactionTotals({
  totals,
  type,
  filtered,
}: {
  totals: Totals;
  type?: TransactionType;
  filtered: boolean;
}) {
  const { t: tr } = useLanguage();
  const { money } = useFormatters();
  const net = Number(totals.net);

  return (
    <section
      aria-label={tr('Totals')}
      className="flex flex-col gap-3 border-t bg-muted/30 px-5 py-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="text-sm font-medium">
        {filtered ? tr('Total for these filters') : tr('Total for all transactions')}
      </p>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-2 sm:flex sm:gap-x-8 sm:text-right">
        {type !== 'EXPENSE' && (
          <Stat
            label={tr('Income')}
            count={totals.incomeCount}
            value={`+${money(totals.income)}`}
            className="text-emerald-700 dark:text-emerald-400"
          />
        )}
        {type !== 'INCOME' && (
          <Stat
            label={tr('Expenses')}
            count={totals.expenseCount}
            value={`−${money(totals.expenses)}`}
          />
        )}
        {!type && (
          <Stat
            label={tr('Net')}
            value={money(totals.net, { signed: true })}
            className={cn('col-span-2 sm:col-span-1', net < 0 && 'text-destructive')}
          />
        )}
      </dl>
    </section>
  );
}
