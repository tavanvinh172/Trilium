import type { FinancePeriod, FinanceRange, FinanceReport } from "@triliumnext/commons/src/lib/finance.js";

import { checkRange, daysBetween, occurrences, periodRange, todayIn } from "./calendar.js";
import { aggregate, postings, safeMinor } from "./calculations.js";
import {
    type Account, type Entry, type PostedTransaction, type ReportInput, requireFinance, type Statement,
    type StatementInput, type Transaction
} from "./model.js";
import { canonicalJson, FinanceStore, type Row } from "./store.js";

const MAX_BATCH = 200;

export type Catalog = "accounts" | "categories" | "budgets" | "goals" | "recurring";
export type TransactionChange =
    | { action: "replace"; id: string; expectedVersion: number; reason: string; transaction: Transaction; allowIdentical?: boolean }
    | { action: "void"; id: string; expectedVersion: number; reason: string };
export type StatementResolution =
    | { action: "match"; id: string; expectedVersion: number; transactionId: string }
    | { action: "post"; id: string; expectedVersion: number; transaction: Transaction; allowIdentical?: boolean }
    | { action: "ignore" | "reopen"; id: string; expectedVersion: number; reason: string };
export type TransactionFilter = {
    id?: string; range?: FinanceRange; accountId?: string; categoryId?: string; kind?: Transaction["kind"];
    status?: PostedTransaction["status"] | "all"; search?: string; offset: number; limit: number;
};

