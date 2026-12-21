import { describe, expect, it, vi } from "vitest";

import becca from "../../becca/becca.js";
import * as cls from "../context.js";
import { collectionTools } from "../llm/tools/collection_tools.js";
import { getSql } from "../sql/index.js";
import { occurrenceAt, periodRange, todayIn } from "./calendar.js";
import { Ledger } from "./ledger.js";
import { type Transaction } from "./model.js";
import { FinanceStore } from "./store.js";

function run<T>(action: (ledger: Ledger) => T) {
    return cls.init(() => getSql().transactional(() => {
        const store = FinanceStore.open(true) ?? FinanceStore.initialize("VND", "Asia/Ho_Chi_Minh");
        return action(new Ledger(store));
    }));
}

function context() {
    const { defaultAccountId, categories } = run((ledger) => ledger.context());
    return {
        accountId: defaultAccountId!,
        food: categories.find((category) => category.title === "Ăn uống")!.id,
        coffee: categories.find((category) => category.title === "Cà phê")!.id,
        salary: categories.find((category) => category.title === "Lương")!.id
    };
}

function expense(title: string, amountMinor: number, date: string): Transaction {
    const { accountId, food } = context();
    return { title, amountMinor, date, kind: "expense", accountId, categoryId: food };
}

describe("Personal Finance", () => {
    it("automatically initializes ordinary Trilium collections once and keeps their write path managed", () => {
        const dashboard = run((ledger) => ledger.context());
        expect(dashboard).toMatchObject({ currency: "VND", minorDigits: 0, timezone: "Asia/Ho_Chi_Minh" });
        expect(run((ledger) => ledger.context())).toEqual(dashboard);

        const tools = Object.fromEntries(collectionTools);
        const collectionId = dashboard.collections.transactions;
        const schema = cls.init(() => tools.get_collection_schema.execute({ collectionId }));
        expect(schema).toMatchObject({
            properties: expect.arrayContaining([
                expect.objectContaining({ name: "financeAmountMinor", type: "number" }),
                expect.objectContaining({ name: "financeAccount", type: "relation" })
            ])
        });
        expect(cls.init(() => tools.create_collection_row.execute({ collectionId, title: "Unvalidated transaction" })))
            .toEqual({ error: expect.stringContaining("finance_*") });
    });

    it("records the two expenses exactly once and rejects an invalid full batch", () => {
        const { coffee } = context();
        const lunch = expense("Ăn trưa", 27_000, "2025-01-01");
        const transactions = [lunch, { ...lunch, title: "Cà phê", amountMinor: 39_000, categoryId: coffee }];
        const result = run((ledger) => ledger.record("daily-expenses", transactions));
        expect(result.transactions.map((tx) => tx.amountMinor)).toEqual([27_000, 39_000]);
        expect(run((ledger) => ledger.record("daily-expenses", transactions))).toEqual(result);
        expect(() => run((ledger) => ledger.record("daily-expenses", [lunch]))).toThrow("different input");
        expect(() => run((ledger) => ledger.record("duplicate", [lunch]))).toThrow("matching transaction");
        expect(() => run((ledger) => ledger.record("invalid-batch", [
            { ...lunch, title: "Valid first row" }, { ...lunch, title: "Invalid second row", accountId: "missing" }
        ]))).toThrow("Unknown account ID");

        const { totals, categories } = run((ledger) => ledger.report({ period: "day", anchor: lunch.date }));
        expect(totals).toMatchObject({ count: 2, incomeMinor: 0, expenseMinor: 66_000, netSpendingMinor: 66_000 });
        expect(categories.map((item) => item.netSpendingMinor)).toEqual([39_000, 27_000]);
    });

    it("keeps both transfer legs, card debt, income, and refunds distinct", () => {
        const { accountId, food, salary } = context();
        const { row: card } = run((ledger) => ledger.configure("new-card", "accounts", {
            title: "Card", active: true, kind: "credit_card", openingMinor: -1_000, openingDate: "2025-02-01"
        }));
        const { row: bank } = run((ledger) => ledger.configure("new-bank", "accounts", {
            title: "Bank", active: true, kind: "bank", openingMinor: 3_000, openingDate: "2025-02-01"
        }));
        const date = "2025-02-11";
        const { transactions: [charge] } = run((ledger) => ledger.record("card-charge", [
            { title: "Groceries", date, kind: "expense", amountMinor: 500, accountId: card.id, categoryId: food },
            { title: "Pay card", date, kind: "card_payment", amountMinor: 400, accountId: bank.id, destinationId: card.id },
            { title: "Withdraw", date, kind: "transfer", amountMinor: 100, accountId: bank.id, destinationId: accountId },
            { title: "Paycheck", date, kind: "income", amountMinor: 900, accountId: bank.id, categoryId: salary }
        ]));
        const refund = { title: "Groceries returned", date, kind: "refund" as const, amountMinor: 200, accountId: card.id, categoryId: food, refundOfId: charge.id };
        run((ledger) => ledger.record("card-refund", [refund]));
        expect(() => run((ledger) => ledger.record("refund-too-large", [{ ...refund, title: "Additional refund", amountMinor: 301 }])))
            .toThrow("Refunds exceed");
        expect(() => run((ledger) => ledger.changeTransaction("void-refunded", {
            action: "void", id: charge.id, expectedVersion: charge.version, reason: "Incorrect"
        }))).toThrow("original expense");

        const report = run((ledger) => ledger.report({ period: "month", anchor: date }));
        expect(report.totals).toMatchObject({
            incomeMinor: 900, expenseMinor: 500, refundsMinor: 200, netSpendingMinor: 300, netCashFlowMinor: 600
        });
        expect(report.accounts).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: card.id, balanceMinor: -900 }),
            expect.objectContaining({ id: bank.id, balanceMinor: 3_400 })
        ]));
        expect(report.series).toHaveLength(28);
    });

    it("rejects stale changes, retains all versions, and omits voids from totals", () => {
        const draft = expense("Taxi", 51, "2025-03-03");
        const { transactions: [original] } = run((ledger) => ledger.record("taxi-entry", [draft]));
        const { transaction: corrected } = run((ledger) => ledger.changeTransaction("taxi-correct", {
            id: original.id, expectedVersion: original.version, action: "replace", reason: "Correct receipt",
            transaction: { ...draft, amountMinor: 52 }
        }));
        expect(corrected).toMatchObject({ id: original.id, version: 2, amountMinor: 52 });
        expect(() => run((ledger) => ledger.changeTransaction("taxi-stale", {
            id: original.id, expectedVersion: 1, action: "void", reason: "Stale"
        }))).toThrow("record changed");
        run((ledger) => ledger.changeTransaction("taxi-void", {
            id: original.id, expectedVersion: 2, action: "void", reason: "Wrong receipt"
        }));
        const rows = run((ledger) => ledger.query({ id: original.id, status: "all", offset: 0, limit: 10 }));
        expect(rows.items).toEqual([expect.objectContaining({ id: original.id, status: "voided", version: 3 })]);
        const audit = run((ledger) => ledger.history(original.id, 0, 10));
        expect(audit.items.map(({ after }) => after.version)).toEqual([3, 2, 1]);
        expect(run((ledger) => ledger.report({ period: "day", anchor: draft.date })).totals.count).toBe(0);
    });

    it("compares budget and savings progress and posts month-end occurrences once", () => {
        const { accountId, food } = context();
        const { row: savings } = run((ledger) => ledger.configure("new-savings", "accounts", {
            title: "Savings", active: true, kind: "savings", openingMinor: 100, openingDate: "2025-01-01"
        }));
        run((ledger) => ledger.configure("budget", "budgets", {
            title: "Monthly food", active: true, startDate: "2025-04-01", period: "month", categoryId: food, limitMinor: 150
        }));
        run((ledger) => ledger.configure("goal", "goals", {
            title: "Emergency fund", active: true, accountId: savings.id, targetMinor: 500
        }));
        const { row: rule } = run((ledger) => ledger.configure("utility", "recurring", {
            title: "Utilities", startDate: "2025-01-31", frequency: "monthly", active: true,
            kind: "expense", amountMinor: 30, accountId, categoryId: food
        }));
        expect(occurrenceAt(rule, 1)).toBe("2025-02-28");
        expect(occurrenceAt(rule, 2)).toBe("2025-03-31");
        const range = { from: "2025-04-01", through: "2025-04-30" };
        expect(run((ledger) => ledger.due(range, rule.id)).map((item) => item.date)).toEqual(["2025-04-30"]);
        expect(run((ledger) => ledger.postRecurring("utility-april", range, rule.id)).transactions).toHaveLength(1);
        expect(run((ledger) => ledger.postRecurring("utility-april-again", range, rule.id)).transactions).toHaveLength(0);
        run((ledger) => ledger.record("savings-transfer", [{
            title: "Top up", date: "2025-04-01", kind: "transfer", amountMinor: 200, accountId, destinationId: savings.id
        }]));
        const report = run((ledger) => ledger.report({ range }));
        expect(report.budgets).toEqual([expect.objectContaining({ spentMinor: 30, limitMinor: 150 })]);
        expect(report.goals).toEqual([expect.objectContaining({ savedMinor: 300, targetMinor: 500 })]);
    });

    it("stages and deduplicates statements, matches existing activity, posts missing activity and checks the closing balance", () => {
        const { food } = context();
        const { row: bank } = run((ledger) => ledger.configure("reconcile-account", "accounts", {
            title: "Reconciliation bank", active: true, kind: "bank", openingMinor: 1_000, openingDate: "2025-05-01"
        }));
        const date = "2025-05-11";
        const { transactions: [known] } = run((ledger) => ledger.record("known-expense", [{
            title: "Groceries", kind: "expense", date, amountMinor: 200, accountId: bank.id, categoryId: food
        }]));
        const rows = [
            { externalId: "bank-01", title: "Market debit", date, signedMinor: -200 },
            { externalId: "bank-02", title: "Bakery debit", date, signedMinor: -100 }
        ];
        const { items: [line, missing] } = run((ledger) => ledger.importStatement("statement", bank.id, rows));
        expect(run((ledger) => ledger.importStatement("overlap", bank.id, [rows[0]])).created).toBe(0);
        expect(() => run((ledger) => ledger.importStatement("conflicting", bank.id, [{ ...rows[0], signedMinor: -201 }])))
            .toThrow("different data");
        expect(run((ledger) => ledger.compareClosingBalance(bank.id, date, 700)))
            .toMatchObject({ ledgerMinor: 800, differenceMinor: 100, pending: 2 });
        const pending = run((ledger) => ledger.statementRows(bank.id, "pending", 0, 25));
        expect(pending.items.find((row) => row.id === line.id)?.candidates).toEqual([expect.objectContaining({ id: known.id })]);

        run((ledger) => ledger.resolveStatement("match", { action: "match", id: line.id, expectedVersion: 1, transactionId: known.id }));
        run((ledger) => ledger.resolveStatement("post-statement", {
            action: "post", id: missing.id, expectedVersion: 1,
            transaction: { title: "Bread", date, kind: "expense", accountId: bank.id, categoryId: food, amountMinor: 100 }
        }));
        expect(run((ledger) => ledger.compareClosingBalance(bank.id, date, 700)))
            .toMatchObject({ ledgerMinor: 700, differenceMinor: 0, pending: 0 });
        expect(() => run((ledger) => ledger.changeTransaction("amend-matched", {
            action: "void", id: known.id, expectedVersion: 1, reason: "Correction"
        }))).toThrow("Reopen matching statement lines");
    });

    it("reconciles a card payment on both statements without recording a second movement", () => {
        const openingDate = "2025-05-01";
        const date = "2025-05-20";
        const { row: bank } = run((ledger) => ledger.configure("transfer-bank", "accounts", {
            title: "Payment account", active: true, kind: "bank", openingMinor: 1000, openingDate
        }));
        const { row: card } = run((ledger) => ledger.configure("transfer-card", "accounts", {
            title: "Payment card", active: true, kind: "credit_card", openingMinor: -1000, openingDate
        }));
        const { transactions: [payment] } = run((ledger) => ledger.record("payment-two-legs", [{
            title: "Card payment", kind: "card_payment", date, amountMinor: 400, accountId: bank.id, destinationId: card.id
        }]));
        for (const [accountId, signedMinor] of [[bank.id, -400], [card.id, 400]] as const) {
            const { items: [line] } = run((ledger) => ledger.importStatement(`import-${accountId}`, accountId, [
                { externalId: "same-external-id-on-each-account", date, signedMinor, title: "Payment" }
            ]));
            run((ledger) => ledger.resolveStatement(`match-${accountId}`, {
                action: "match", id: line.id, expectedVersion: 1, transactionId: payment.id
            }));
        }
        const report = run((ledger) => ledger.report({ period: "day", anchor: date }));
        expect(report.totals).toMatchObject({ count: 1, expenseMinor: 0, incomeMinor: 0, netCashFlowMinor: 0 });
        expect(report.accounts).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: bank.id, balanceMinor: 600 }),
            expect.objectContaining({ id: card.id, balanceMinor: -600 })
        ]));
    });

    it("keeps an excluded ledger record out of MCP totals and preserves calendar boundaries", () => {
        const draft = expense("Private item", 5, "2025-06-11");
        const { transactions: [privateRow] } = run((ledger) => ledger.record("private-record", [draft]));
        cls.init(() => becca.getNoteOrThrow(privateRow.id).setLabel("excludeFromLlm", ""));
        try {
            expect(() => run((ledger) => ledger.report({}))).toThrow("inaccessible");
            expect(cls.init(() => new Ledger(FinanceStore.open(false)!).report({ period: "day", anchor: draft.date })).totals.expenseMinor).toBe(5);
        } finally {
            cls.init(() => becca.getNoteOrThrow(privateRow.id).removeLabel("excludeFromLlm"));
        }
        expect(periodRange("2024-01-01", "week")).toEqual({ from: "2024-01-01", through: "2024-01-07" });
        expect(periodRange("2024-02-10", "month").through).toBe("2024-02-29");
        expect(todayIn("Asia/Ho_Chi_Minh", new Date("2025-01-31T18:00:00Z"))).toBe("2025-02-01");
    });

    it("rolls back a storage failure after the first transaction in a batch", () => {
        const first = expense("First write", 11, "2025-07-15");
        const insert = FinanceStore.prototype.insert;
        const failure = vi.spyOn(FinanceStore.prototype, "insert").mockImplementation(function (this: FinanceStore, kind, data) {
            if (data.title === "Simulated storage failure") throw new Error("Disk write failed");
            return insert.call(this, kind, data);
        });
        try {
            expect(() => run((ledger) => ledger.record("rollback", [first, { ...first, title: "Simulated storage failure" }])))
                .toThrow("Disk write failed");
            expect(getSql().getValue<number>("SELECT count(*) FROM notes WHERE title = ?", [first.title])).toBe(0);
        } finally {
            failure.mockRestore();
        }
    });
});
