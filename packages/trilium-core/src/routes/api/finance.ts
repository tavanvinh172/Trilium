import type { Request } from "../../http_interface.js";
import { Ledger } from "../../services/finance/ledger.js";
import { FinanceError, reportSchema } from "../../services/finance/model.js";
import { FinanceStore } from "../../services/finance/store.js";

export function summary(req: Request<{ noteId: string }>) {
    try {
        const store = FinanceStore.open(false);
        if (!store || store.root.noteId !== req.params.noteId) return [404, { error: "Personal Finance dashboard not found" }];
        const parsed = reportSchema.safeParse(req.body);
        if (!parsed.success) return [400, { error: "Invalid finance report dates or grouping" }];
        return new Ledger(store).report(parsed.data);
    } catch (error) {
        if (error instanceof FinanceError) return [400, { error: error.message }];
        throw error;
    }
}
