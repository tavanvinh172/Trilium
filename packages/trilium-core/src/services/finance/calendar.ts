import type { FinancePeriod, FinanceRange } from "@triliumnext/commons/src/lib/finance.js";

import { type Recurring, requireFinance } from "./model.js";

const DAY_MS = 86_400_000;
const MAX_DATE = "9999-12-31";

function iso(value: Date) {
    return value.getUTCFullYear() > 9999 ? MAX_DATE : value.toISOString().slice(0, 10);
}

function utc(date: string) {
    return new Date(`${date}T00:00:00Z`);
}

export function daysBetween(from: string, through: string) {
    return (utc(through).getTime() - utc(from).getTime()) / DAY_MS;
}

export function addDays(date: string, days: number) {
    return iso(new Date(utc(date).getTime() + days * DAY_MS));
}

export function todayIn(timezone: string, now = new Date()) {
    const parts = new Intl.DateTimeFormat("en", {
        timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit"
    }).formatToParts(now);
    const part = (type: string) => parts.find((entry) => entry.type === type)?.value;
    return `${part("year")}-${part("month")}-${part("day")}`;
}

export function periodRange(date: string, period: FinancePeriod): FinanceRange {
    const year = Number(date.slice(0, 4));
    const month = Number(date.slice(5, 7));
    switch (period) {
        case "day": return { from: date, through: date };
        case "week": {
            const from = addDays(date, -((utc(date).getUTCDay() + 6) % 7));
            return { from, through: addDays(from, 6) };
        }
        case "month": return { from: `${date.slice(0, 7)}-01`, through: iso(new Date(Date.UTC(year, month, 0))) };
        case "year": return { from: `${year}-01-01`, through: `${year}-12-31` };
    }
}

export function checkRange(range: FinanceRange) {
    requireFinance(range.from <= range.through, "from must be on or before through");
    return range;
}

/** Compute from the original day each time so Jan 31 → Feb 28 → Mar 31. */
export function occurrenceAt(rule: Recurring, index: number): string | null {
    const [year, month, day] = rule.startDate.split("-").map(Number);
    if (rule.frequency === "weekly") {
        const result = new Date(utc(rule.startDate).getTime() + index * 7 * DAY_MS);
        return result.getUTCFullYear() > 9999 ? null : iso(result);
    }
    const months = (month - 1) + index * (rule.frequency === "yearly" ? 12 : 1);
    if (year + Math.floor(months / 12) > 9999) return null;
    const lastDay = new Date(Date.UTC(year, months + 1, 0)).getUTCDate();
    return iso(new Date(Date.UTC(year, months, Math.min(lastDay, day))));
}

export function occurrences(rule: Recurring, range: FinanceRange) {
    const end = rule.endDate && rule.endDate < range.through ? rule.endDate : range.through;
    if (rule.startDate > end || range.from > end) return [];

    const months = (Number(range.from.slice(0, 4)) - Number(rule.startDate.slice(0, 4))) * 12
        + Number(range.from.slice(5, 7)) - Number(rule.startDate.slice(5, 7));
    const index = rule.frequency === "weekly" ? Math.floor(daysBetween(rule.startDate, range.from) / 7)
        : Math.floor(months / (rule.frequency === "yearly" ? 12 : 1));
    const result: string[] = [];
    for (let i = Math.max(0, index); ; i++) {
        const date = occurrenceAt(rule, i);
        if (!date || date > end) break;
        if (date >= range.from) result.push(date);
    }
    return result;
}
