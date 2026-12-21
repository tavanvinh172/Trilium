import "./index.css";

import {
    type FinanceCollection, type FinancePeriod, financePeriods,
    type FinanceRange, type FinanceReport} from "@triliumnext/commons/src/lib/finance.js";
import { useEffect, useState } from "preact/hooks";

import froca from "../../../../services/froca";
import { t } from "../../../../services/i18n";
import server from "../../../../services/server";
import { useTriliumEvent } from "../../../react/hooks/events";
import NoteLink from "../../../react/NoteLink";
import type { ViewModeProps } from "../../interface";

const navigation: FinanceCollection[] = ["transactions", "accounts", "categories", "budgets", "goals", "recurring", "statements", "history"];
const flows = ["incomeMinor", "expenseMinor", "refundsMinor"] as const;

export default function FinanceDashboard({ note, notePath, onReady, media }: ViewModeProps<object>) {
    const [period, setPeriod] = useState<FinancePeriod | "custom">("month");
    const [anchor, setAnchor] = useState("");
    const [range, setRange] = useState<FinanceRange>({ from: "", through: "" });
    const [customRange, setCustomRange] = useState<FinanceRange>();
    const [report, setReport] = useState<FinanceReport>();
    const [error, setError] = useState(false);
    const [loading, setLoading] = useState(true);
    const [refresh, setRefresh] = useState(0);

    useTriliumEvent("entitiesReloaded", ({ loadResults }) => {
        const parents = new Set([note.noteId, ...note.children]);
        const financeChanges = loadResults.getBranchRows().some((row) => !!row.parentNoteId && parents.has(row.parentNoteId))
            || loadResults.getAttributeRows().some((row) => row.name?.startsWith("finance"))
            || loadResults.getNoteReorderings().some((noteId) => parents.has(noteId))
            || [...parents].some((id) => !!loadResults.getEntityRow("notes", id))
            || (report && Object.values(report.collections).some((id) => froca.getNoteFromCache(id)
                ?.children.some((childId) => !!loadResults.getEntityRow("notes", childId))));
        if (financeChanges) setRefresh((value) => value + 1);
    });

    useEffect(() => {
        if (period === "custom" && !customRange) return;
        let active = true;
        const query = period === "custom" ? { range: customRange } : { period, anchor: anchor || undefined };
        setLoading(true);
        setError(false);
        void server.postWithSilentErrors<FinanceReport>(`finance/${note.noteId}/summary`, query).then((data) => {
            if (!active) return;
            setReport(data);
            setLoading(false);
        }).catch(() => {
            if (!active) return;
            setError(true);
            setLoading(false);
        });
        return () => { active = false; };
    }, [note.noteId, period, anchor, customRange, refresh]);

    useEffect(() => {
        if (media !== "print" || loading) return;
        if (error) onReady({ type: "error", message: t("finance.error") });
        else if (report) onReady({ type: "collection", ignoredNoteIds: [] });
    }, [loading, report, error, onReady, media]);

    return (
        <div className="finance-dashboard">
            {media !== "print" && <form className="finance-toolbar" aria-label={t("finance.filters")} onSubmit={(event) => {
                event.preventDefault();
                setCustomRange({ ...range });
            }}>
                <label>{t("finance.period")}
                    <select className="form-select" value={period} onChange={(event) => {
                        const value = event.currentTarget.value as typeof period;
                        if (value === "custom" && report) {
                            const current = { from: report.from, through: report.through };
                            setRange(current);
                            setCustomRange(current);
                        }
                        setPeriod(value);
                    }}>
                        {[...financePeriods, "custom"].map((value) => <option key={value} value={value}>{t(`finance.${value}`)}</option>)}
                    </select>
                </label>
                {period === "custom" ? <>
                    <label>{t("finance.from")}
                        <input className="form-control" type="date" required value={range.from} max={range.through || undefined}
                            onInput={(event) => setRange({ ...range, from: event.currentTarget.value })} />
                    </label>
                    <label>{t("finance.through")}
                        <input className="form-control" type="date" required value={range.through} min={range.from || undefined}
                            onInput={(event) => setRange({ ...range, through: event.currentTarget.value })} />
                    </label>
                    <button className="btn btn-primary" type="submit">{t("finance.apply")}</button>
                </> : (
                    <label>{t("finance.date")}
                        <input className="form-control" type="date" value={anchor || report?.today || ""}
                            onInput={(event) => setAnchor(event.currentTarget.value)} />
                    </label>
                )}
                <button className="btn btn-secondary" type="button" onClick={() => setRefresh((value) => value + 1)}>
                    {t("finance.refresh")}
                </button>
            </form>}
            {loading && <p role="status">{t("finance.loading")}</p>}
            {error && <p role="alert">{t("finance.error")}</p>}
            {report && !error && !loading && <Report report={report} notePath={notePath} />}
        </div>
    );
}

