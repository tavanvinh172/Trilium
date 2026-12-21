export const FINANCE_COLLECTION_LABEL = "personalFinanceCollection";
export const FINANCE_RECORD_LABEL = "financeRecord";
export const FINANCE_ROOT_LABEL = "personalFinanceLedger";

export const financePeriods = ["day", "week", "month", "year"] as const;
export type FinancePeriod = typeof financePeriods[number];
export const financeCollections = [
    "transactions", "accounts", "categories", "budgets", "goals", "recurring", "statements", "history"
] as const;
export type FinanceCollection = typeof financeCollections[number];

export interface FinanceRange {
    from: string;
    through: string;
}

export interface FinanceTotals {
    incomeMinor: number;
    expenseMinor: number;
    refundsMinor: number;
    netSpendingMinor: number;
    netCashFlowMinor: number;
    count: number;
}

export interface FinanceReport extends FinanceRange {
    currency: string;
    minorDigits: number;
    timezone: string;
    today: string;
    groupBy: FinancePeriod;
    collections: Record<FinanceCollection, string>;
    totals: FinanceTotals;
    series: (FinanceTotals & { date: string })[];
    categories: { id: string; title: string; netSpendingMinor: number }[];
    accounts: { id: string; title: string; kind: string; balanceMinor: number; active: boolean }[];
    netBalanceMinor: number;
    budgets: (FinanceRange & { id: string; title: string; limitMinor: number; spentMinor: number })[];
    goals: { id: string; title: string; targetMinor: number; savedMinor: number; targetDate?: string }[];
    pendingStatements: number;
}
