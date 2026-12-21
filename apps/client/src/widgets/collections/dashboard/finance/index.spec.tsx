import { financeCollections, type FinanceReport } from "@triliumnext/commons/src/lib/finance.js";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";

import type FNote from "../../../../entities/fnote";
import server from "../../../../services/server";
import FinanceDashboard from "./index";

vi.mock("../../../../services/i18n", async (importOriginal) => ({
    ...await importOriginal<typeof import("../../../../services/i18n")>(),
    t: (key: string) => key
}));
vi.mock("../../../../services/server", () => ({ default: { postWithSilentErrors: vi.fn() } }));
vi.mock("../../../react/NoteLink", () => ({ default: ({ title }: { title: string }) => <a href="#">{title}</a> }));
vi.mock("../../../react/hooks/events", () => ({ useTriliumEvent: vi.fn() }));
vi.mock("../../../../services/froca", () => ({ default: { getNoteFromCache: vi.fn() } }));

const container = document.createElement("div");

afterEach(async () => {
    await act(() => render(null, container));
    vi.resetAllMocks();
});

it("renders a live report and sends calendar and custom date filters to the server", async () => {
    const totals = { incomeMinor: 0, expenseMinor: 66000, refundsMinor: 0, netSpendingMinor: 66000, netCashFlowMinor: -66000, count: 2 };
    const report: FinanceReport = {
        from: "2025-08-01", through: "2025-08-31", today: "2025-08-01", timezone: "Asia/Ho_Chi_Minh",
        currency: "VND", minorDigits: 0, groupBy: "day", totals,
        collections: Object.fromEntries(financeCollections.map((name) => [name, name])) as FinanceReport["collections"],
        accounts: [{ id: "cash", title: "Tiền mặt", kind: "cash", balanceMinor: -66000, active: true }],
        categories: [{ id: "coffee", title: "Cà phê", netSpendingMinor: 39000 }],
        series: [{ date: "2025-08-01", ...totals }],
        netBalanceMinor: -66000, budgets: [], goals: [], pendingStatements: 0
    };
    const post = vi.mocked(server.postWithSilentErrors);
    post.mockResolvedValue(report);

    await act(async () => render(<FinanceDashboard note={{ noteId: "ledger", children: [] } as unknown as FNote}
        notePath="root/ledger" noteIds={[]} highlightedTokens={[]} media="screen" viewConfig={undefined}
        saveConfig={vi.fn()} onReady={vi.fn()} />, container));
    expect(post).toHaveBeenCalledWith("finance/ledger/summary", { period: "month", anchor: undefined });
    await act(async () => { await Promise.resolve(); });
    expect(container.textContent).toContain("Cà phê");
    expect(container.querySelector("ol li")?.getAttribute("aria-label")).toContain("2025-08-01");

    const select = container.querySelector("select")!;
    await act(async () => {
        select.value = "week";
        select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(post).toHaveBeenLastCalledWith("finance/ledger/summary", { period: "week", anchor: undefined });
    await act(async () => {
        select.value = "custom";
        select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(post).toHaveBeenLastCalledWith("finance/ledger/summary", { range: { from: "2025-08-01", through: "2025-08-31" } });
});
