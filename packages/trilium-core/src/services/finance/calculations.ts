import type { FinancePeriod, FinanceRange, FinanceTotals } from "@triliumnext/commons/src/lib/finance.js";

import { addDays, periodRange } from "./calendar.js";
import { type Entry, type PostedTransaction, requireFinance, type Transaction } from "./model.js";

export function safeMinor(value: bigint): number {
    const minor = Number(value);
    requireFinance(Number.isSafeInteger(minor), "A monetary total exceeds the supported integer range");
    return minor;
}

export function postings(tx: Transaction): [accountId: string, signedMinor: number][] {
    if (tx.kind === "transfer" || tx.kind === "card_payment") {
        requireFinance(tx.destinationId, "A destination account is required");
        return [[tx.accountId, -tx.amountMinor], [tx.destinationId, tx.amountMinor]];
    }
    return [[tx.accountId, tx.kind === "expense" ? -tx.amountMinor : tx.amountMinor]];
}

function emptyTotals() {
    return { income: 0n, expense: 0n, refunds: 0n, count: 0 };
}

type Totals = ReturnType<typeof emptyTotals>;

function add(totals: Totals, tx: PostedTransaction) {
    totals.count++;
    const amount = BigInt(tx.amountMinor);
    switch (tx.kind) {
        case "income": totals.income += amount; break;
        case "expense": totals.expense += amount; break;
        case "refund": totals.refunds += amount; break;
    }
}

function toTotals({ income, expense, refunds, count }: Totals): FinanceTotals {
    return {
        incomeMinor: safeMinor(income), expenseMinor: safeMinor(expense), refundsMinor: safeMinor(refunds),
        netSpendingMinor: safeMinor(expense - refunds), netCashFlowMinor: safeMinor(income - expense + refunds), count
    };
}

export function aggregate(transactions: Iterable<Entry<PostedTransaction>>, range: FinanceRange, groupBy: FinancePeriod) {
    const totals = emptyTotals();
    const dates = new Map<string, Totals>();
    const categories = new Map<string, bigint>();
    for (let current = range.from; current <= range.through;) {
        const period = periodRange(current, groupBy);
        dates.set(period.from, emptyTotals());
        if (period.through >= range.through) break;
        current = addDays(period.through, 1);
    }
    for (const tx of transactions) {
        if (tx.status !== "posted" || tx.date < range.from || tx.date > range.through) continue;
        add(totals, tx);
        add(dates.get(periodRange(tx.date, groupBy).from)!, tx);
        if (tx.categoryId && (tx.kind === "expense" || tx.kind === "refund")) {
            const amount = BigInt(tx.amountMinor) * (tx.kind === "refund" ? -1n : 1n);
            categories.set(tx.categoryId, (categories.get(tx.categoryId) ?? 0n) + amount);
        }
    }
    return {
        totals: toTotals(totals),
        series: Array.from(dates, ([date, value]) => ({ date, ...toTotals(value) })),
        categories: Array.from(categories, ([id, amount]) => ({ id, netSpendingMinor: safeMinor(amount) }))
    };
}
