/**
 * Importer for the structured Notion snapshot format (`format: "trilium-notion-snapshot"`).
 *
 * Unlike the HTML/zip importer, a snapshot carries the complete schema (including descriptions and
 * unused select options), typed cell values, relations, page bodies and raw Notion view configurations.
 * The import is idempotent: a re-run reuses the import root, collections, rows, placeholder notes and
 * saved-search notes (located by labels carrying their Notion ids) and only writes what changed.
 *
 * Every source id is kept as a label so a mapping attachment can point back from Trilium to Notion,
 * and an import report records anything that could not be represented losslessly (unresolved relations,
 * unsupported property types, malformed cells, missing timestamps) rather than dropping it silently.
 */

import { dayjs } from "@triliumnext/commons";
import { t } from "i18next";
import { type HTMLElement, parse } from "node-html-parser";

import type BNote from "../../../becca/entities/bnote.js";
import * as cls from "../../context.js";
import noteService from "../../notes.js";
import { sanitizeHtml } from "../../sanitizer.js";
import type TaskContext from "../../task_context.js";
import dateUtils from "../../utils/date.js";
import { buildPromotedDefinition, stripUrlScheme, toAttributeName } from "../collection_utils.js";
import { importedAttributeName, type ImportRules } from "../utils.js";
import {
    parseNotionSnapshot,
    type NotionSnapshot,
    type NotionSnapshotDataSource,
    type NotionSnapshotDatabase,
    type NotionSnapshotDateValue,
    type NotionSnapshotPage,
    type NotionSnapshotProperty,
    type NotionSnapshotView
} from "./snapshot.js";

type ValueType = "label" | "relation";
type LabelType = "text" | "textarea" | "number" | "boolean" | "select" | "date" | "datetime" | "time" | "url" | "email" | "phone" | "color";

interface ColumnPlan {
    property: NotionSnapshotProperty;
    kind: "title" | "label" | "relation";
    attrName: string;
    definitionName?: string;
    labelType?: LabelType;
    multiplicity: "single" | "multi";
    options?: string[];
    dateType?: "date" | "datetime";
    isEnd: boolean;
    sourcePropertyName: string;
    relationTargetDsId?: string;
    inverseRelation?: string;
    position: number;
    unsupportedType?: boolean;
}

interface DataSourcePlan {
    database: NotionSnapshotDatabase;
    ds: NotionSnapshotDataSource;
    columns: ColumnPlan[];
    columnsByPropertyName: Map<string, ColumnPlan>;
    columnsByAttrName: Map<string, ColumnPlan>;
    titleColumn?: ColumnPlan;
    managedNames: string[];
}

interface ImportWarning {
    code: string;
    message: string;
    dataSourceId?: string;
    pageId?: string;
    property?: string;
    value?: unknown;
}

interface ValueStats {
    nonEmpty: number;
    emptyString: number;
    nullCount: number;
    missing: number;
}

interface UnresolvedRelation {
    sourcePageId: string;
    sourceDataSourceId: string;
    property: string;
    targetPageId: string;
    targetDataSourceId?: string;
    placeholderNoteId: string;
}

interface RowState {
    note: BNote;
    plan: DataSourcePlan;
    page: NotionSnapshotPage;
    title: string;
    content: string;
    created: boolean;
    changed: boolean;
}

const RESERVED_ATTRIBUTE_NAMES = new Set([
    "title",
    "notionId",
    "notionUrl",
    "notionDatabaseId",
    "notionDataSourceId",
    "notionImportManaged",
    "notionManagedAttributeNames",
    "notionImportRoot",
    "notionImportAuxiliary",
    "notionUnresolvedReference",
    "notionUnresolvedTarget",
    "notionDataSourceDescription",
    "notionDataSourceUrl",
    "notionDatabaseUrl",
    "notionManagedDefinitionNames",
    "notionViewId",
    "notionViewName",
    "notionViewType",
    "notionViewGroupBy",
    "notionImportLastUpdatedKey",
    "collectionToolCreateKey",
    "collectionToolUpdateKey",
    "iconClass"
]);

const JSON_MIME = "application/json";
const UNRESOLVED_TITLE_PREFIX = "Unresolved: ";

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function normalizeNotionId(raw: unknown): string | undefined {
    if (typeof raw !== "string") {
        return undefined;
    }
    const withoutDashes = raw.replace(/-/g, "");
    const match = withoutDashes.match(/[0-9a-f]{32}/i);
    return match ? match[0].toLowerCase() : raw.trim() || undefined;
}

function parseJsonStringArray(value: string | undefined): string[] {
    if (!value) {
        return [];
    }
    try {
        const parsed: unknown = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    } catch {
        return [];
    }
}

function arraysEqualMultiset(a: string[], b: string[]) {
    if (a.length !== b.length) {
        return false;
    }
    const sortedA = [...a].sort();
    const sortedB = [...b].sort();
    return sortedA.every((value, index) => value === sortedB[index]);
}

function uniqueInOrder(values: string[]) {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const value of values) {
        if (!seen.has(value)) {
            seen.add(value);
            result.push(value);
        }
    }
    return result;
}

function setOwnedLabel(note: BNote, name: string, value: string): boolean {
    const attrs = note.getOwnedLabels(name);
    if (attrs.length === 1 && attrs[0].value === value) {
        return false;
    }
    let kept = false;
    let changed = false;
    for (const attr of attrs) {
        if (!kept && attr.value === value) {
            kept = true;
            continue;
        }
        attr.markAsDeleted();
        changed = true;
    }
    if (!kept) {
        note.addLabel(name, value);
        changed = true;
    }
    return changed;
}

function removeOwnedLabel(note: BNote, name: string): boolean {
    const attrs = note.getOwnedLabels(name);
    if (attrs.length === 0) {
        return false;
    }
    for (const attr of attrs) {
        attr.markAsDeleted();
    }
    return true;
}

function setOwnedRelation(note: BNote, name: string, targetNoteId: string): boolean {
    const attrs = note.getOwnedRelations(name);
    if (attrs.length === 1 && attrs[0].value === targetNoteId) {
        return false;
    }
    let kept = false;
    let changed = false;
    for (const attr of attrs) {
        if (!kept && attr.value === targetNoteId) {
            kept = true;
            continue;
        }
        attr.markAsDeleted();
        changed = true;
    }
    if (!kept) {
        note.addRelation(name, targetNoteId);
        changed = true;
    }
    return changed;
}

function setOwnedLabelIfPresent(note: BNote, name: string, value: string | undefined): boolean {
    if (value === undefined || value === "") {
        return removeOwnedLabel(note, name);
    }
    return setOwnedLabel(note, name, value);
}

function decodeAttachmentText(content: Uint8Array | string): string {
    return typeof content === "string" ? content : new TextDecoder().decode(content);
}

function saveJsonAttachment(note: BNote, title: string, data: unknown): boolean {
    const text = JSON.stringify(data, null, 2);
    const existing = note.getAttachmentByTitle(title);
    if (existing) {
        try {
            if (decodeAttachmentText(existing.getContent()) === text) {
                return false;
            }
        } catch {
            // A missing/undecodable blob is treated as needing a rewrite.
        }
    }
    note.saveAttachment({
        role: "file",
        mime: JSON_MIME,
        title,
        content: new TextEncoder().encode(text)
    }, "title");
    return true;
}

function findChildByOwnedLabel(parent: BNote, labelName: string, value: string, children?: BNote[]): BNote | undefined {
    const candidates = children ?? parent.getChildNotes();
    return candidates.find((child) => child.getOwnedLabels(labelName).some((attr) => attr.value === value));
}

function toUtcDateTime(value: string | null | undefined): string | undefined {
    if (!value) {
        return undefined;
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
        return undefined;
    }
    return dateUtils.utcDateTimeStr(parsed);
}

