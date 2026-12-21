import { parseCsv } from "@triliumnext/commons/src/lib/csv.js";
import { z } from "zod";

import { Ledger } from "../../finance/ledger.js";
import {
    accountSchema, budgetSchema, categorySchema, goalSchema, id, rangeSchema, recurringSchema, reportSchema,
    requestId, requireFinance, signedAmount, statementInputSchema, transactionKinds, transactionSchema, version
} from "../../finance/model.js";
import { FinanceStore } from "../../finance/store.js";
import { defineTools } from "./tool_registry.js";

const page = { offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(25) };
const edit = { id, expectedVersion: version };
const versionedId = z.strictObject(edit);
const reason = z.string().trim().min(1).max(500);
const mutation = { requestId: requestId.describe("Stable unique ID for this operation. Reuse the same ID and payload on retries.") };
const catalogKinds = ["accounts", "categories", "budgets", "goals", "recurring"] as const;
const setupSchema = z.strictObject({
    currency: z.string().regex(/^[A-Z]{3}$/).optional(), timezone: z.string().min(1).max(100).optional()
});
const configureSchema = z.discriminatedUnion("collection", [
    z.strictObject({ collection: z.literal("accounts"), data: accountSchema }),
    z.strictObject({ collection: z.literal("categories"), data: categorySchema }),
    z.strictObject({ collection: z.literal("budgets"), data: budgetSchema }),
    z.strictObject({ collection: z.literal("goals"), data: goalSchema }),
    z.strictObject({ collection: z.literal("recurring"), data: recurringSchema })
]);
const transactionEditSchema = z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("replace"), ...edit, reason, transaction: transactionSchema, allowIdentical: z.boolean().optional() }),
    z.strictObject({ action: z.literal("void"), ...edit, reason })
]);
const resolutionSchema = z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("match"), ...edit, transactionId: id }),
    z.strictObject({ action: z.literal("post"), ...edit, transaction: transactionSchema, allowIdentical: z.boolean().optional() }),
    z.strictObject({ action: z.literal("ignore"), ...edit, reason }),
    z.strictObject({ action: z.literal("reopen"), ...edit, reason })
]);

function ledger() {
    const store = FinanceStore.open(true);
    requireFinance(store, "Run finance_setup to initialize Personal Finance");
    return new Ledger(store);
}

function csvLines(csv: string) {
    const [header, ...lines] = parseCsv(csv, { strict: true });
    requireFinance(header?.join(",") === "externalId,date,signedMinor,title",
        "Use the CSV header externalId,date,signedMinor,title");
    return lines.filter((row) => row.length !== 1 || row[0] !== "").map((row, index) => {
        requireFinance(row.length === 4 && /^-?\d+$/.test(row[2].trim()), `Invalid CSV record ${index + 2}`);
        return statementInputSchema.parse({ externalId: row[0], date: row[1].trim(), signedMinor: Number(row[2]), title: row[3] });
    });
}

