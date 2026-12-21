import {
    FINANCE_COLLECTION_LABEL, FINANCE_RECORD_LABEL, FINANCE_ROOT_LABEL, financeCollections, type FinanceCollection
} from "@triliumnext/commons/src/lib/finance.js";
import { z } from "zod";

import becca from "../../becca/becca.js";
import type BNote from "../../becca/entities/bnote.js";
import { buildPromotedDefinition } from "../import/collection_utils.js";
import { isExcludedFromLlm } from "../llm/tools/helpers.js";
import noteService, { type NoteParams } from "../notes.js";
import {
    accountSchema, budgetSchema, categorySchema, date, type Entry, FinanceError, goalSchema, id,
    recurringSchema, requireFinance, statementSchema, transactionSchema, version
} from "./model.js";

const RECORD = FINANCE_RECORD_LABEL;
const VERSION = "financeVersion";
const REQUEST = "financeRequestId";
const DEFAULT_ACCOUNT = "financeDefaultAccount";
const postedSchema = transactionSchema.extend({
    status: z.enum(["posted", "voided"]), recurringId: id.optional(), occurrence: date.optional()
});

type Column = [field: string, alias: string, type?: "number" | "date" | "boolean" | "relation" | "textarea"];
type RowCollection = Exclude<FinanceCollection, "history">;

interface Rows {
    accounts: z.output<typeof accountSchema>;
    categories: z.output<typeof categorySchema>;
    budgets: z.output<typeof budgetSchema>;
    goals: z.output<typeof goalSchema>;
    recurring: z.output<typeof recurringSchema>;
    transactions: z.output<typeof postedSchema>;
    statements: z.output<typeof statementSchema>;
}

export type Row<K extends RowCollection> = Rows[K];

const definitions: { [K in RowCollection]: { schema: z.ZodType<Row<K>>; columns: Column[] } } = {
    accounts: { schema: accountSchema, columns: [
        ["kind", "Account type"], ["openingDate", "Opening date", "date"], ["openingMinor", "Opening balance (minor)", "number"],
        ["active", "Active", "boolean"]
    ] },
    categories: { schema: categorySchema, columns: [["kind", "Category type"], ["active", "Active", "boolean"]] },
    budgets: { schema: budgetSchema, columns: [
        ["categoryId", "Category", "relation"], ["startDate", "Starts", "date"], ["period", "Period"],
        ["limitMinor", "Limit (minor)", "number"], ["active", "Active", "boolean"]
    ] },
    goals: { schema: goalSchema, columns: [
        ["accountId", "Account", "relation"], ["targetMinor", "Target (minor)", "number"], ["targetDate", "Target date", "date"],
        ["active", "Active", "boolean"]
    ] },
    transactions: { schema: postedSchema, columns: [
        ["date", "Date", "date"], ["kind", "Transaction type"], ["amountMinor", "Amount (minor)", "number"],
        ["accountId", "Account", "relation"], ["destinationId", "Destination", "relation"], ["categoryId", "Category", "relation"],
        ["refundOfId", "Original expense", "relation"], ["memo", "Memo", "textarea"], ["status", "Status"],
        ["recurringId", "Recurring rule", "relation"], ["occurrence", "Scheduled date", "date"]
    ] },
    recurring: { schema: recurringSchema, columns: [
        ["frequency", "Frequency"], ["startDate", "Starts", "date"], ["endDate", "Ends", "date"],
        ["kind", "Transaction type"], ["amountMinor", "Amount (minor units)", "number"], ["accountId", "Account", "relation"],
        ["destinationId", "Destination", "relation"], ["categoryId", "Category", "relation"], ["memo", "Memo", "textarea"],
        ["active", "Active", "boolean"]
    ] },
    statements: { schema: statementSchema, columns: [
        ["date", "Booking date", "date"], ["signedMinor", "Signed amount (minor)", "number"], ["externalId", "Statement ID"],
        ["accountId", "Account", "relation"], ["status", "Status"], ["transactionId", "Transaction", "relation"]
    ] }
};

const historyColumns: Column[] = [
    ["recordId", "Record", "relation"], ["action", "Action"], ["changedAt", "Changed at (UTC)"], ["reason", "Reason"]
];

export const collectionTitles: Record<FinanceCollection, string> = {
    transactions: "Transactions", accounts: "Accounts", categories: "Categories", budgets: "Budgets",
    goals: "Savings Goals", recurring: "Recurring Payments", statements: "Bank Statements", history: "Finance History"
};

