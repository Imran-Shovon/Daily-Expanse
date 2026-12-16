'use client';

import type { PendingRecurringExecution } from '@expense/shared';
import { ArrowRight, BellRing, Check, CheckCheck, Loader2, Pencil, X } from 'lucide-react';
import Link from 'next/link';
import * as React from 'react';
import { CategoryIcon } from '@/components/common/category-icon';
import { FieldError } from '@/components/common/field-error';
import { FormattedDate } from '@/components/common/formatted-date';
import { Money } from '@/components/common/money';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  useApproveAllOccurrences,
  useApproveOccurrence,
  usePendingRecurring,
  useSkipOccurrence,
} from '@/lib/api/hooks';
import { useUser } from '@/lib/auth/auth-provider';
import { isValidAmount } from '@/lib/format';
import { useLanguage } from '@/lib/i18n/language-provider';

/** Lets the user correct the amount or date (e.g. a bill that varies) before approving. */
function AdjustDialog({
  item,
  onOpenChange,
}: {
  item: PendingRecurringExecution | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { t: tr } = useLanguage();
  return (
    <Dialog open={item !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{tr('Adjust and approve')}</DialogTitle>
          <DialogDescription>
            {item?.title} · {tr('Only this occurrence changes; the schedule stays the same.')}
          </DialogDescription>
        </DialogHeader>
        {/* Keyed so the fields start from each occurrence's own values. */}
        {item && <AdjustForm key={item.id} item={item} onDone={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

function AdjustForm({ item, onDone }: { item: PendingRecurringExecution; onDone: () => void }) {
  const { t: tr } = useLanguage();
  const user = useUser();
  const approve = useApproveOccurrence();
  const [amount, setAmount] = React.useState(item.amount);
  const [date, setDate] = React.useState(item.scheduledDate);
  const [error, setError] = React.useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!isValidAmount(amount.trim())) {
      setError('Enter a positive amount with up to 2 decimal places');
      return;
    }
    try {
      await approve.mutateAsync({ id: item.id, input: { amount: amount.trim(), date } });
      onDone();
    } catch {
      // The mutation hook already shows an error toast; keep the dialog open to retry.
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="approve-amount">
            {tr('Amount (')}
            {user.currency})
          </Label>
          <Input
            id="approve-amount"
            inputMode="decimal"
            className="tabular"
            value={amount}
            aria-invalid={!!error}
            onChange={(e) => {
              setAmount(e.target.value);
              setError(null);
            }}
          />
          <FieldError message={error ?? undefined} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="approve-date">{tr('Date')}</Label>
          <Input
            id="approve-date"
            type="date"
            value={date}
            required
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
      </div>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          {tr('Cancel')}
        </Button>
        <Button type="submit" disabled={approve.isPending || !date}>
          {approve.isPending ? <Loader2 className="animate-spin" /> : <Check />}
          {tr('Approve')}
        </Button>
      </div>
    </form>
  );
}

function PendingRow({ item, onAdjust }: { item: PendingRecurringExecution; onAdjust: () => void }) {
  const { t: tr } = useLanguage();
  const approve = useApproveOccurrence();
  const skip = useSkipOccurrence();
  const busy = approve.isPending || skip.isPending;

  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-5 py-3 sm:flex sm:gap-x-4">
      <CategoryIcon icon={item.category.icon} color={item.category.color} />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{item.title}</p>
        <p className="text-xs text-muted-foreground">
          {tr('Due')} <FormattedDate date={item.scheduledDate} /> · {item.category.name}
        </p>
      </div>
      <Money amount={item.amount} type={item.type} className="whitespace-nowrap" />
      <div className="col-span-full flex justify-end gap-1.5 sm:col-auto">
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => skip.mutate(item.id)}
          aria-label={tr('Skip {v0}', { v0: item.title })}
        >
          {skip.isPending ? <Loader2 className="animate-spin" /> : <X />}
          {tr('Skip')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={onAdjust}
          aria-label={tr('Adjust and approve {v0}', { v0: item.title })}
        >
          <Pencil />
          <span className="sr-only sm:not-sr-only">{tr('Adjust')}</span>
        </Button>
        <Button
          size="sm"
          disabled={busy}
          onClick={() => approve.mutate({ id: item.id })}
          aria-label={tr('Approve {v0}', { v0: item.title })}
        >
          {approve.isPending ? <Loader2 className="animate-spin" /> : <Check />}
          {tr('Approve')}
        </Button>
      </div>
    </li>
  );
}

/** Compact reminder for other pages (e.g. the dashboard); links to the approval list. */
export function PendingApprovalsBanner() {
  const { t: tr } = useLanguage();
  const query = usePendingRecurring();
  const count = query.data?.length ?? 0;
  if (count === 0) return null;

  return (
    <Link
      href="/recurring"
      className="flex items-center gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm transition-colors hover:bg-amber-500/15"
    >
      <BellRing className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
      <span className="min-w-0 flex-1">
        {tr(
          count === 1
            ? '{count} recurring transaction is waiting for your approval'
            : '{count} recurring transactions are waiting for your approval',
          { count },
        )}
      </span>
      <span className="flex shrink-0 items-center gap-1 font-medium text-primary">
        {tr('Review')} <ArrowRight className="size-3.5" aria-hidden />
      </span>
    </Link>
  );
}

/**
 * Due recurring occurrences waiting for approval. They are not transactions yet, so they do
 * not count towards totals, budgets or reports until approved. Renders nothing when empty.
 */
export function PendingApprovals() {
  const { t: tr, number } = useLanguage();
  const query = usePendingRecurring();
  const approveAll = useApproveAllOccurrences();
  const [adjusting, setAdjusting] = React.useState<PendingRecurringExecution | null>(null);
  const items = query.data ?? [];
  if (items.length === 0) return null;

  return (
    <Card className="border-amber-500/40">
      <CardHeader className="flex-wrap pb-3">
        <div className="min-w-0">
          <CardTitle>
            {tr('Waiting for approval')} ({number(items.length)})
          </CardTitle>
          <CardDescription>
            {tr(
              'These are due but not added yet. Approve them to add them to your transactions and dashboard.',
            )}
          </CardDescription>
        </div>
        {items.length > 1 && (
          <Button
            size="sm"
            variant="outline"
            disabled={approveAll.isPending}
            onClick={() => approveAll.mutate()}
          >
            {approveAll.isPending ? <Loader2 className="animate-spin" /> : <CheckCheck />}
            {tr('Approve all')}
          </Button>
        )}
      </CardHeader>
      <ul className="divide-y border-t">
        {items.map((item) => (
          <PendingRow key={item.id} item={item} onAdjust={() => setAdjusting(item)} />
        ))}
      </ul>
      <AdjustDialog item={adjusting} onOpenChange={(open) => !open && setAdjusting(null)} />
    </Card>
  );
}