function normalized(value: string) {
    return value.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

function byId<T extends { id: string }>(rows: T[], id: string, label: string): T {
    const row = rows.find((entry) => entry.id === id);
    requireFinance(row, `Unknown ${label} ID`);
    return row;
}

function current<T>(row: Entry<T>, expectedVersion: number) {
    requireFinance(row.version === expectedVersion, "This finance record changed. Read its current version and retry");
    return row;
}

function identity(tx: Transaction) {
    return canonicalJson([tx.date, tx.kind, tx.accountId, tx.destinationId ?? null, tx.categoryId ?? null,
        tx.refundOfId ?? null, tx.amountMinor, normalized(tx.title)]);
}

function put<K extends Catalog | "transactions" | "statements">(
    store: FinanceStore, kind: K, previous: Entry<Row<K>> | undefined, data: Row<K>, reason: string
) {
    const row = previous ? store.replace<K>(kind, previous, data) : store.insert<K>(kind, data);
    store.audit(previous ? `update ${kind}` : `create ${kind}`, row.id, reason, previous ?? null, row);
    return row;
}

export class Ledger {
    readonly transactions: Entry<Row<"transactions">>[];
    readonly accounts: Entry<Row<"accounts">>[];
    readonly categories: Entry<Row<"categories">>[];
    readonly budgets: Entry<Row<"budgets">>[];
    readonly goals: Entry<Row<"goals">>[];
    readonly recurring: Entry<Row<"recurring">>[];
    readonly statements: Entry<Row<"statements">>[];
    readonly today: string;

    constructor(readonly store: FinanceStore) {
        this.transactions = store.rows("transactions");
        this.accounts = store.rows("accounts");
        this.categories = store.rows("categories");
        this.budgets = store.rows("budgets");
        this.goals = store.rows("goals");
        this.recurring = store.rows("recurring");
        this.statements = store.rows("statements");
        this.today = todayIn(store.timezone);
    }

    context() {
        return {
            initialized: true, ledgerId: this.store.root.noteId, collections: this.store.collectionIds,
            currency: this.store.currency, minorDigits: this.store.minorDigits, timezone: this.store.timezone,
            today: this.today, defaultAccountId: this.store.defaultAccountId, accounts: this.accounts, categories: this.categories
        };
    }

    private validateMovement(tx: Transaction, checkActive: boolean) {
        const account = byId(this.accounts, tx.accountId, "account");
        requireFinance(tx.date >= account.openingDate && (!checkActive || account.active),
            "Source account is inactive or the date is before its opening date");
        requireFinance(tx.kind === "refund" || !tx.refundOfId, "Only a refund may reference an original expense");
        if (tx.kind === "transfer" || tx.kind === "card_payment") {
            requireFinance(tx.destinationId && tx.destinationId !== tx.accountId && !tx.categoryId,
                "Transfers and card payments require distinct accounts and no category");
            const destination = byId(this.accounts, tx.destinationId, "destination account");
            requireFinance(tx.date >= destination.openingDate && (!checkActive || destination.active),
                "Destination account is inactive or the date is before its opening date");
            requireFinance(account.kind !== "credit_card", "Use a non-card source account");
            requireFinance((tx.kind === "card_payment") === (destination.kind === "credit_card"),
                "Use card_payment for payments to a credit card and transfer between non-card accounts");
            return;
        }
        requireFinance(!tx.destinationId && tx.categoryId, "Income, expenses and refunds require a category and no destination");
        const category = byId(this.categories, tx.categoryId, "category");
        requireFinance(category.kind === (tx.kind === "income" ? "income" : "expense") && (!checkActive || category.active),
            "The category is inactive or does not match the transaction type");
    }

    private validateRefunds(transactions: (PostedTransaction & { id?: string })[]) {
        const originals = new Map(transactions.flatMap((tx) => tx.id && tx.kind === "expense" ? [[tx.id, tx] as const] : []));
        const refunded = new Map<string, bigint>();
        for (const tx of transactions) {
            if (tx.status !== "posted" || tx.kind !== "refund") continue;
            const original = tx.refundOfId ? originals.get(tx.refundOfId) : undefined;
            requireFinance(original?.id && original.status === "posted"
                && tx.accountId === original.accountId && tx.categoryId === original.categoryId && tx.date >= original.date,
                "A refund requires a posted original expense with the same account and category on or before the refund date");
            const total = (refunded.get(original.id) ?? 0n) + BigInt(tx.amountMinor);
            requireFinance(total <= BigInt(original.amountMinor), "Refunds exceed the original expense");
            refunded.set(original.id, total);
        }
    }

    private checkDuplicates(transactions: Transaction[], allowIdentical: boolean, excludeId?: string) {
        if (allowIdentical) return;
        const existing = new Map(this.transactions.filter((tx) => tx.id !== excludeId && tx.status === "posted")
            .map((tx) => [identity(tx), tx.id]));
        const batch = new Set<string>();
        for (const tx of transactions) {
            const key = identity(tx);
            const candidate = existing.get(key);
            requireFinance(!candidate, `A matching transaction already exists (${candidate}). Confirm a distinct purchase before using allowIdentical`);
            requireFinance(!batch.has(key), "This batch contains identical transactions. Confirm each represents a distinct purchase");
            batch.add(key);
        }
    }

    record(requestId: string, transactions: Transaction[], allowIdentical = false) {
        return this.store.once(requestId, "record", { transactions, allowIdentical }, () => {
            requireFinance(transactions.length > 0 && transactions.length <= MAX_BATCH, "Record 1 to 200 transactions per batch");
            this.checkDuplicates(transactions, allowIdentical);
            const drafts = transactions.map((tx) => {
                this.validateMovement(tx, true);
                return { ...tx, status: "posted" } as const;
            });
            this.validateRefunds([...this.transactions, ...drafts]);
            return { transactions: drafts.map((draft) => put(this.store, "transactions", undefined, draft, "Manual entry")) };
        });
    }

    changeTransaction(requestId: string, change: TransactionChange) {
        return this.store.once(requestId, "change transaction", change, () => {
            const previous = current(byId(this.transactions, change.id, "transaction"), change.expectedVersion);
            requireFinance(previous.status === "posted", "The transaction is already voided");
            requireFinance(!this.statements.some((line) => line.transactionId === previous.id && line.status === "matched"),
                "Reopen matching statement lines before changing this transaction");
            const next = change.action === "void" ? { ...previous, status: "voided" as const }
                : { ...change.transaction, status: "posted" as const, recurringId: previous.recurringId, occurrence: previous.occurrence };
            if (change.action === "replace") {
                const sameReferences = previous.kind === next.kind && previous.accountId === next.accountId
                    && previous.destinationId === next.destinationId && previous.categoryId === next.categoryId;
                this.validateMovement(next, !sameReferences);
                this.checkDuplicates([next], !!change.allowIdentical || identity(previous) === identity(next), previous.id);
            }
            const staged = { ...next, id: previous.id };
            this.validateRefunds(this.transactions.map((tx) => tx.id === previous.id ? staged : tx));
            return { transaction: put(this.store, "transactions", previous, next, change.reason) };
        });
    }

    configure<K extends Catalog>(requestId: string, kind: K, data: Row<K>, change?: { id: string; expectedVersion: number }) {
        return this.store.once(requestId, "configure", { kind, data, change }, () => {
            const rows = this.store.rows(kind);
            const previous = change && current(byId(rows, change.id, kind), change.expectedVersion);
            if (kind === "accounts" || kind === "categories") {
                requireFinance(!rows.some((row) => row.id !== previous?.id && normalized(row.title) === normalized(data.title)),
                    "A record with that name already exists");
                if (previous) {
                    const next = data as Row<"accounts" | "categories">;
                    requireFinance(next.kind === (previous as Row<"accounts" | "categories">).kind, "The type is fixed after creation");
                }
            }
            switch (kind) {
                case "accounts": {
                    const account = data as Row<"accounts">;
                    const old = previous as Entry<Account> | undefined;
                    if (old) {
                        const used = this.transactions.some((tx) => tx.accountId === old.id || tx.destinationId === old.id)
                            || this.statements.some((line) => line.accountId === old.id);
                        requireFinance(!used || (old.openingDate === account.openingDate && old.openingMinor === account.openingMinor),
                            "The opening balance and date are fixed once an account has movements or statement lines");
                        requireFinance(account.active || this.store.defaultAccountId !== old.id, "Choose a new default account before deactivating this one");
                    }
                    break;
                }
                case "budgets": {
                    const budget = data as Row<"budgets">;
                    requireFinance(byId(this.categories, budget.categoryId, "category").kind === "expense", "A budget requires an expense category");
                    requireFinance(!budget.active || !this.budgets.some((row) => row.id !== previous?.id && row.active
                        && row.categoryId === budget.categoryId && row.period === budget.period), "An active budget already covers this category and period");
                    break;
                }
                case "goals": {
                    const goal = data as Row<"goals">;
                    requireFinance(byId(this.accounts, goal.accountId, "account").kind === "savings", "A goal requires a savings account");
                    requireFinance(!goal.active || !this.goals.some((row) => row.id !== previous?.id && row.active && row.accountId === goal.accountId),
                        "This savings account already funds an active goal");
                    break;
                }
                case "recurring": {
                    const rule = data as Row<"recurring">;
                    requireFinance(!rule.endDate || rule.endDate >= rule.startDate, "End date must be on or after the start date");
                    this.validateMovement({ ...rule, date: rule.startDate }, rule.active);
                    break;
                }
            }
            return { row: put(this.store, kind, previous, data, change ? "Configuration updated" : "Configuration created") };
        });
    }

    setDefault(requestId: string, accountId: string) {
        return this.store.once(requestId, "set default account", { accountId }, () => {
            const account = byId(this.accounts, accountId, "account");
            requireFinance(account.active, "Use an active default account");
            const previous = this.store.defaultAccountId;
            this.store.setDefaultAccount(accountId);
            this.store.audit("set default account", accountId, "Default account changed", previous, accountId);
            return { defaultAccountId: accountId };
        });
    }

    query(filter: TransactionFilter) {
        if (filter.range) checkRange(filter.range);
        const search = filter.search ? normalized(filter.search) : undefined;
        const rows = this.transactions.filter((tx) =>
            (!filter.id || tx.id === filter.id)
            && (!filter.range || (tx.date >= filter.range.from && tx.date <= filter.range.through))
            && (!filter.accountId || tx.accountId === filter.accountId || tx.destinationId === filter.accountId)
            && (!filter.categoryId || tx.categoryId === filter.categoryId)
            && (!filter.kind || tx.kind === filter.kind)
            && (filter.status === "all" || tx.status === (filter.status ?? "posted"))
            && (!search || normalized(`${tx.title} ${tx.memo ?? ""}`).includes(search)))
            .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
        return { total: rows.length, items: rows.slice(filter.offset, filter.offset + filter.limit) };
    }

    history(id: string, offset: number, limit: number) {
        const rows = [this.transactions, this.accounts, this.categories, this.budgets, this.goals, this.recurring, this.statements].flat();
        requireFinance(rows.some((row) => row.id === id), "Unknown finance record ID");
        return this.store.history(id, offset, limit);
    }

    report(input: ReportInput): FinanceReport {
        requireFinance(!input.range || (!input.period && !input.anchor), "Use a custom range or a calendar period");
        const range = checkRange(input.range ?? periodRange(input.anchor ?? this.today, input.period ?? "month"));
        const span = daysBetween(range.from, range.through);
        const groupBy: FinancePeriod = input.groupBy ?? (span <= 62 ? "day" : span <= 740 ? "month" : "year");
        const daysPerGroup = { day: 1, week: 7, month: 28, year: 365 }[groupBy];
        requireFinance(span / daysPerGroup <= 400, "Use a coarser grouping for a report of this length");
        const breakdown = aggregate(this.transactions, range, groupBy);
        const balances = new Map(this.accounts.map((account) => [account.id,
            account.openingDate <= range.through ? BigInt(account.openingMinor) : 0n]));
        for (const tx of this.transactions) {
            if (tx.status !== "posted" || tx.date > range.through) continue;
            for (const [accountId, amount] of postings(tx)) {
                balances.set(accountId, (balances.get(accountId) ?? 0n) + BigInt(amount));
            }
        }
        const categoryTitles = new Map(this.categories.map((category) => [category.id, category.title]));
        const budgets = this.budgets.filter((budget) => budget.active && budget.startDate <= range.through).map((budget) => {
            const period = periodRange(range.through, budget.period);
            const window = { from: budget.startDate > period.from ? budget.startDate : period.from, through: range.through };
            const spent = this.transactions.reduce((total, tx) => {
                if (tx.status !== "posted" || tx.categoryId !== budget.categoryId || tx.date < window.from || tx.date > window.through) return total;
                if (tx.kind === "expense") return total + BigInt(tx.amountMinor);
                if (tx.kind === "refund") return total - BigInt(tx.amountMinor);
                return total;
            }, 0n);
            return { ...window, id: budget.id, title: budget.title, limitMinor: budget.limitMinor, spentMinor: safeMinor(spent) };
        });
        return {
            ...range, ...breakdown, currency: this.store.currency, minorDigits: this.store.minorDigits,
            timezone: this.store.timezone, today: this.today, groupBy, collections: this.store.collectionIds,
            categories: breakdown.categories.map((entry) => ({ ...entry, title: categoryTitles.get(entry.id) ?? entry.id }))
                .sort((a, b) => b.netSpendingMinor - a.netSpendingMinor),
            accounts: this.accounts.filter((account) => account.openingDate <= range.through)
                .map(({ id, title, kind, active }) => ({ id, title, kind, active, balanceMinor: safeMinor(balances.get(id)!) })),
            netBalanceMinor: safeMinor([...balances.values()].reduce((sum, value) => sum + value, 0n)),
            budgets,
            goals: this.goals.filter((goal) => goal.active).map(({ id, title, targetMinor, accountId, targetDate }) => ({
                id, title, targetMinor, targetDate, savedMinor: safeMinor(balances.get(accountId) ?? 0n)
            })),
            pendingStatements: this.statements.filter((line) => line.status === "pending" && line.date >= range.from && line.date <= range.through).length
        };
    }

    due(range: FinanceRange, ruleId?: string) {
        checkRange(range);
        requireFinance(daysBetween(range.from, range.through) <= 366, "Preview at most one year at a time");
        if (ruleId) byId(this.recurring, ruleId, "recurring rule");
        const seen = new Set(this.transactions.filter((tx) => tx.recurringId && tx.occurrence)
            .map((tx) => `${tx.recurringId}:${tx.occurrence}`));
        return this.recurring.filter((rule) => rule.active && (!ruleId || rule.id === ruleId))
            .flatMap((rule) => occurrences(rule, range)
                .filter((date) => !seen.has(`${rule.id}:${date}`))
                .map((date) => ({ ruleId: rule.id, date, title: rule.title, amountMinor: rule.amountMinor })))
            .sort((a, b) => a.date.localeCompare(b.date) || a.ruleId.localeCompare(b.ruleId));
    }

    postRecurring(requestId: string, range: FinanceRange, ruleId?: string) {
        return this.store.once(requestId, "post recurring", { range, ruleId }, () => {
            requireFinance(range.through <= this.today, "Only due occurrences can be posted");
            const due = this.due(range, ruleId);
            requireFinance(due.length <= MAX_BATCH, "Use a shorter range to post up to 200 occurrences");
            const drafts = due.map(({ ruleId, date }): PostedTransaction => {
                const rule = byId(this.recurring, ruleId, "recurring rule");
                const { title, amountMinor, accountId, destinationId, categoryId, memo, kind } = rule;
                const tx = { title, amountMinor, accountId, destinationId, categoryId, memo, kind, date };
                this.validateMovement(tx, true);
                return { ...tx, status: "posted", recurringId: ruleId, occurrence: date };
            });
            this.checkDuplicates(drafts, false);
            return { transactions: drafts.map((tx) => put(this.store, "transactions", undefined, tx, "Recurring payment posted")) };
        });
    }

    importStatement(requestId: string, accountId: string, lines: StatementInput[]) {
        return this.store.once(requestId, "import statement", { accountId, lines }, () => {
            const account = byId(this.accounts, accountId, "account");
            requireFinance(lines.length > 0 && lines.length <= MAX_BATCH, "Import 1 to 200 statement lines per batch");
            const known = new Map(this.statements.filter((line) => line.accountId === accountId).map((line) => [line.externalId, line]));
            const unique = new Map<string, StatementInput>();
            for (const line of lines) {
                requireFinance(line.date >= account.openingDate, "Statement date is before the account opening date");
                const existing = known.get(line.externalId) ?? unique.get(line.externalId);
                requireFinance(!existing || (existing.date === line.date && existing.signedMinor === line.signedMinor && existing.title === line.title),
                    "A statement ID already has different data for this account");
                unique.set(line.externalId, line);
            }
            const items = [...unique.values()].map((line) => {
                const existing = known.get(line.externalId);
                return existing ?? put(this.store, "statements", undefined, { ...line, accountId, status: "pending" }, "Statement imported");
            });
            return { items, created: items.filter((item) => !known.has(item.externalId)).length };
        });
    }

    private matches(line: Statement, tx: PostedTransaction) {
        return tx.status === "posted" && Math.abs(daysBetween(tx.date, line.date)) <= 3
            && postings(tx).some(([accountId, signedMinor]) => accountId === line.accountId && signedMinor === line.signedMinor);
    }

    statementRows(accountId: string | undefined, status: Statement["status"] | "all", offset: number, limit: number) {
        const claimed = new Set(this.statements.filter((row) => row.status === "matched")
            .map((row) => `${row.accountId}:${row.transactionId}`));
        const rows = this.statements.filter((row) => (!accountId || row.accountId === accountId) && (status === "all" || row.status === status))
            .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
        return {
            total: rows.length,
            items: rows.slice(offset, offset + limit).map((row) => ({
                ...row,
                candidates: row.status === "pending" ? this.transactions.filter((tx) => !claimed.has(`${row.accountId}:${tx.id}`)
                    && this.matches(row, tx)).slice(0, 20).map(({ id, title, date }) => ({ id, title, date })) : []
            }))
        };
    }

    compareClosingBalance(accountId: string, closingDate: string, closingMinor: number) {
        const account = byId(this.accounts, accountId, "account");
        requireFinance(closingDate >= account.openingDate, "Closing date is before the account opening date");
        let balance = BigInt(account.openingMinor);
        for (const tx of this.transactions) {
            if (tx.status !== "posted" || tx.date > closingDate) continue;
            for (const [id, amount] of postings(tx)) {
                if (id === accountId) balance += BigInt(amount);
            }
        }
        const pending = this.statements.filter((row) => row.accountId === accountId && row.date <= closingDate && row.status === "pending").length;
        return {
            accountId, closingDate, closingMinor, ledgerMinor: safeMinor(balance),
            differenceMinor: safeMinor(balance - BigInt(closingMinor)), pending
        };
    }

    resolveStatement(requestId: string, change: StatementResolution) {
        return this.store.once(requestId, "resolve statement", change, () => {
            const previous = current(byId(this.statements, change.id, "statement line"), change.expectedVersion);
            if (change.action === "reopen") {
                requireFinance(previous.status !== "pending", "This line is already pending");
                return {
                    line: put(this.store, "statements", previous, { ...previous, status: "pending", transactionId: undefined }, change.reason)
                };
            }
            requireFinance(previous.status === "pending", "Reopen this line before resolving it again");
            if (change.action === "ignore") {
                return { line: put(this.store, "statements", previous, { ...previous, status: "ignored" }, change.reason) };
            }
            let transaction: Entry<PostedTransaction>;
            if (change.action === "match") {
                transaction = byId(this.transactions, change.transactionId, "transaction");
                requireFinance(this.matches(previous, transaction), "A match requires the same account, signed amount, and a date within three days");
                requireFinance(!this.statements.some((line) => line.accountId === previous.accountId
                    && line.status === "matched" && line.transactionId === transaction.id),
                "Another line for this account already matches the transaction");
            } else {
                requireFinance(change.action === "post", "Unknown statement resolution");
                const draft = { ...change.transaction, status: "posted" } as const;
                this.validateMovement(draft, true);
                requireFinance(this.matches(previous, draft), "This entry does not match the statement amount, account and date");
                requireFinance(change.allowIdentical || !this.transactions.some((tx) => this.matches(previous, tx) && !this.statements.some((line) =>
                    line.accountId === previous.accountId && line.status === "matched" && line.transactionId === tx.id)),
                "An existing transaction matches this line. Review and match it before posting a new entry");
                this.checkDuplicates([draft], !!change.allowIdentical);
                this.validateRefunds([...this.transactions, draft]);
                transaction = put(this.store, "transactions", undefined, draft, "Posted from statement");
            }
            return {
                line: put(this.store, "statements", previous, { ...previous, status: "matched", transactionId: transaction.id }, "Statement matched"),
                transaction
            };
        });
    }
}