function attrName(field: string) {
    const name = field.replace(/Id$/, "");
    return `finance${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

function attributeType(column: Column) {
    return column[2] === "relation" ? "relation" : "label";
}

type StoredAttribute = NonNullable<NoteParams["attributes"]>[number];
function attribute(name: string, value: string, type: StoredAttribute["type"] = "label", isInheritable = false): StoredAttribute {
    return { type, name, value, isInheritable };
}

function createNote(parentNoteId: string, title: string, type: NoteParams["type"], attributes: StoredAttribute[], content = "") {
    return noteService.createNewNote({
        parentNoteId, title, type, attributes, content, ...(type === "code" && { mime: "application/json" })
    }).note;
}

function columnDefinitions(columns: Column[]) {
    return columns.map((column) => {
        const [field, alias, type] = column;
        return attribute(`${attributeType(column)}:${attrName(field)}`, buildPromotedDefinition({
            alias, multiplicity: "single", labelType: type === "relation" ? undefined : type
        }), "label", true);
    });
}

function available(note: BNote, forLlm: boolean) {
    requireFinance(!note.isProtected && note.isContentAvailable() && (!forLlm || !isExcludedFromLlm(note)),
        "The finance ledger contains inaccessible records");
}

function findRoot(forLlm: boolean) {
    const roots = becca.findAttributes("label", FINANCE_ROOT_LABEL)
        .map(({ noteId }) => becca.getNote(noteId))
        .filter((note) => note?.getOwnedLabelValue(FINANCE_ROOT_LABEL) === "1");
    requireFinance(roots.length <= 1, "More than one Personal Finance ledger was found");
    const root = roots[0];
    if (root) available(root, forLlm);
    return root;
}

function owned(note: BNote, type: "label" | "relation", name: string) {
    const attrs = note.getOwnedAttributes(type, name);
    requireFinance(attrs.length <= 1, `Duplicate finance property on note ${note.noteId}`);
    return attrs[0]?.value;
}

function readColumn(note: BNote, column: Column) {
    const raw = owned(note, attributeType(column), attrName(column[0]));
    if (raw === undefined) return undefined;
    if (column[2] === "number") return /^-?\d+$/.test(raw) ? Number(raw) : NaN;
    if (column[2] === "boolean") {
        requireFinance(raw === "true" || raw === "false", `Invalid finance property on note ${note.noteId}`);
        return raw === "true";
    }
    return raw;
}

function readRow<K extends RowCollection>(note: BNote, kind: K): Entry<Row<K>> {
    const { schema, columns } = definitions[kind];
    const values: Record<string, unknown> = { title: note.getTitleOrProtected() };
    for (const column of columns) values[column[0]] = readColumn(note, column);
    const parsed = schema.safeParse(values);
    const revision = version.safeParse(Number(owned(note, "label", VERSION)));
    requireFinance(parsed.success && revision.success, `Invalid finance record ${note.noteId}`);
    return { ...parsed.data, id: note.noteId, version: revision.data };
}

function recordAttrs<K extends RowCollection>(kind: K, data: Row<K>) {
    const input = data as Record<string, unknown>;
    return definitions[kind].columns.flatMap((column) => {
        const value = input[column[0]];
        return value === undefined ? [] : [attribute(attrName(column[0]), String(value), attributeType(column))];
    });
}

export class FinanceStore {
    readonly collections: Record<FinanceCollection, BNote>;
    readonly currency: string;
    readonly timezone: string;
    readonly minorDigits: number;

    static open(forLlm: boolean): FinanceStore | null {
        const root = findRoot(forLlm);
        return root ? new FinanceStore(root, forLlm) : null;
    }

    static initialize(currency: string, timezone: string) {
        const existing = FinanceStore.open(true);
        if (existing) {
            requireFinance(existing.currency === currency && existing.timezone === timezone,
                "Personal Finance is already initialized with a different currency or timezone");
            return existing;
        }
        requireFinance(Intl.supportedValuesOf("currency").includes(currency), "Choose a supported ISO 4217 currency");
        try {
            new Intl.DateTimeFormat("en", { timeZone: timezone });
        } catch {
            throw new FinanceError("Choose a valid IANA timezone");
        }
        const root = createNote("root", "Personal Finance", "book", [
            attribute(FINANCE_ROOT_LABEL, "1"), attribute("viewType", "dashboard"),
            attribute("financeCurrency", currency), attribute("financeTimezone", timezone), attribute("readOnly", "", "label", true)
        ]);
        for (const kind of financeCollections) {
            const columns = kind === "history" ? historyColumns : definitions[kind].columns;
            createNote(root.noteId, collectionTitles[kind], "book", [
                attribute(FINANCE_COLLECTION_LABEL, kind), attribute("viewType", "table"), ...columnDefinitions(columns)
            ]);
        }
        const store = new FinanceStore(root, true);
        const cash = store.insert("accounts", { title: "Tiền mặt", kind: "cash", openingDate: "1900-01-01", openingMinor: 0, active: true });
        root.setRelation(DEFAULT_ACCOUNT, cash.id);
        for (const title of ["Ăn uống", "Cà phê", "Đi lại", "Mua sắm", "Nhà ở", "Chi khác"]) {
            store.insert("categories", { title, kind: "expense", active: true });
        }
        for (const title of ["Lương", "Thu nhập khác"]) {
            store.insert("categories", { title, kind: "income", active: true });
        }
        return store;
    }

    private constructor(readonly root: BNote, private readonly forLlm: boolean) {
        this.currency = root.getOwnedLabelValue("financeCurrency") ?? "";
        this.timezone = root.getOwnedLabelValue("financeTimezone") ?? "";
        this.minorDigits = new Intl.NumberFormat("en", { style: "currency", currency: this.currency }).resolvedOptions().maximumFractionDigits ?? 0;
        const children = root.getChildNotes();
        this.collections = Object.fromEntries(financeCollections.map((kind) => {
            const notes = children.filter((child) => child.getOwnedLabelValue(FINANCE_COLLECTION_LABEL) === kind);
            requireFinance(notes.length === 1, `Missing or duplicate finance collection: ${kind}`);
            available(notes[0], forLlm);
            return [kind, notes[0]];
        })) as Record<FinanceCollection, BNote>;
    }

    get collectionIds() {
        return Object.fromEntries(financeCollections.map((kind) => [kind, this.collections[kind].noteId])) as Record<FinanceCollection, string>;
    }

    get defaultAccountId() {
        return this.root.getOwnedRelationValue(DEFAULT_ACCOUNT);
    }

    setDefaultAccount(accountId: string) {
        this.root.setRelation(DEFAULT_ACCOUNT, accountId);
    }

    rows<K extends RowCollection>(kind: K): Entry<Row<K>>[] {
        return this.collections[kind].getChildNotes().flatMap((note) => {
            if (note.getOwnedLabelValue(RECORD) !== kind) return [];
            available(note, this.forLlm);
            return [readRow(note, kind)];
        });
    }

    insert<K extends RowCollection>(kind: K, data: Row<K>): Entry<Row<K>> {
        const note = createNote(this.collections[kind].noteId, data.title, "text", [
            attribute(RECORD, kind), attribute(VERSION, "1"), ...recordAttrs(kind, data)
        ]);
        return readRow(note, kind);
    }

    replace<K extends RowCollection>(kind: K, previous: Entry<Row<K>>, data: Row<K>) {
        const note = becca.getNote(previous.id);
        requireFinance(note, "Finance record was removed");
        if (note.title !== data.title) {
            note.title = data.title;
            note.save();
            noteService.triggerNoteTitleChanged(note);
        }
        const values = new Map(recordAttrs(kind, data).map(({ name, value }) => [name, value]));
        for (const column of definitions[kind].columns) {
            const name = attrName(column[0]);
            const value = values.get(name);
            if (value === undefined) note.removeAttribute(attributeType(column), name);
            else note.setAttribute(attributeType(column), name, value);
        }
        note.setLabel(VERSION, String(previous.version + 1));
        return readRow(note, kind);
    }

    audit(action: string, recordId: string, reason: string, before: unknown, after: unknown) {
        const changedAt = new Date().toISOString();
        createNote(this.collections.history.noteId, `${action} · ${changedAt}`, "code", [
            attribute(RECORD, "history"), attribute(attrName("recordId"), recordId, "relation"),
            attribute(attrName("action"), action), attribute(attrName("reason"), reason), attribute(attrName("changedAt"), changedAt)
        ], JSON.stringify({ action, recordId, changedAt, reason, before, after }, null, 2));
    }

    history(recordId: string, offset: number, limit: number) {
        const rows = this.collections.history.getChildNotes().filter((note) => note.getOwnedLabelValue(RECORD) === "history"
            && note.getOwnedRelationValue(attrName("recordId")) === recordId).reverse();
        return {
            total: rows.length,
            items: rows.slice(offset, offset + limit).map((note) => {
                available(note, this.forLlm);
                const raw = note.getContent();
                requireFinance(typeof raw === "string", "Invalid finance history record");
                return { noteId: note.noteId, ...JSON.parse(raw) };
            })
        };
    }

    /** Receipts keep the request and original response for safe replay, even after later edits. */
    once<T extends object>(key: string, operation: string, input: unknown, run: () => T): T {
        const fingerprint = canonicalJson(input);
        const matches = becca.findAttributes("label", REQUEST).filter((attr) => {
            if (attr.value !== key) return false;
            const note = becca.getNote(attr.noteId);
            return note?.getOwnedLabelValue(RECORD) === "receipt"
                && note.getParentBranches().some(({ parentNoteId }) => parentNoteId === this.collections.history.noteId);
        });
        requireFinance(matches.length <= 1, "Conflicting finance operation receipts");
        if (matches.length) {
            const note = becca.getNote(matches[0].noteId)!;
            available(note, this.forLlm);
            const raw = note.getContent();
            requireFinance(typeof raw === "string", "Invalid finance operation receipt");
            const receipt = JSON.parse(raw);
            requireFinance(receipt.operation === operation && receipt.fingerprint === fingerprint,
                "requestId was already used with different input");
            return receipt.result as T;
        }
        const result = run();
        createNote(this.collections.history.noteId, "Operation receipt", "code", [
            attribute(RECORD, "receipt"), attribute(REQUEST, key), attribute("_hidden", "")
        ], JSON.stringify({ operation, fingerprint, result }));
        return result;
    }
}

export function canonicalJson(value: unknown): string {
    return JSON.stringify(value, (_key, child) => {
        if (!child || typeof child !== "object" || Array.isArray(child)) return child;
        return Object.fromEntries(Object.keys(child).sort().map((key) => [key, child[key]]));
    });
}