function Report({ report, notePath }: { report: FinanceReport; notePath: string }) {
    const format = minorFormatter(report);
    const { totals } = report;
    const metrics = [
        ["income", totals.incomeMinor], ["spending", totals.netSpendingMinor],
        ["refunds", totals.refundsMinor], ["cash-flow-total", totals.netCashFlowMinor], ["balance", report.netBalanceMinor]
    ] as const;
    return <>
        <p className="finance-range"><time>{report.from}</time> – <time>{report.through}</time> · {report.currency} · {report.timezone}</p>
        <dl className="finance-metrics">
            {metrics.map(([key, value]) => <div key={key} className="finance-panel">
                <dt>{t(`finance.${key}`)}</dt><dd>{format(value)}</dd>
            </div>)}
        </dl>
        <div className="finance-panels">
            <section className="finance-panel">
                <h2>{t("finance.cash-flow")}</h2>
                {totals.count ? <CashFlow report={report} format={format} /> : <p>{t("finance.no-transactions")}</p>}
            </section>
            <section className="finance-panel">
                <h2>{t("finance.by-category")}</h2>
                <AmountList rows={report.categories.map((item) => ({ ...item, amount: item.netSpendingMinor }))} format={format} />
            </section>
            <section className="finance-panel">
                <h2>{t("finance.accounts")}</h2>
                <AmountList rows={report.accounts.map((item) => ({ ...item, amount: item.balanceMinor }))} format={format} bars={false} />
            </section>
            <section className="finance-panel">
                <h2>{t("finance.budgets")}</h2>
                <ProgressList rows={report.budgets.map((item) => ({ ...item, amount: item.spentMinor, target: item.limitMinor }))} format={format} />
            </section>
            <section className="finance-panel">
                <h2>{t("finance.goals")}</h2>
                <ProgressList rows={report.goals.map((item) => ({ ...item, amount: item.savedMinor, target: item.targetMinor }))} format={format} />
            </section>
        </div>
        <nav className="finance-navigation" aria-label={t("finance.collections")}>
            {navigation.map((key) => (
                <NoteLink key={key} notePath={`${notePath}/${report.collections[key]}`} title={key === "statements"
                    ? t("finance.pending-statements", { count: report.pendingStatements }) : t(`finance.${key}`)} />
            ))}
        </nav>
    </>;
}

function minorFormatter(report: FinanceReport) {
    const formatter = new Intl.NumberFormat(undefined, { style: "currency", currency: report.currency });
    const decimal = new Intl.NumberFormat(undefined, { minimumIntegerDigits: Math.max(1, report.minorDigits), useGrouping: false });
    const unit = 10n ** BigInt(report.minorDigits);
    return (value: number) => {
        const amount = BigInt(value);
        const absolute = amount < 0n ? -amount : amount;
        const whole = absolute / unit;
        const signed = value < 0 ? (whole ? -whole : -0) : whole;
        return formatter.formatToParts(signed).map(({ type, value }) =>
            type === "fraction" ? decimal.format(absolute % unit) : value).join("");
    };
}

function CashFlow({ report, format }: { report: FinanceReport; format: (value: number) => string }) {
    const max = Math.max(1, ...report.series.flatMap((point) => flows.map((key) => point[key])));
    return <>
        <ul className="finance-legend">
            {flows.map((key) => <li key={key} className={`finance-${key}`}>{t(`finance.${key}`)}</li>)}
        </ul>
        <ol className="finance-flow-chart" aria-label={t("finance.cash-flow")}>
            {report.series.map((point) => {
                const description = flows.map((key) => `${t(`finance.${key}`)} ${format(point[key])}`).join(", ");
                const label = report.groupBy === "year" ? point.date.slice(0, 4)
                    : report.groupBy === "month" ? point.date.slice(0, 7) : point.date.slice(5);
                return <li key={point.date} tabIndex={0} aria-label={`${point.date}, ${description}`} title={`${point.date} · ${description}`}>
                    <div className="finance-flow-bars" aria-hidden="true">
                        {flows.map((key) => <span key={key} className={`finance-${key}`} style={{ height: `${point[key] / max * 100}%` }} />)}
                    </div>
                    <time dateTime={point.date}>{label}</time>
                </li>;
            })}
        </ol>
    </>;
}

interface AmountRow { id: string; title: string; amount: number }

function AmountList({ rows, format, bars = true }: { rows: AmountRow[]; format: (value: number) => string; bars?: boolean }) {
    if (!rows.length) return <p>{t("finance.empty")}</p>;
    const max = Math.max(1, ...rows.map((row) => Math.abs(row.amount)));
    return <ul className="finance-amounts">
        {rows.map(({ id, title, amount }) => <li key={id}>
            <span>{title}</span><strong>{format(amount)}</strong>
            {bars && <div className="finance-track" aria-hidden="true">
                <div className={amount < 0 ? "finance-refundsMinor" : "finance-expenseMinor"} style={{ width: `${Math.abs(amount) / max * 100}%` }} />
            </div>}
        </li>)}
    </ul>;
}

function ProgressList({ rows, format }: { rows: (AmountRow & { target: number })[]; format: (value: number) => string }) {
    if (!rows.length) return <p>{t("finance.empty")}</p>;
    return <ul className="finance-amounts">
        {rows.map(({ id, title, amount, target }) => <li key={id}>
            <span>{title}</span><strong>{format(amount)} / {format(target)}</strong>
            <progress max={target} value={Math.min(target, Math.max(0, amount))} aria-label={title} />
        </li>)}
    </ul>;
}