export const financeTools = defineTools({
    finance_setup: {
        description: "Initialize Personal Finance once and return the dashboard, default account, categories, timezone, currency and local date.",
        inputSchema: setupSchema,
        mutates: true,
        additive: true,
        execute: (args) => {
            const { currency, timezone } = setupSchema.parse(args);
            const existing = FinanceStore.open(true);
            return new Ledger(FinanceStore.initialize(
                currency ?? existing?.currency ?? "VND", timezone ?? existing?.timezone ?? "Asia/Ho_Chi_Minh"
            )).context();
        }
    },
    finance_context: {
        description: "Get the current Personal Finance dashboard ID, ledger date and timezone, currency, default account, accounts and categories. Call before interpreting 'today' or recording.",
        inputSchema: z.strictObject({}),
        execute: () => {
            const store = FinanceStore.open(true);
            return store ? new Ledger(store).context() : { initialized: false };
        }
    },
    finance_list: {
        description: "List accounts, categories, budgets, savings goals or recurring rules, including record IDs and versions.",
        inputSchema: z.strictObject({ collection: z.enum(catalogKinds), ...page }),
        execute: ({ collection, offset, limit }: { collection: typeof catalogKinds[number]; offset: number; limit: number }) => {
            const rows = ledger()[collection];
            return { total: rows.length, items: rows.slice(offset, offset + limit) };
        }
    },
    finance_configure: {
        description: "Create or replace an account, category, budget, savings goal or recurring rule. Use change with the current version to edit. Set active=false to deactivate while keeping history. Amounts are integers in minor units.",
        inputSchema: z.strictObject({ ...mutation, entry: configureSchema, change: versionedId.optional() }),
        mutates: true,
        execute: ({ requestId, entry, change }: { requestId: string; entry: z.output<typeof configureSchema>; change?: z.output<typeof versionedId> }) =>
            ledger().configure(requestId, entry.collection, entry.data, change)
    },
    finance_set_default_account: {
        description: "Set the active account to use when the user does not specify one.",
        inputSchema: z.strictObject({ ...mutation, accountId: id }),
        mutates: true,
        execute: ({ requestId, accountId }) => ledger().setDefault(requestId, accountId)
    },
    finance_record: {
        description: "Atomically post up to 200 transactions. Use exact integer minor units (27000 for 27k VND), ISO local dates and real account/category IDs. Expense uses the payer; income uses the receiver. Transfer and card_payment use source and destination. Refund uses original expense ID, account and category. Use allowIdentical only for confirmed separate purchases.",
        inputSchema: z.strictObject({ ...mutation, transactions: z.array(transactionSchema).min(1).max(200), allowIdentical: z.boolean().default(false) }),
        mutates: true,
        additive: true,
        execute: ({ requestId, transactions, allowIdentical }) => ledger().record(requestId, transactions, allowIdentical)
    },
    finance_update_transaction: {
        description: "Replace all fields of a posted transaction or void it while keeping its history. Supply the current version and a reason. Reopen linked statement lines first.",
        inputSchema: z.strictObject({ ...mutation, change: transactionEditSchema }),
        mutates: true,
        execute: ({ requestId, change }) => ledger().changeTransaction(requestId, change)
    },
    finance_transactions: {
        description: "Query transactions by ID, inclusive dates, account (either leg), category, type or text. Pass status=all to include voided records.",
        inputSchema: z.strictObject({
            id: id.optional(), range: rangeSchema.optional(), accountId: id.optional(), categoryId: id.optional(),
            kind: z.enum(transactionKinds).optional(), search: z.string().max(200).optional(), status: z.enum(["posted", "voided", "all"]).optional(), ...page
        }),
        execute: (args) => ledger().query(args)
    },
    finance_summary: {
        description: "Report dated cash flow and balances, spending by category, budgets and savings goals. Use day, week (Monday to Sunday), month, year or an inclusive custom date range. Numbers are in minor units and balances include all movements through range end.",
        inputSchema: reportSchema,
        execute: (args) => ledger().report(args)
    },
    finance_history: {
        description: "Read audit snapshots for a transaction, account, category, budget, savings goal, recurring rule or statement line.",
        inputSchema: z.strictObject({ id, ...page }),
        execute: ({ id, offset, limit }) => ledger().history(id, offset, limit)
    },
    finance_recurring_due: {
        description: "Preview unposted payment occurrences for the inclusive date range (at most one year), optionally for a single rule.",
        inputSchema: z.strictObject({ range: rangeSchema, ruleId: id.optional() }),
        execute: ({ range, ruleId }) => ({ occurrences: ledger().due(range, ruleId) })
    },
    finance_post_recurring: {
        description: "Post due recurring payments through the ledger's current date after reviewing the preview. Each rule/date is posted at most once, even if a prior posting was voided.",
        inputSchema: z.strictObject({ ...mutation, range: rangeSchema, ruleId: id.optional() }),
        mutates: true,
        additive: true,
        execute: ({ requestId, range, ruleId }) => ledger().postRecurring(requestId, range, ruleId)
    },
    finance_import_statement: {
        description: "Stage an account's statement as structured lines or CSV with header externalId,date,signedMinor,title. Preserve stable bank IDs. Debits use negative and credits positive minor units, including card purchases and payments. This leaves balances unchanged until reconciliation.",
        inputSchema: z.strictObject({
            ...mutation, accountId: id,
            source: z.discriminatedUnion("format", [
                z.strictObject({ format: z.literal("rows"), rows: z.array(statementInputSchema).min(1).max(200) }),
                z.strictObject({ format: z.literal("csv"), csv: z.string().min(1).max(150_000) })
            ])
        }),
        mutates: true,
        additive: true,
        execute: ({ requestId, accountId, source }) =>
            ledger().importStatement(requestId, accountId, source.format === "csv" ? csvLines(source.csv) : source.rows)
    },
    finance_statement_lines: {
        description: "List statement lines and suggest posted transactions matching account, signed amount and a date within three days. Defaults to pending lines.",
        inputSchema: z.strictObject({ accountId: id.optional(), status: z.enum(["pending", "matched", "ignored", "all"]).default("pending"), ...page }),
        execute: ({ accountId, status, offset, limit }) => ledger().statementRows(accountId, status, offset, limit)
    },
    finance_statement_balance: {
        description: "Compare a statement closing balance to the ledger balance for one account as of the closing date. Card debt is negative. The returned difference is ledger minus statement, in minor units.",
        inputSchema: z.strictObject({ accountId: id, closingDate: rangeSchema.shape.through, closingMinor: signedAmount }),
        execute: ({ accountId, closingDate, closingMinor }) => ledger().compareClosingBalance(accountId, closingDate, closingMinor)
    },
    finance_reconcile: {
        description: "Match a statement line to an existing transaction, post a missing transaction, ignore a line with a reason, or reopen a resolution. Matching never posts a second movement. Post with allowIdentical only after confirming a separate bank movement.",
        inputSchema: z.strictObject({ ...mutation, change: resolutionSchema }),
        mutates: true,
        execute: ({ requestId, change }) => ledger().resolveStatement(requestId, change)
    }
});
