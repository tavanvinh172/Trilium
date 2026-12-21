import { financePeriods } from "@triliumnext/commons/src/lib/finance.js";
import { z } from "zod";

export class FinanceError extends Error {}

export function requireFinance(condition: unknown, message: string): asserts condition {
    if (!condition) throw new FinanceError(message);
}

export const date = z.iso.date().refine((value) => value >= "1900-01-01", "Use a date from 1900 onward");
export const amount = z.number().int().min(1);
export const signedAmount = z.number().int();
export const id = z.string().trim().min(1).max(128);
export const title = z.string().trim().min(1).max(200);
export const requestId = z.string().trim().min(1).max(160);
export const version = z.number().int().positive();
export const accountKinds = ["cash", "bank", "savings", "credit_card", "other"] as const;
export const categoryKinds = ["expense", "income"] as const;
export const transactionKinds = ["expense", "income", "transfer", "refund", "card_payment"] as const;
export const frequencies = ["weekly", "monthly", "yearly"] as const;

export const accountSchema = z.strictObject({
    title, kind: z.enum(accountKinds), openingDate: date, openingMinor: signedAmount,
    active: z.boolean().default(true)
});
export const categorySchema = z.strictObject({
    title, kind: z.enum(categoryKinds), active: z.boolean().default(true)
});
export const budgetSchema = z.strictObject({
    title, categoryId: id, startDate: date, period: z.enum(["week", "month", "year"]), limitMinor: amount,
    active: z.boolean().default(true)
});
export const goalSchema = z.strictObject({
    title, accountId: id, targetMinor: amount, targetDate: date.optional(), active: z.boolean().default(true)
});

const movementFields = {
    title, amountMinor: amount, accountId: id,
    destinationId: id.optional(), categoryId: id.optional(), memo: z.string().trim().max(2000).optional()
};
export const transactionSchema = z.strictObject({
    ...movementFields, date, kind: z.enum(transactionKinds), refundOfId: id.optional()
});
export const recurringSchema = z.strictObject({
    ...movementFields, kind: z.enum(["expense", "income", "transfer", "card_payment"]),
    startDate: date, endDate: date.optional(), frequency: z.enum(frequencies), active: z.boolean().default(true)
});
export const statementInputSchema = z.strictObject({
    externalId: z.string().trim().min(1).max(200), date, signedMinor: signedAmount.refine((value) => value !== 0),
    title
});
export const statementSchema = statementInputSchema.extend({
    accountId: id, status: z.enum(["pending", "matched", "ignored"]), transactionId: id.optional()
});
export const periodSchema = z.enum(financePeriods);
export const rangeSchema = z.strictObject({ from: date, through: date });
export const reportSchema = z.strictObject({
    range: rangeSchema.optional(), period: periodSchema.optional(), anchor: date.optional(), groupBy: periodSchema.optional()
});

export type Account = z.output<typeof accountSchema>;
export type Category = z.output<typeof categorySchema>;
export type Budget = z.output<typeof budgetSchema>;
export type Goal = z.output<typeof goalSchema>;
export type Transaction = z.output<typeof transactionSchema>;
export type Recurring = z.output<typeof recurringSchema>;
export type StatementInput = z.output<typeof statementInputSchema>;
export type Statement = z.output<typeof statementSchema>;
export type ReportInput = z.output<typeof reportSchema>;
export type Entry<T> = T & { id: string; version: number };
export type PostedTransaction = Transaction & {
    status: "posted" | "voided";
    recurringId?: string;
    occurrence?: string;
};