function escapeHtmlText(value: string) {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlAttribute(value: string) {
    return escapeHtmlText(value).replace(/"/g, "&quot;");
}

function replaceElements(root: HTMLElement, selector: string, replacer: (element: HTMLElement) => string | undefined) {
    for (const element of [...root.querySelectorAll(selector)]) {
        const replacement = replacer(element);
        if (replacement === undefined) {
            continue;
        }
        element.replaceWith(replacement);
    }
}

function normalizeNotionPageContent(content: string): string {
    const root = parse(content);
    replaceElements(root, "mention", (element) => {
        const url = element.getAttribute("url");
        const inner = element.innerHTML;
        return url ? `<a href="${escapeHtmlAttribute(url)}">${inner}</a>` : inner;
    });
    replaceElements(root, "date", (element) => {
        const start = element.getAttribute("start");
        return start ? `<time title="${escapeHtmlAttribute(start)}">${escapeHtmlText(start)}</time>` : undefined;
    });
    replaceElements(root, "toggle", (element) => {
        const lines = element.innerHTML.replace(/\r/g, "").split("\n");
        while (lines.length > 0 && lines[0].trim() === "") {
            lines.shift();
        }
        const summary = lines.shift()?.trim() ?? "";
        if (lines.length > 0 && lines[0].trim() === "") {
            lines.shift();
        }
        const body = lines.join("\n").trim();
        const summaryHtml = escapeHtmlText(parse(summary).text.replace(/\n/g, " "));
        const bodyHtml = body ? `<div>${body}</div>` : "";
        return `<details class="trilium-collapsible"><summary>${summaryHtml}</summary>${bodyHtml}</details>`;
    });
    return root.toString()
        .replace(/^### (.+)$/gm, "<h4>$1</h4>")
        .replace(/^## (.+)$/gm, "<h3>$1</h3>")
        .replace(/^# (.+)$/gm, "<h2>$1</h2>");
}

function parseNotionDateText(text: string): Date | undefined {
    const candidate = /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00` : text;
    const date = new Date(candidate);
    return Number.isNaN(date.getTime()) ? undefined : date;
}

function hasClockTime(text: string) {
    return /\d{1,2}:\d{2}/.test(text);
}

function formatDateValue(text: string, dateType: "date" | "datetime"): string | undefined {
    const date = parseNotionDateText(text);
    if (!date) {
        return undefined;
    }
    return dateType === "datetime"
        ? dayjs(date).format("YYYY-MM-DD[T]HH:mm")
        : dayjs(date).format("YYYY-MM-DD");
}

function toDateValue(value: unknown): NotionSnapshotDateValue | undefined {
    if (typeof value === "string") {
        return { start: value };
    }
    if (!isRecord(value)) {
        return undefined;
    }
    const start = asString(value.start);
    if (!start) {
        return undefined;
    }
    return {
        start,
        end: asString(value.end) ?? null,
        isDateTime: typeof value.isDateTime === "boolean" ? value.isDateTime : undefined
    };
}

function mapPropertyType(type: string): { kind: "label" | "relation" | "title"; labelType?: LabelType; multiplicity: "single" | "multi"; supportsOptions?: boolean } {
    switch (type) {
        case "title":
            return { kind: "title", multiplicity: "single" };
        case "text":
            return { kind: "label", labelType: "text", multiplicity: "single" };
        case "number":
            return { kind: "label", labelType: "number", multiplicity: "single" };
        case "select":
        case "status":
            return { kind: "label", labelType: "select", multiplicity: "single", supportsOptions: true };
        case "multi_select":
            return { kind: "label", labelType: "select", multiplicity: "multi", supportsOptions: true };
        case "date":
            return { kind: "label", labelType: "date", multiplicity: "single" };
        case "checkbox":
            return { kind: "label", labelType: "boolean", multiplicity: "single" };
        case "url":
            return { kind: "label", labelType: "url", multiplicity: "single" };
        case "email":
            return { kind: "label", labelType: "email", multiplicity: "single" };
        case "phone_number":
        case "phone":
            return { kind: "label", labelType: "phone", multiplicity: "single" };
        case "relation":
            return { kind: "relation", multiplicity: "multi" };
        case "people":
        case "person":
        case "files":
            return { kind: "label", labelType: "text", multiplicity: "multi" };
        default:
            return { kind: "label", labelType: "text", multiplicity: "single" };
    }
}

function matchDataSourceId(candidate: unknown, dataSourceIds: Set<string>): string | undefined {
    const raw = asString(candidate)?.trim();
    if (!raw) {
        return undefined;
    }
    if (dataSourceIds.has(raw)) {
        return raw;
    }
    const normalized = normalizeNotionId(raw);
    if (!normalized) {
        return undefined;
    }
    for (const id of dataSourceIds) {
        if (normalizeNotionId(id) === normalized) {
            return id;
        }
    }
    return undefined;
}

function resolveRelationTargetDataSource(prop: NotionSnapshotProperty, dataSourceIds: Set<string>): string | undefined {
    const relation = prop.relation;
    if (!relation) {
        return undefined;
    }
    const direct = matchDataSourceId(relation.dataSourceId, dataSourceIds);
    if (direct) {
        return direct;
    }
    if (relation.dataSourceUrl) {
        const match = relation.dataSourceUrl.match(/collection:\/\/([0-9a-f-]+)/i);
        const fromUrl = matchDataSourceId(match?.[1], dataSourceIds);
        if (fromUrl) {
            return fromUrl;
        }
    }
    return normalizeNotionId(relation.dataSourceId);
}

function allocateAttrName(baseName: string, used: Set<string>): string {
    let candidate = baseName || "unnamed";
    let suffix = 2;
    while (used.has(candidate) || RESERVED_ATTRIBUTE_NAMES.has(candidate)) {
        candidate = `${baseName || "unnamed"}${suffix++}`;
    }
    used.add(candidate);
    return candidate;
}

function buildDataSourcePlans(
    snapshot: NotionSnapshot,
    rules: ImportRules,
    warnings: ImportWarning[],
    dataSourceIds: Set<string>
): DataSourcePlan[] {
    const pagesByDataSource = new Map<string, NotionSnapshotPage[]>();
    for (const page of snapshot.pages) {
        const list = pagesByDataSource.get(page.dataSourceId) ?? [];
        list.push(page);
        pagesByDataSource.set(page.dataSourceId, list);
    }

    const plans: DataSourcePlan[] = [];

    for (const database of snapshot.databases) {
        for (const ds of database.dataSources) {
            const pages = pagesByDataSource.get(ds.id) ?? [];
            const usedNames = new Set<string>();
            const columns: ColumnPlan[] = [];
            const byProperty = new Map<string, ColumnPlan>();
            let titleColumn: ColumnPlan | undefined;
            let position = 0;

            for (const property of ds.properties) {
                const mapped = mapPropertyType(property.type);
                const propertyUsageType: ValueType = mapped.kind === "relation" ? "relation" : "label";
                const baseName = toAttributeName(property.name);
                const safeName = mapped.kind === "title"
                    ? "title"
                    : (importedAttributeName(propertyUsageType, baseName, rules) ?? baseName);

                if (mapped.kind === "title" && titleColumn) {
                    warnings.push({
                        code: "duplicate_title_property",
                        message: `Property '${property.name}' has type title but another title column already occupies the note title; imported as text.`,
                        dataSourceId: ds.id,
                        property: property.name
                    });
                }

                if (mapped.kind === "title" && !titleColumn) {
                    position += 10;
                    const column: ColumnPlan = {
                        property,
                        kind: "title",
                        attrName: "title",
                        multiplicity: "single",
                        isEnd: false,
                        sourcePropertyName: property.name,
                        position
                    };
                    titleColumn = column;
                    columns.push(column);
                    byProperty.set(property.name, column);
                    continue;
                }

                const kind = mapped.kind === "title" ? "label" : mapped.kind;
                const labelType = mapped.kind === "title" ? "text" : mapped.labelType;
                const attrName = mapped.kind === "title" ? allocateAttrName(`${baseName}Text`, usedNames) : allocateAttrName(safeName, usedNames);
                const column: ColumnPlan = {
                    property,
                    kind,
                    attrName,
                    definitionName: `${kind === "relation" ? "relation" : "label"}:${attrName}`,
                    labelType,
                    multiplicity: mapped.multiplicity,
                    isEnd: false,
                    sourcePropertyName: property.name,
                    position: 0
                };

                if (mapped.kind === "title") {
                    column.unsupportedType = true;
                    warnings.push({
                        code: "duplicate_title_property",
                        message: `Property '${property.name}' has type title but another title column already occupies the note title; imported as text.`,
                        dataSourceId: ds.id,
                        property: property.name
                    });
                }

                if (mapped.supportsOptions) {
                    if (property.options !== undefined) {
                        column.options = property.options.map((option) => option.name);
                    } else {
                        const derived = new Set<string>();
                        for (const page of pages) {
                            const raw = page.properties[property.name];
                            if (typeof raw === "string" && raw !== "") {
                                derived.add(raw);
                            } else if (Array.isArray(raw)) {
                                for (const entry of raw) {
                                    if (typeof entry === "string" && entry !== "") {
                                        derived.add(entry);
                                    }
                                }
                            }
                        }
                        column.options = [...derived];
                        if (column.options.length > 0) {
                            warnings.push({
                                code: "missing_select_options",
                                message: `Property '${property.name}' has no options metadata; options were derived from observed values.`,
                                dataSourceId: ds.id,
                                property: property.name
                            });
                        }
                    }
                }

                let endColumn: ColumnPlan | undefined;
                if (labelType === "date") {
                    let dateType: "date" | "datetime" = "date";
                    let hasEnd = false;
                    for (const page of pages) {
                        const value = toDateValue(page.properties[property.name]);
                        if (!value) {
                            continue;
                        }
                        if (value.isDateTime || hasClockTime(value.start) || (value.end && hasClockTime(value.end))) {
                            dateType = "datetime";
                        }
                        if (value.end && value.end.trim() !== "") {
                            hasEnd = true;
                        }
                    }
                    column.dateType = dateType;
                    if (hasEnd) {
                        const endAttrName = allocateAttrName(`${attrName}End`, usedNames);
                        endColumn = {
                            property: { name: `${property.name} end`, type: "date" },
                            kind: "label",
                            attrName: endAttrName,
                            definitionName: `label:${endAttrName}`,
                            labelType: dateType,
                            multiplicity: "single",
                            dateType,
                            isEnd: true,
                            sourcePropertyName: property.name,
                            position: 0
                        };
                    }
                }

                if (mapped.kind === "relation") {
                    const targetDsId = resolveRelationTargetDataSource(property, dataSourceIds);
                    column.relationTargetDsId = targetDsId;
                    if (!targetDsId) {
                        warnings.push({
                            code: "relation_target_unknown",
                            message: `Relation property '${property.name}' does not declare a resolvable target data source; unresolved targets become placeholder notes.`,
                            dataSourceId: ds.id,
                            property: property.name
                        });
                    }
                } else if (!mapped.supportsOptions && !["text", "number", "date", "checkbox", "url", "email", "phone_number", "phone", "title"].includes(property.type)) {
                    column.unsupportedType = true;
                    warnings.push({
                        code: "unsupported_property_type",
                        message: `Property '${property.name}' has Notion type '${property.type}', which has no native Trilium label type; values are preserved as text.`,
                        dataSourceId: ds.id,
                        property: property.name,
                        value: property.type
                    });
                }

                position += 10;
                column.position = position;
                columns.push(column);
                byProperty.set(property.name, column);
                if (endColumn) {
                    position += 10;
                    endColumn.position = position;
                    columns.push(endColumn);
                    byProperty.set(endColumn.property.name, endColumn);
                }
            }

            const plan: DataSourcePlan = {
                database,
                ds,
                columns,
                columnsByPropertyName: byProperty,
                columnsByAttrName: new Map(columns.map((column) => [column.attrName, column] as const)),
                titleColumn,
                managedNames: columns.filter((column) => column.kind !== "title").map((column) => column.attrName)
            };
            plans.push(plan);
        }
    }

    // Second pass: reciprocal inverse relation names depend on the target data source's allocated attr names.
    for (const plan of plans) {
        for (const column of plan.columns) {
            if (column.kind !== "relation") {
                continue;
            }
            const reciprocalName = column.property.relation?.reciprocalPropertyName;
            const targetDsId = column.relationTargetDsId;
            if (!reciprocalName || !targetDsId) {
                continue;
            }
            const targetPlan = plans.find((candidate) => candidate.ds.id === targetDsId);
            const reciprocalColumn = targetPlan?.columnsByPropertyName.get(reciprocalName);
            if (!reciprocalColumn || reciprocalColumn.kind !== "relation") {
                warnings.push({
                    code: "reciprocal_relation_missing",
                    message: `Relation property '${column.property.name}' names reciprocal property '${reciprocalName}', which was not found as a relation on the target data source.`,
                    dataSourceId: plan.ds.id,
                    property: column.property.name
                });
                continue;
            }
            if (targetPlan === plan && reciprocalColumn === column) {
                warnings.push({
                    code: "self_reciprocal_relation_skipped",
                    message: `Relation property '${column.property.name}' names itself as reciprocal; inverse definition omitted to avoid duplicating self-relations.`,
                    dataSourceId: plan.ds.id,
                    property: column.property.name
                });
                continue;
            }
            column.inverseRelation = reciprocalColumn.attrName;
        }
    }

    return plans;
}

function getViewRawConfig(ds: NotionSnapshotDataSource) {
    return {
        dataSourceId: ds.id,
        dataSourceUrl: ds.url,
        dataSourceName: ds.name,
        views: ds.views
    };
}

function buildSchemaAttachment(database: NotionSnapshotDatabase, ds: NotionSnapshotDataSource, plan: DataSourcePlan) {
    return {
        databaseId: database.id,
        databaseUrl: database.url,
        databaseTitle: database.title,
        dataSourceId: ds.id,
        dataSourceUrl: ds.url,
        dataSourceName: ds.name,
        description: ds.description ?? null,
        properties: ds.properties,
        views: ds.views,
        importedColumns: plan.columns.map((column) => ({
            notionProperty: column.property.name,
            notionType: column.property.type,
            kind: column.kind,
            labelType: column.labelType,
            multiplicity: column.multiplicity,
            options: column.options,
            attributeName: column.kind === "title" ? null : column.attrName,
            definitionName: column.definitionName ?? null,
            inverseRelation: column.inverseRelation ?? null
        }))
    };
}

function quoteSearchValue(value: string): string {
    if (value === "") {
        return "\"\"";
    }
    if (/[\s"'`(),#~]/.test(value)) {
        return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
    }
    return value;
}

interface ViewTranslation {
    searchString: string;
    orderBy?: string;
    orderDirection?: "asc" | "desc";
    warnings: ImportWarning[];
}

function translateNotionFilterNode(
    node: unknown,
    plan: DataSourcePlan,
    ds: NotionSnapshotDataSource,
    warnings: ImportWarning[]
): string | undefined {
    if (!isRecord(node)) {
        return undefined;
    }
    const type = asString(node.type);
    if (type === "group" || Array.isArray(node.filters)) {
        const filters = Array.isArray(node.filters) ? node.filters : [];
        const parts = filters
            .map((child) => translateNotionFilterNode(child, plan, ds, warnings))
            .filter((part): part is string => !!part);
        if (parts.length === 0) {
            return undefined;
        }
        if (parts.length === 1) {
            return parts[0];
        }
        const operator = (asString(node.operator) ?? "and").toLowerCase() === "or" ? "or" : "and";
        return `(${parts.join(` ${operator} `)})`;
    }

    const propertyName = asString(node.property);
    const operator = asString(node.operator);
    if (!propertyName || !operator) {
        warnings.push({
            code: "view_filter_unrecognized",
            message: `View filter node could not be translated: ${JSON.stringify(node)}`,
            dataSourceId: ds.id
        });
        return undefined;
    }
    const column = plan.columnsByPropertyName.get(propertyName);
    if (!column) {
        warnings.push({
            code: "view_filter_unknown_property",
            message: `View filter references property '${propertyName}', which is not in the data source schema; filter skipped.`,
            dataSourceId: ds.id,
            property: propertyName
        });
        return undefined;
    }
    if (column.kind === "title") {
        warnings.push({
            code: "view_filter_unsupported_property",
            message: `View filter on title property '${propertyName}' with operator '${operator}' is not expressible in a saved search query; filter skipped.`,
            dataSourceId: ds.id,
            property: propertyName
        });
        return undefined;
    }

    const valueObject = isRecord(node.value) ? node.value : undefined;
    const value = valueObject && "value" in valueObject ? valueObject.value : undefined;
    const attributePath = column.kind === "relation" ? `~${column.attrName}` : `#${column.attrName}`;
    const normalizedOperator = operator.toLowerCase();

    if (normalizedOperator === "is_empty") {
        return column.kind === "relation" ? `not (${attributePath})` : `not (${attributePath})`;
    }
    if (normalizedOperator === "is_not_empty") {
        return attributePath;
    }

    if (value === undefined || value === null) {
        warnings.push({
            code: "view_filter_missing_value",
            message: `View filter on property '${propertyName}' with operator '${operator}' has no concrete value; filter skipped.`,
            dataSourceId: ds.id,
            property: propertyName
        });
        return undefined;
    }

    if (column.kind === "relation") {
        warnings.push({
            code: "view_filter_unsupported_relation",
            message: `View filter on relation property '${propertyName}' with operator '${operator}' cannot be expressed by page-id in a saved search query; filter skipped.`,
            dataSourceId: ds.id,
            property: propertyName
        });
        return undefined;
    }

    const labelType = column.labelType ?? "text";

    if (labelType === "number") {
        const numeric = typeof value === "number" ? value : Number(value);
        if (!Number.isFinite(numeric)) {
            warnings.push({
                code: "view_filter_invalid_number",
                message: `View filter on number property '${propertyName}' has non-numeric value '${String(value)}'; filter skipped.`,
                dataSourceId: ds.id,
                property: propertyName,
                value
            });
            return undefined;
        }
        const comparators: Record<string, string> = {
            number_equals: "=",
            number_is: "=",
            number_greater_than: ">",
            number_greater_than_or_equal: ">=",
            number_less_than: "<",
            number_less_than_or_equal: "<="
        };
        const comparator = comparators[normalizedOperator];
        if (!comparator) {
            warnings.push({
                code: "view_filter_unsupported_operator",
                message: `View filter operator '${operator}' on property '${propertyName}' is not supported; filter skipped.`,
                dataSourceId: ds.id,
                property: propertyName
            });
            return undefined;
        }
        return `${attributePath}${comparator}${numeric}`;
    }

    if (labelType === "date" || labelType === "datetime") {
        const dateType = column.dateType ?? "date";
        const raw = asString(value);
        if (!raw) {
            warnings.push({
                code: "view_filter_invalid_date",
                message: `View filter on date property '${propertyName}' has non-string value; filter skipped.`,
                dataSourceId: ds.id,
                property: propertyName,
                value
            });
            return undefined;
        }
        const parsed = parseNotionDateText(raw);
        if (!parsed) {
            warnings.push({
                code: "view_filter_invalid_date",
                message: `View filter on date property '${propertyName}' has unparsable date '${raw}'; filter skipped.`,
                dataSourceId: ds.id,
                property: propertyName,
                value: raw
            });
            return undefined;
        }
        const formatted = formatDateValue(raw, dateType)!;
        const dateOnly = !hasClockTime(raw);

        if (normalizedOperator === "date_is" || normalizedOperator === "enum_is") {
            if (dateType === "datetime" && dateOnly) {
                return `${attributePath}=*${formatted}`;
            }
            return `${attributePath}=${formatted}`;
        }
        if (normalizedOperator === "date_is_before") {
            const boundary = dateType === "datetime" && dateOnly ? formatDateValue(`${formatted.slice(0, 10)}`, "datetime") : formatted;
            return `${attributePath}<${boundary}`;
        }
        if (normalizedOperator === "date_is_on_or_before") {
            const boundary = dateType === "datetime" && dateOnly ? `${formatted}T23:59` : formatted;
            return `${attributePath}<=${boundary}`;
        }
        if (normalizedOperator === "date_is_after") {
            const boundary = dateType === "datetime" && dateOnly ? `${formatted}T23:59` : formatted;
            return `${attributePath}>${boundary}`;
        }
        if (normalizedOperator === "date_is_on_or_after") {
            const boundary = dateType === "datetime" && dateOnly ? `${formatted}T00:00` : formatted;
            return `${attributePath}>=${boundary}`;
        }
        warnings.push({
            code: "view_filter_unsupported_operator",
            message: `View filter operator '${operator}' on date property '${propertyName}' is not supported; filter skipped.`,
            dataSourceId: ds.id,
            property: propertyName
        });
        return undefined;
    }

    if (labelType === "boolean" || normalizedOperator === "checkbox_is") {
        const isTrue = value === true || value === "true" || value === "__YES__";
        if (normalizedOperator === "checkbox_is") {
            return isTrue ? `${attributePath}=true` : `not (${attributePath}=true)`;
        }
    }

    const compareModes: Record<string, (v: string) => string> = {
        enum_is: (v) => `${attributePath}=${quoteSearchValue(v)}`,
        enum_is_not: (v) => `not (${attributePath}=${quoteSearchValue(v)})`,
        enum_contains: (v) => column.multiplicity === "multi" ? `${attributePath}=${quoteSearchValue(v)}` : `${attributePath}~=${quoteSearchValue(v)}`,
        enum_does_not_contain: (v) => column.multiplicity === "multi"
            ? `not (${attributePath}=${quoteSearchValue(v)})`
            : `not (${attributePath}~=${quoteSearchValue(v)})`,
        select_is: (v) => `${attributePath}=${quoteSearchValue(v)}`,
        select_is_not: (v) => `not (${attributePath}=${quoteSearchValue(v)})`,
        select_contains: (v) => column.multiplicity === "multi" ? `${attributePath}=${quoteSearchValue(v)}` : `${attributePath}~=${quoteSearchValue(v)}`,
        select_does_not_contain: (v) => column.multiplicity === "multi"
            ? `not (${attributePath}=${quoteSearchValue(v)})`
            : `not (${attributePath}~=${quoteSearchValue(v)})`,
        text_is: (v) => `${attributePath}=${quoteSearchValue(v)}`,
        text_equals: (v) => `${attributePath}=${quoteSearchValue(v)}`,
        text_is_not: (v) => `not (${attributePath}=${quoteSearchValue(v)})`,
        text_contains: (v) => `${attributePath}~=${quoteSearchValue(v)}`,
        text_does_not_contain: (v) => `not (${attributePath}~=${quoteSearchValue(v)})`,
        text_starts_with: (v) => `${attributePath}=*${quoteSearchValue(v)}`,
        text_ends_with: (v) => `${attributePath}*=${quoteSearchValue(v)}`
    };
    const compare = compareModes[normalizedOperator];
    if (!compare) {
        warnings.push({
            code: "view_filter_unsupported_operator",
            message: `View filter operator '${operator}' on property '${propertyName}' is not supported; filter skipped.`,
            dataSourceId: ds.id,
            property: propertyName
        });
        return undefined;
    }
    return compare(String(value));
}

function translateNotionView(ds: NotionSnapshotDataSource, view: NotionSnapshotView, plan: DataSourcePlan): ViewTranslation {
    const warnings: ImportWarning[] = [];
    const config = view.config;
    const filterExpressions: string[] = [];

    const advancedFilter = config.advancedFilter;
    if (advancedFilter) {
        const expr = translateNotionFilterNode(advancedFilter, plan, ds, warnings);
        if (expr) {
            filterExpressions.push(expr);
        }
    }

    const simpleFilters = Array.isArray(config.simpleFilters) ? config.simpleFilters : [];
    for (const entry of simpleFilters) {
        if (!isRecord(entry)) {
            continue;
        }
        const filter = isRecord(entry.filter) ? entry.filter : entry;
        const expr = translateNotionFilterNode(filter, plan, ds, warnings);
        if (expr) {
            filterExpressions.push(expr);
        }
    }

    const searchString = filterExpressions.length > 0 ? filterExpressions.join(" and ") : "";

    const sorts = Array.isArray(config.sorts) ? config.sorts : [];
    let orderBy: string | undefined;
    let orderDirection: "asc" | "desc" | undefined;
    if (sorts.length > 0) {
        const first = sorts[0];
        if (isRecord(first)) {
            const propertyName = asString(first.property);
            const column = propertyName ? plan.columnsByPropertyName.get(propertyName) : undefined;
            if (!column) {
                warnings.push({
                    code: "view_sort_unknown_property",
                    message: `View sort references property '${String(propertyName)}', which is not in the data source schema; primary sort omitted from the saved search (raw config preserved).`,
                    dataSourceId: ds.id,
                    property: propertyName
                });
            } else if (column.kind === "relation") {
                warnings.push({
                    code: "view_sort_unsupported_relation",
                    message: `View sort on relation property '${propertyName}' is not expressible as a saved-search order; primary sort omitted from the saved search (raw config preserved).`,
                    dataSourceId: ds.id,
                    property: propertyName
                });
            } else if (column.kind === "title") {
                orderBy = "title";
                orderDirection = asString(first.direction) === "descending" ? "desc" : "asc";
            } else {
                orderBy = `#${column.attrName}`;
                orderDirection = asString(first.direction) === "descending" ? "desc" : "asc";
            }
        }
        if (sorts.length > 1) {
            warnings.push({
                code: "view_multiple_sorts",
                message: `View '${view.name ?? view.id}' has ${sorts.length} sorts; Trilium saved searches keep the primary sort, while the full sort list is preserved in notion-views.json and can be applied by query_collection.`,
                dataSourceId: ds.id
            });
        }
    }

    return { searchString, orderBy, orderDirection, warnings };
}

function buildExpectedValues(
    plan: DataSourcePlan,
    page: NotionSnapshotPage,
    resolveRelationTarget: (targetNotionId: string, column: ColumnPlan) => { noteId: string; placeholderCreated: boolean; isPlaceholder: boolean },
    warnings: ImportWarning[],
    stats: Map<string, ValueStats>,
    state: {
        unresolved: UnresolvedRelation[];
        unresolvedKeys: Set<string>;
        unknownProperties: Set<string>;
        missingPropertyWarnings: Map<string, { count: number; reported: boolean }>;
        selectValueWarnings: Set<string>;
        contentStatusCounts: Record<string, number>;
    }
): Map<string, { type: ValueType; name: string; values: string[] }> {
    const expected = new Map<string, { type: ValueType; name: string; values: string[] }>();
    const schemaByName = new Map(plan.columns.filter((column) => !column.isEnd).map((column) => [column.property.name, column] as const));

    for (const [propertyName, property] of Object.entries(page.properties)) {
        if (!schemaByName.has(propertyName) && !plan.columnsByPropertyName.has(propertyName)) {
            if (!state.unknownProperties.has(propertyName)) {
                state.unknownProperties.add(propertyName);
                warnings.push({
                    code: "unknown_property",
                    message: `Page '${page.id}' carries property '${propertyName}' which is not declared in the data source schema; value was not imported.`,
                    dataSourceId: plan.ds.id,
                    pageId: page.id,
                    property: propertyName
                });
            }
        }
    }

    const statsFor = (name: string) => {
        let entry = stats.get(name);
        if (!entry) {
            entry = { nonEmpty: 0, emptyString: 0, nullCount: 0, missing: 0 };
            stats.set(name, entry);
        }
        return entry;
    };

    const convertScalar = (column: ColumnPlan, raw: unknown, propertyName: string): string | undefined => {
        const labelType = column.labelType ?? "text";
        if (labelType === "number") {
            if (typeof raw === "number") {
                if (Number.isFinite(raw)) {
                    return String(raw);
                }
                warnings.push({
                    code: "invalid_number_value",
                    message: `Property '${propertyName}' on page '${page.id}' has non-finite number; value skipped.`,
                    dataSourceId: plan.ds.id,
                    pageId: page.id,
                    property: propertyName,
                    value: raw
                });
                return undefined;
            }
            if (typeof raw === "string" && raw.trim() !== "") {
                warnings.push({
                    code: "coerced_number_value",
                    message: `Property '${propertyName}' on page '${page.id}' is not a JSON number; stored its string form.`,
                    dataSourceId: plan.ds.id,
                    pageId: page.id,
                    property: propertyName,
                    value: raw
                });
                return raw;
            }
            warnings.push({
                code: "invalid_number_value",
                message: `Property '${propertyName}' on page '${page.id}' has non-numeric value; value skipped.`,
                dataSourceId: plan.ds.id,
                pageId: page.id,
                property: propertyName,
                value: raw
            });
            return undefined;
        }
        if (labelType === "boolean") {
            if (typeof raw === "boolean") {
                return raw ? "true" : "false";
            }
            if (raw === "true" || raw === "false") {
                return raw;
            }
            warnings.push({
                code: "coerced_boolean_value",
                message: `Property '${propertyName}' on page '${page.id}' is not a boolean; stored its string form.`,
                dataSourceId: plan.ds.id,
                pageId: page.id,
                property: propertyName,
                value: raw
            });
            return String(raw);
        }
        if (labelType === "date" || labelType === "datetime") {
            const text = asString(raw);
            if (!text) {
                warnings.push({
                    code: "invalid_date_value",
                    message: `Property '${propertyName}' on page '${page.id}' has non-string date value; value skipped.`,
                    dataSourceId: plan.ds.id,
                    pageId: page.id,
                    property: propertyName,
                    value: raw
                });
                return undefined;
            }
            const formatted = formatDateValue(text, column.dateType ?? "date");
            if (!formatted) {
                warnings.push({
                    code: "invalid_date_value",
                    message: `Property '${propertyName}' on page '${page.id}' has unparsable date; value skipped.`,
                    dataSourceId: plan.ds.id,
                    pageId: page.id,
                    property: propertyName,
                    value: raw
                });
                return undefined;
            }
            return formatted;
        }
        if (labelType === "email") {
            return stripUrlScheme(String(raw), "mailto:");
        }
        if (labelType === "phone") {
            return stripUrlScheme(String(raw), "tel:");
        }
        if (labelType === "select") {
            const value = String(raw);
            if (column.options && !column.options.includes(value)) {
                const key = `${plan.ds.id}:${propertyName}:${value}`;
                if (!state.selectValueWarnings.has(key)) {
                    state.selectValueWarnings.add(key);
                    warnings.push({
                        code: "select_value_not_in_options",
                        message: `Property '${propertyName}' on page '${page.id}' has select value '${value}' which is not among the schema options; value preserved.`,
                        dataSourceId: plan.ds.id,
                        pageId: page.id,
                        property: propertyName,
                        value
                    });
                }
            }
            return value;
        }
        if (isRecord(raw) || Array.isArray(raw)) {
            warnings.push({
                code: "coerced_complex_value",
                message: `Property '${propertyName}' on page '${page.id}' has a structured value for a scalar column; stored as JSON text.`,
                dataSourceId: plan.ds.id,
                pageId: page.id,
                property: propertyName,
                value: raw
            });
            return JSON.stringify(raw);
        }
        return String(raw);
    };

    for (const column of plan.columns) {
        if (column.kind === "title") {
            continue;
        }
        const propertyName = column.isEnd ? column.sourcePropertyName : column.property.name;
        const property = schemaByName.get(propertyName) ?? column.property;
        const propertyStats = statsFor(column.isEnd ? `${propertyName} end` : propertyName);

        if (column.isEnd) {
            const raw = page.properties[propertyName];
            const dateValue = toDateValue(raw);
            if (!dateValue || !dateValue.end) {
                continue;
            }
            const formatted = formatDateValue(dateValue.end, column.dateType ?? "date");
            if (formatted) {
                expected.set(column.attrName, { type: "label", name: column.attrName, values: [formatted] });
                propertyStats.nonEmpty++;
            } else {
                warnings.push({
                    code: "invalid_date_value",
                    message: `Property '${propertyName} end' on page '${page.id}' has unparsable end date; value skipped.`,
                    dataSourceId: plan.ds.id,
                    pageId: page.id,
                    property: `${propertyName} end`,
                    value: dateValue.end
                });
            }
            continue;
        }

        if (!(propertyName in page.properties)) {
            propertyStats.missing++;
            const pending = state.missingPropertyWarnings.get(propertyName) ?? { count: 0, reported: false };
            pending.count++;
            state.missingPropertyWarnings.set(propertyName, pending);
            continue;
        }
        const raw = page.properties[propertyName];
        if (raw === null || raw === undefined) {
            propertyStats.nullCount++;
            continue;
        }
        if (raw === "") {
            propertyStats.emptyString++;
            continue;
        }

        if (column.kind === "relation") {
            const rawTargets = Array.isArray(raw) ? raw : (typeof raw === "string" ? [raw] : []);
            if (!Array.isArray(raw)) {
                warnings.push({
                    code: "coerced_relation_value",
                    message: `Relation property '${propertyName}' on page '${page.id}' is not an array; treated as a single target.`,
                    dataSourceId: plan.ds.id,
                    pageId: page.id,
                    property: propertyName,
                    value: raw
                });
            }
            const targets: string[] = [];
            for (const entry of rawTargets) {
                const targetId = normalizeNotionId(entry);
                if (!targetId) {
                    warnings.push({
                        code: "invalid_relation_target",
                        message: `Relation property '${propertyName}' on page '${page.id}' has an invalid target id; target skipped.`,
                        dataSourceId: plan.ds.id,
                        pageId: page.id,
                        property: propertyName,
                        value: entry
                    });
                    continue;
                }
                const resolved = resolveRelationTarget(targetId, column);
                targets.push(resolved.noteId);
                if (resolved.isPlaceholder) {
                    const unresolvedKey = `${page.id}|${propertyName}|${targetId}`;
                    if (!state.unresolvedKeys.has(unresolvedKey)) {
                        state.unresolvedKeys.add(unresolvedKey);
                        state.unresolved.push({
                            sourcePageId: page.id,
                            sourceDataSourceId: plan.ds.id,
                            property: propertyName,
                            targetPageId: targetId,
                            targetDataSourceId: column.relationTargetDsId,
                            placeholderNoteId: resolved.noteId
                        });
                    }
                }
            }
            const deduped = uniqueInOrder(targets);
            if (deduped.length > 0) {
                expected.set(column.attrName, { type: "relation", name: column.attrName, values: deduped });
                propertyStats.nonEmpty++;
            }
            continue;
        }

        if (column.property.type === "date" || column.labelType === "date" || column.labelType === "datetime") {
            const dateValue = toDateValue(raw);
            if (!dateValue) {
                warnings.push({
                    code: "invalid_date_value",
                    message: `Property '${propertyName}' on page '${page.id}' has a malformed date value; value skipped.`,
                    dataSourceId: plan.ds.id,
                    pageId: page.id,
                    property: propertyName,
                    value: raw
                });
                continue;
            }
            const formatted = formatDateValue(dateValue.start, column.dateType ?? "date");
            if (!formatted) {
                warnings.push({
                    code: "invalid_date_value",
                    message: `Property '${propertyName}' on page '${page.id}' has unparsable date '${dateValue.start}'; value skipped.`,
                    dataSourceId: plan.ds.id,
                    pageId: page.id,
                    property: propertyName,
                    value: raw
                });
                continue;
            }
            expected.set(column.attrName, { type: "label", name: column.attrName, values: [formatted] });
            propertyStats.nonEmpty++;
            continue;
        }

        if (column.multiplicity === "multi" && Array.isArray(raw)) {
            const values: string[] = [];
            for (const entry of raw) {
                if (entry === null || entry === undefined || entry === "") {
                    continue;
                }
                const converted = convertScalar(column, entry, propertyName);
                if (converted !== undefined) {
                    values.push(converted);
                }
            }
            const deduped = uniqueInOrder(values);
            if (deduped.length > 0) {
                expected.set(column.attrName, { type: "label", name: column.attrName, values: deduped });
                propertyStats.nonEmpty++;
            }
            continue;
        }

        if (Array.isArray(raw) && column.multiplicity === "single") {
            warnings.push({
                code: "coerced_array_value",
                message: `Property '${propertyName}' on page '${page.id}' is an array for a single-valued column; stored as JSON text.`,
                dataSourceId: plan.ds.id,
                pageId: page.id,
                property: propertyName,
                value: raw
            });
            expected.set(column.attrName, { type: "label", name: column.attrName, values: [JSON.stringify(raw)] });
            propertyStats.nonEmpty++;
            continue;
        }

        const converted = convertScalar(column, raw, propertyName);
        if (converted !== undefined) {
            expected.set(column.attrName, { type: "label", name: column.attrName, values: [converted] });
            propertyStats.nonEmpty++;
        }
    }

    // Schema properties with no key at all on this page still count as missing for the report.
    for (const column of plan.columns) {
        if (column.kind === "title" || column.isEnd) {
            continue;
        }
        const propertyName = column.property.name;
        if (!(propertyName in page.properties)) {
            const propertyStats = stats.get(propertyName) ?? statsFor(propertyName);
            const pending = state.missingPropertyWarnings.get(propertyName);
            // The loop above already counted existing columns; count anything not seen yet.
            if (!pending) {
                propertyStats.missing++;
            }
        }
    }

    return expected;
}

function syncManagedRowAttributes(
    row: RowState,
    expected: Map<string, { type: ValueType; name: string; values: string[] }>,
    plan: DataSourcePlan
): boolean {
    const note = row.note;
    let changed = false;
    const previousManaged = parseJsonStringArray(note.getOwnedLabelValues("notionManagedAttributeNames")[0]);
    const desiredNames = plan.columns
        .filter((column) => column.kind !== "title")
        .map((column) => column.attrName);
    const desiredNameSet = new Set(desiredNames);

    for (const staleName of previousManaged) {
        if (desiredNameSet.has(staleName) || RESERVED_ATTRIBUTE_NAMES.has(staleName)) {
            continue;
        }
        const staleAttrs = note.getOwnedAttributes(null, staleName)
            .filter((attr) => attr.type === "label" || attr.type === "relation");
        for (const attr of staleAttrs) {
            attr.markAsDeleted();
            changed = true;
        }
    }

    for (const desiredName of desiredNames) {
        const where = expected.get(desiredName);
        const desiredType: ValueType = where?.type ?? (plan.columnsByAttrName.get(desiredName)?.kind === "relation" ? "relation" : "label");
        const desiredValues = where?.values ?? [];

        const existingAttrs = note.getOwnedAttributes(null, desiredName)
            .filter((attr) => attr.type === "label" || attr.type === "relation");
        const matching = existingAttrs.filter((attr) => attr.type === desiredType);
        const wrongType = existingAttrs.filter((attr) => attr.type !== desiredType);

        if (wrongType.length === 0 && arraysEqualMultiset(matching.map((attr) => attr.value), desiredValues)) {
            continue;
        }

        for (const attr of existingAttrs) {
            attr.markAsDeleted();
            changed = true;
        }
        for (const value of desiredValues) {
            note.addAttribute(desiredType, desiredName, value);
            changed = true;
        }
    }

    const managedLabelValue = JSON.stringify(desiredNames);
    if (setOwnedLabel(note, "notionManagedAttributeNames", managedLabelValue)) {
        changed = true;
    }

    return changed;
}

function syncCollectionDefinitions(
    collection: BNote,
    plan: DataSourcePlan,
    warnings: ImportWarning[]
): boolean {
    let changed = false;
    const oldManagedNames = parseJsonStringArray(collection.getOwnedLabelValues("notionManagedDefinitionNames")[0]);
    const desiredByName = new Map<string, string>();

    for (const column of plan.columns) {
        if (column.kind === "title" || !column.definitionName) {
            continue;
        }
        const definitionValue = buildPromotedDefinition({
            alias: column.property.name,
            labelType: column.kind === "label" ? (column.labelType ?? "text") : undefined,
            multiplicity: column.multiplicity,
            selectOptions: column.kind === "label" ? column.options : undefined,
            inverseRelation: column.kind === "relation" ? column.inverseRelation : undefined
        });
        desiredByName.set(column.definitionName, definitionValue);
    }

    const existingDefinitions = collection.getOwnedAttributes()
        .filter((attr) => attr.type === "label" && attr.isDefinition());
    const existingByName = new Map(existingDefinitions.map((attr) => [attr.name, attr] as const));
    const oldManagedSet = new Set(oldManagedNames);

    for (const attr of existingDefinitions) {
        const definedName = attr.name.startsWith("label:") || attr.name.startsWith("relation:")
            ? attr.name.substring(attr.name.indexOf(":") + 1)
            : attr.name;
        const conflict = !oldManagedSet.has(attr.name) && desiredByName.has(attr.name)
            && RESERVED_ATTRIBUTE_NAMES.has(definedName) === false && attr.isInheritable !== true;
        if (conflict) {
            warnings.push({
                code: "definition_overwritten",
                message: `Existing definition '${attr.name}' on the imported collection was replaced by the snapshot schema.`,
                dataSourceId: plan.ds.id,
                property: definedName
            });
        }
    }

    for (const [name, attr] of existingByName) {
        if (oldManagedSet.has(name) && !desiredByName.has(name)) {
            attr.markAsDeleted();
            changed = true;
        }
    }

    for (const column of plan.columns) {
        if (column.kind === "title" || !column.definitionName) {
            continue;
        }
        const definitionName = column.definitionName;
        const definitionValue = desiredByName.get(definitionName)!;
        const existing = existingByName.get(definitionName);
        if (!existing) {
            collection.addAttribute("label", definitionName, definitionValue, true, column.position);
            changed = true;
        } else if (existing.value !== definitionValue || !existing.isInheritable) {
            existing.value = definitionValue;
            existing.isInheritable = true;
            existing.position = column.position;
            existing.save();
            changed = true;
        }
    }

    const desiredNames = [...desiredByName.keys()];
    if (setOwnedLabel(collection, "notionManagedDefinitionNames", JSON.stringify(desiredNames))) {
        changed = true;
    }

    return changed;
}

async function importSnapshot(taskContext: TaskContext<"importNotes">, snapshotInput: unknown, importRootNote: BNote): Promise<BNote> {
    const snapshot = parseNotionSnapshot(snapshotInput);
    const rules: ImportRules = {
        safeImport: !!taskContext.data?.safeImport,
        canSetReminders: taskContext.data?.canSetReminders
    };

    const warnings: ImportWarning[] = [];
    const dataSourceIds = new Set<string>();
    for (const database of snapshot.databases) {
        for (const ds of database.dataSources) {
            dataSourceIds.add(ds.id);
        }
    }

    const plans = buildDataSourcePlans(snapshot, rules, warnings, dataSourceIds);

    const state = {
        unresolved: [] as UnresolvedRelation[],
        unresolvedKeys: new Set<string>(),
        unknownProperties: new Set<string>(),
        missingPropertyWarnings: new Map<string, { count: number; reported: boolean }>(),
        selectValueWarnings: new Set<string>(),
        contentStatusCounts: {} as Record<string, number>,
        valueStats: new Map<string, Map<string, ValueStats>>(),
        placeholderWarnings: new Map<string, UnresolvedRelation>(),
        missingTimestamps: { createdTime: [] as string[], lastEditedTime: [] as string[] },
        invalidTimestamps: [] as { pageId: string; field: string; value: string }[],
        unknownPropertyKeys: new Set<string>()
    };

    // If the caller (the HTTP import route) already disabled entity events, keep that state; direct callers
    // (tests, services) get the same bulk-import semantics without inverse-relation handlers racing our
    // explicit writing of both sides of reciprocal relations.
    const eventsWereDisabled = cls.isEntityEventsDisabled();
    if (!eventsWereDisabled) {
        cls.disableEntityEvents();
    }

    try {
        taskContext.setTotalCount(snapshot.pages.length + snapshot.databases.length);

        // --- Root -------------------------------------------------------------------------------------
        cls.setImportOrderPreserved(true);
        const existingRoot = findChildByOwnedLabel(importRootNote, "notionImportRoot", "true");
        let rootNote: BNote;
        if (existingRoot) {
            rootNote = existingRoot;
            setOwnedLabel(rootNote, "notionImportRoot", "true");
        } else {
            rootNote = noteService.createNewNote({
                parentNoteId: importRootNote.noteId,
                title: t("notion_import.root-title"),
                content: "",
                type: "text",
                mime: "text/html"
            }).note;
            rootNote.addLabel("notionImportRoot", "true");
            rootNote.addLabel("iconClass", "bx bx-import");
        }

        const rootChildren = rootNote.getChildNotes();
        let auxiliaryFolder = rootChildren.find((child) => child.getOwnedLabels("notionImportAuxiliary").some((attr) => attr.value === "true"));
        if (!auxiliaryFolder) {
            auxiliaryFolder = noteService.createNewNote({
                parentNoteId: rootNote.noteId,
                title: "Notion views & references",
                content: "",
                type: "text",
                mime: "text/html"
            }).note;
            auxiliaryFolder.addLabel("notionImportAuxiliary", "true");
            auxiliaryFolder.addLabel("iconClass", "bx bx-hide");
        }

        // --- Collections (one per Notion data source) -------------------------------------------------
        const collectionByDsId = new Map<string, { note: BNote; created: boolean; updated: boolean }>();
        const collectionsCreated = { count: 0 };
        const collectionsUpdated = { count: 0 };
        const collectionsUnchanged = { count: 0 };
        const collectionChildrenByDsId = new Map<string, BNote[]>();

        for (const plan of plans) {
            const ds = plan.ds;
            const database = plan.database;
            let collection = findChildByOwnedLabel(rootNote, "notionDataSourceId", ds.id, rootChildren);
            let created = false;
            let updated = false;

            if (!collection) {
                collection = noteService.createNewNote({
                    parentNoteId: rootNote.noteId,
                    title: ds.name || database.title || "Untitled collection",
                    content: "",
                    type: "book",
                    mime: ""
                }).note;
                created = true;
            } else {
                collectionChildrenByDsId.set(ds.id, collection.getChildNotes());
                const desiredTitle = ds.name || database.title || "Untitled collection";
                if (collection.title !== desiredTitle) {
                    collection.title = desiredTitle;
                    collection.save();
                    updated = true;
                }
            }

            if (!created && !collectionChildrenByDsId.has(ds.id)) {
                collectionChildrenByDsId.set(ds.id, collection.getChildNotes());
            }

            if (setOwnedLabel(collection, "viewType", "table")) {
                updated = true;
            }
            if (setOwnedLabel(collection, "notionDataSourceId", ds.id)) {
                updated = true;
            }
            if (setOwnedLabel(collection, "notionDatabaseId", database.id)) {
                updated = true;
            }
            if (setOwnedLabel(collection, "notionUrl", database.url ?? "")) {
                updated = true;
            }
            if (setOwnedLabel(collection, "notionDataSourceUrl", ds.url ?? "")) {
                updated = true;
            }
            if (setOwnedLabel(collection, "notionDataSourceDescription", ds.description ?? "")) {
                updated = true;
            }
            if (setOwnedLabel(collection, "notionImportManaged", "true")) {
                updated = true;
            }

            if (syncCollectionDefinitions(collection, plan, warnings)) {
                updated = true;
            }

            if (saveJsonAttachment(collection, "notion-schema.json", buildSchemaAttachment(database, ds, plan))) {
                updated = true;
            }
            if (saveJsonAttachment(collection, "notion-views.json", getViewRawConfig(ds))) {
                updated = true;
            }

            if (created) {
                collectionsCreated.count++;
            } else if (updated) {
                collectionsUpdated.count++;
            } else {
                collectionsUnchanged.count++;
            }
            collectionByDsId.set(ds.id, { note: collection, created, updated });
        }

        // --- Rows (first pass): create/reuse every page note before resolving relations -----------------
        const rowStates: RowState[] = [];
        const rowByPageId = new Map<string, RowState>();
        const pageNoteIdByPageId = new Map<string, string>();
        const existingRowByDs = new Map<string, Map<string, BNote>>();
        for (const plan of plans) {
            const collectionInfo = collectionByDsId.get(plan.ds.id)!;
            const children = collectionChildrenByDsId.get(plan.ds.id) ?? collectionInfo.note.getChildNotes();
            const map = new Map<string, BNote>();
            for (const child of children) {
                for (const label of child.getOwnedLabels("notionId")) {
                    if (label.value && !map.has(label.value)) {
                        map.set(label.value, child);
                    }
                }
            }
            existingRowByDs.set(plan.ds.id, map);
        }

        const rowCounts = {
            total: snapshot.pages.length,
            created: 0,
            updated: 0,
            unchanged: 0,
            byDataSource: {} as Record<string, { total: number; created: number; updated: number; unchanged: number }>
        };
        for (const plan of plans) {
            rowCounts.byDataSource[plan.ds.id] = { total: 0, created: 0, updated: 0, unchanged: 0 };
        }

        for (const plan of plans) {
            const collectionInfo = collectionByDsId.get(plan.ds.id)!;
            const collection = collectionInfo.note;
            const existingRows = existingRowByDs.get(plan.ds.id)!;
            const dsStats = new Map<string, ValueStats>();
            state.valueStats.set(plan.ds.id, dsStats);

            for (const page of snapshot.pages) {
                if (page.dataSourceId !== plan.ds.id) {
                    continue;
                }
                rowCounts.byDataSource[plan.ds.id].total++;

                const rawTitleProperty = plan.titleColumn ? page.properties[plan.titleColumn.property.name] : undefined;
                const fallbackTitle = typeof rawTitleProperty === "string" ? rawTitleProperty : "";
                const title = (page.title && page.title.length > 0 ? page.title : fallbackTitle) || "Untitled";
                const content = page.content ? sanitizeHtml(normalizeNotionPageContent(page.content)) : "";

                let note = existingRows.get(page.id);
                let created = false;
                let changed = false;
                if (!note) {
                    note = noteService.createNewNote({
                        parentNoteId: collection.noteId,
                        title,
                        content,
                        type: "text",
                        mime: "text/html"
                    }).note;
                    created = true;
                    existingRows.set(page.id, note);
                    collectionChildrenByDsId.get(plan.ds.id)?.push(note);
                } else {
                    if (note.title !== title) {
                        note.title = title;
                        note.save();
                        changed = true;
                    }
                    const existingContent = note.getContent();
                    if (typeof existingContent !== "string" || existingContent !== content) {
                        note.setContent(content);
                        changed = true;
                    }
                }

                if (setOwnedLabel(note, "notionId", page.id)) {
                    changed = true;
                }
                if (setOwnedLabel(note, "notionUrl", page.url ?? "")) {
                    changed = true;
                }
                if (setOwnedLabel(note, "notionDatabaseId", page.databaseId)) {
                    changed = true;
                }
                if (setOwnedLabel(note, "notionDataSourceId", page.dataSourceId)) {
                    changed = true;
                }
                if (setOwnedLabel(note, "notionImportManaged", "true")) {
                    changed = true;
                }

                const status = page.contentStatus ?? (page.content === null || page.content === undefined ? "null" : "present");
                state.contentStatusCounts[status] = (state.contentStatusCounts[status] ?? 0) + 1;

                if (!page.createdTime) {
                    state.missingTimestamps.createdTime.push(page.id);
                }
                if (!page.lastEditedTime) {
                    state.missingTimestamps.lastEditedTime.push(page.id);
                }

                const rowState: RowState = { note, plan, page, title, content, created, changed };
                rowStates.push(rowState);
                rowByPageId.set(page.id, rowState);
                pageNoteIdByPageId.set(page.id, note.noteId);
                taskContext.increaseProgressCount();
            }
        }

        const placeholderByNotionId = new Map<string, string>();
        const placeholderStates: { notionId: string; note: BNote; created: boolean }[] = [];

        const ensurePlaceholder = (targetNotionId: string, column: ColumnPlan): { noteId: string; placeholderCreated: boolean; isPlaceholder: boolean } => {
            const existingNoteId = pageNoteIdByPageId.get(targetNotionId);
            if (existingNoteId) {
                return { noteId: existingNoteId, placeholderCreated: false, isPlaceholder: false };
            }
            const existingPlaceholder = placeholderByNotionId.get(targetNotionId);
            if (existingPlaceholder) {
                return { noteId: existingPlaceholder, placeholderCreated: false, isPlaceholder: true };
            }
            let placeholder = findChildByOwnedLabel(auxiliaryFolder!, "notionId", targetNotionId);
            let created = false;
            if (!placeholder) {
                placeholder = noteService.createNewNote({
                    parentNoteId: auxiliaryFolder!.noteId,
                    title: `${UNRESOLVED_TITLE_PREFIX}${targetNotionId}`,
                    content: "",
                    type: "text",
                    mime: "text/html"
                }).note;
                created = true;
                setOwnedLabel(placeholder, "notionId", targetNotionId);
                setOwnedLabel(placeholder, "notionUnresolvedReference", "true");
                setOwnedLabel(placeholder, "notionUnresolvedTarget", targetNotionId);
                if (column.relationTargetDsId) {
                    setOwnedLabel(placeholder, "notionDataSourceId", column.relationTargetDsId);
                }
                setOwnedLabel(placeholder, "notionImportManaged", "true");
            } else if (!placeholderStates.some((entry) => entry.notionId === targetNotionId)) {
                placeholderStates.push({ notionId: targetNotionId, note: placeholder, created: false });
            }
            if (created) {
                placeholderStates.push({ notionId: targetNotionId, note: placeholder, created: true });
            }
            placeholderByNotionId.set(targetNotionId, placeholder.noteId);
            return { noteId: placeholder.noteId, placeholderCreated: created, isPlaceholder: true };
        };

        // --- Rows (second pass): attributes, relations, timestamps -------------------------------------
        for (const row of rowStates) {
            const plan = row.plan;
            const dsStats = state.valueStats.get(plan.ds.id)!;
            const expected = buildExpectedValues(
                plan,
                row.page,
                (targetId, column) => ensurePlaceholder(targetId, column),
                warnings,
                dsStats,
                state
            );

            if (syncManagedRowAttributes(row, expected, plan)) {
                row.changed = true;
            }

            const utcCreated = toUtcDateTime(row.page.createdTime);
            if (row.page.createdTime && !utcCreated) {
                state.invalidTimestamps.push({ pageId: row.page.id, field: "createdTime", value: row.page.createdTime });
            }
            const utcModified = toUtcDateTime(row.page.lastEditedTime);
            if (row.page.lastEditedTime && !utcModified) {
                state.invalidTimestamps.push({ pageId: row.page.id, field: "lastEditedTime", value: row.page.lastEditedTime });
            }
            if (utcCreated || utcModified) {
                const desiredCreated = utcCreated ?? utcModified;
                const desiredModified = utcModified ?? utcCreated;
                const currentCreated = row.note.utcDateCreated;
                const currentModified = row.note.utcDateModified;
                if (row.created || row.changed
                    || (desiredCreated && desiredCreated !== currentCreated)
                    || (desiredModified && desiredModified !== currentModified)) {
                    row.note.setDateCreatedAndModified(desiredCreated, desiredModified);
                    if (!row.created && !row.changed) {
                        row.changed = true;
                    }
                }
            }

            const key = row.created ? "created" : row.changed ? "updated" : "unchanged";
            rowCounts[key]++;
            rowCounts.byDataSource[plan.ds.id][key]++;
        }

        // Missing property key summaries (once per data source/property, not per page).
        for (const plan of plans) {
            const dsStats = state.valueStats.get(plan.ds.id);
            if (!dsStats) {
                continue;
            }
            for (const column of plan.columns) {
                if (column.kind === "title" || column.isEnd) {
                    continue;
                }
                const statsEntry = dsStats.get(column.property.name);
                if (statsEntry && statsEntry.missing > 0) {
                    warnings.push({
                        code: "missing_property_values",
                        message: `Property '${column.property.name}' was absent from ${statsEntry.missing} page(s); treated as empty.`,
                        dataSourceId: plan.ds.id,
                        property: column.property.name
                    });
                }
            }
        }

        // --- Saved searches for every Notion view -----------------------------------------------------
        const viewMapping: {
            dataSourceId: string;
            notionViewId: string;
            name: string;
            savedSearchNoteId: string;
            searchString: string;
            orderBy?: string;
            orderDirection?: string;
            warnings: ImportWarning[];
        }[] = [];
        const viewWarnings: ImportWarning[] = [];
        const viewCounts = { total: 0, created: 0, updated: 0, unchanged: 0 };
        const existingViewNotes = auxiliaryFolder.getChildNotes();
        const viewNoteMap = new Map<string, BNote>();
        for (const child of existingViewNotes) {
            for (const label of child.getOwnedLabels("notionViewId")) {
                if (label.value && !viewNoteMap.has(label.value)) {
                    viewNoteMap.set(label.value, child);
                }
            }
        }

        for (const plan of plans) {
            const collectionInfo = collectionByDsId.get(plan.ds.id)!;
            for (const view of plan.ds.views) {
                viewCounts.total++;
                const translation = translateNotionView(plan.ds, view, plan);
                viewWarnings.push(...translation.warnings);
                const viewName = view.name || view.id;

                let viewNote = viewNoteMap.get(view.id);
                let created = false;
                let changed = false;
                if (!viewNote) {
                    viewNote = noteService.createNewNote({
                        parentNoteId: auxiliaryFolder.noteId,
                        title: viewName,
                        content: "",
                        type: "search",
                        mime: ""
                    }).note;
                    created = true;
                    viewNoteMap.set(view.id, viewNote);
                } else if (viewNote.title !== viewName) {
                    viewNote.title = viewName;
                    viewNote.save();
                    changed = true;
                }

                if (setOwnedLabel(viewNote, "notionViewId", view.id)) {
                    changed = true;
                }
                if (setOwnedLabel(viewNote, "notionViewName", viewName)) {
                    changed = true;
                }
                if (setOwnedLabel(viewNote, "notionViewType", view.type ?? "table")) {
                    changed = true;
                }
                if (setOwnedLabel(viewNote, "notionDataSourceId", plan.ds.id)) {
                    changed = true;
                }
                if (setOwnedLabel(viewNote, "notionImportManaged", "true")) {
                    changed = true;
                }
                if (setOwnedLabel(viewNote, "searchString", translation.searchString)) {
                    changed = true;
                }
                if (setOwnedLabel(viewNote, "ancestorDepth", "eq1")) {
                    changed = true;
                }
                if (setOwnedRelation(viewNote, "ancestor", collectionInfo.note.noteId)) {
                    changed = true;
                }
                if (translation.orderBy) {
                    if (setOwnedLabel(viewNote, "orderBy", translation.orderBy)) {
                        changed = true;
                    }
                    if (setOwnedLabel(viewNote, "orderDirection", translation.orderDirection ?? "asc")) {
                        changed = true;
                    }
                } else {
                    if (removeOwnedLabel(viewNote, "orderBy")) {
                        changed = true;
                    }
                    if (removeOwnedLabel(viewNote, "orderDirection")) {
                        changed = true;
                    }
                }
                if (setOwnedLabelIfPresent(viewNote, "notionViewGroupBy", view.config.groupBy ? JSON.stringify(view.config.groupBy) : undefined)) {
                    changed = true;
                }
                if (setOwnedLabelIfPresent(viewNote, "notionViewSorts", Array.isArray(view.config.sorts) && view.config.sorts.length > 0 ? JSON.stringify(view.config.sorts) : undefined)) {
                    changed = true;
                }
                if (setOwnedLabelIfPresent(viewNote, "notionViewDisplayProperties", Array.isArray(view.config.displayProperties) ? JSON.stringify(view.config.displayProperties) : undefined)) {
                    changed = true;
                }

                if (created) {
                    viewCounts.created++;
                } else if (changed) {
                    viewCounts.updated++;
                } else {
                    viewCounts.unchanged++;
                }

                viewMapping.push({
                    dataSourceId: plan.ds.id,
                    notionViewId: view.id,
                    name: viewName,
                    savedSearchNoteId: viewNote.noteId,
                    searchString: translation.searchString,
                    ...(translation.orderBy ? { orderBy: translation.orderBy } : {}),
                    ...(translation.orderDirection ? { orderDirection: translation.orderDirection } : {}),
                    warnings: translation.warnings
                });
            }
        }

        // --- Mapping, report and stale managed content ------------------------------------------------
        const newlyCreatedPlaceholders = placeholderStates.filter((entry) => entry.created);
        const existingPlaceholderCount = placeholderByNotionId.size - newlyCreatedPlaceholders.length;
        const unresolvedRelations = state.unresolved;

        const staleManagedRows: { dataSourceId: string; pageId: string; noteId: string; title: string }[] = [];
        for (const plan of plans) {
            const pageIdsInSnapshot = new Set(
                snapshot.pages.filter((page) => page.dataSourceId === plan.ds.id).map((page) => page.id)
            );
            const existingRows = existingRowByDs.get(plan.ds.id)!;
            for (const [pageId, note] of existingRows) {
                if (!pageIdsInSnapshot.has(pageId) && note.getOwnedLabels("notionImportManaged").some((attr) => attr.value === "true")) {
                    staleManagedRows.push({
                        dataSourceId: plan.ds.id,
                        pageId,
                        noteId: note.noteId,
                        title: note.title
                    });
                }
            }
        }

        const mapping = {
            format: "trilium-notion-import-mapping",
            version: 1,
            snapshotFormat: snapshot.format,
            snapshotVersion: snapshot.version,
            snapshotExportedAt: snapshot.exportedAt ?? null,
            source: snapshot.source ?? null,
            databases: plans.map((plan) => ({
                notionDatabaseId: plan.database.id,
                notionDatabaseUrl: plan.database.url ?? null,
                notionDatabaseTitle: plan.database.title ?? null,
                notionDataSourceId: plan.ds.id,
                notionDataSourceUrl: plan.ds.url ?? null,
                notionDataSourceName: plan.ds.name ?? null,
                collectionNoteId: collectionByDsId.get(plan.ds.id)!.note.noteId
            })),
            pages: rowStates.map((row) => ({
                notionPageId: row.page.id,
                notionPageUrl: row.page.url ?? null,
                notionDatabaseId: row.page.databaseId,
                notionDataSourceId: row.page.dataSourceId,
                noteId: row.note.noteId,
                title: row.title
            })),
            properties: plans.flatMap((plan) => plan.columns.map((column) => ({
                notionDataSourceId: plan.ds.id,
                notionPropertyName: column.property.name,
                notionPropertyId: column.property.relation?.propertyId ?? null,
                notionType: column.property.type,
                kind: column.kind === "title" ? "title" : column.kind,
                attributeName: column.kind === "title" ? "title" : column.attrName,
                attributeType: column.kind === "title" ? "note.title" : column.kind,
                definitionName: column.definitionName ?? null,
                labelType: column.labelType ?? null,
                multiplicity: column.multiplicity,
                options: column.options ?? null,
                inverseRelation: column.inverseRelation ?? null,
                synthetic: column.isEnd
            }))),
            views: viewMapping,
            unresolvedRelationPlaceholders: placeholderStates.map((entry) => ({
                notionPageId: entry.notionId,
                noteId: entry.note.noteId
            }))
        };

        const valueStatistics: Record<string, Record<string, ValueStats>> = {};
        for (const [dsId, stats] of state.valueStats) {
            valueStatistics[dsId] = Object.fromEntries(stats.entries());
        }
        for (const value of state.missingTimestamps.createdTime) {
            state.missingTimestamps.createdTime = uniqueInOrder(state.missingTimestamps.createdTime);
            break;
        }
        state.missingTimestamps.lastEditedTime = uniqueInOrder(state.missingTimestamps.lastEditedTime);

        const report = {
            format: "trilium-notion-import-report",
            version: 1,
            snapshot: {
                format: snapshot.format,
                version: snapshot.version,
                exportedAt: snapshot.exportedAt ?? null,
                source: snapshot.source ?? null,
                statistics: snapshot.statistics ?? null
            },
            safeImport: !!rules.safeImport,
            counts: {
                databases: snapshot.databases.length,
                dataSources: plans.length,
                collections: {
                    total: plans.length,
                    created: collectionsCreated.count,
                    updated: collectionsUpdated.count,
                    unchanged: collectionsUnchanged.count
                },
                rows: rowCounts,
                views: viewCounts,
                placeholders: {
                    uniqueTargets: placeholderByNotionId.size,
                    created: newlyCreatedPlaceholders.length,
                    existing: Math.max(0, existingPlaceholderCount)
                }
            },
            warnings,
            errors: [],
            viewWarnings,
            unresolvedRelations,
            staleManagedRows,
            valueStatistics,
            contentStatusCounts: state.contentStatusCounts,
            missingTimestamps: state.missingTimestamps,
            invalidTimestamps: state.invalidTimestamps,
            attachments: {
                schema: "notion-schema.json",
                views: "notion-views.json",
                mapping: "notion-import-mapping.json",
                report: "notion-import-report.json"
            }
        };

        saveJsonAttachment(rootNote, "notion-import-mapping.json", mapping);
        saveJsonAttachment(rootNote, "notion-import-report.json", report);

        // Collection schema/views attachments have already been written; persist any mapping/diagnostic
        // attachments on each collection for easy inspection next to the collection itself.
        for (const plan of plans) {
            const collection = collectionByDsId.get(plan.ds.id)!.note;
            const dsMapping = {
                dataSourceId: plan.ds.id,
                collectionNoteId: collection.noteId,
                databaseId: plan.database.id,
                properties: mapping.properties.filter((entry) => entry.notionDataSourceId === plan.ds.id),
                pages: mapping.pages.filter((entry) => entry.notionDataSourceId === plan.ds.id),
                views: mapping.views.filter((entry) => entry.dataSourceId === plan.ds.id)
            };
            saveJsonAttachment(collection, "notion-mapping.json", dsMapping);
        }

        return rootNote;
    } finally {
        if (!eventsWereDisabled) {
            cls.enableEntityEvents();
        }
    }
}

export default {
    importSnapshot
};
