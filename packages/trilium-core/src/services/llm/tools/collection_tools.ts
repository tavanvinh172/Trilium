/**
 * LLM tools for table collections (`book` notes with `#viewType=table`).
 *
 * A collection's columns are the promoted attribute definitions on the collection note itself
 * (or inherited from its template); rows are its direct child notes. These tools read and write
 * that data through the normal Becca/note services so the table UI, search and sync all see the
 * same rows and attributes.
 */

import { dayjs, extractAttributeDefinitionTypeAndName, isReminderServiceLabel } from "@triliumnext/commons";
import { z } from "zod";

import type BNote from "../../../becca/entities/bnote.js";
import attributeService from "../../../services/attributes.js";
import markdownImport from "../../../services/import/markdown.js";
import noteService from "../../../services/notes.js";
import searchService from "../../../services/search/services/search.js";
import SearchContext from "../../../services/search/search_context.js";
import { getSql } from "../../../services/sql/index.js";
import {
    FINANCE_WRITE_ERROR,
    getLlmChildNotes,
    getLlmNote,
    getNoteContentForLlm,
    isAttributeVisibleToLlm,
    isManagedFinanceNote,
    saveLlmRevision,
    scanWrittenContent,
    setNoteContentFromLlm
} from "./helpers.js";
import { defineTools } from "./tool_registry.js";

const CREATE_KEY_LABEL = "collectionToolCreateKey";
const UPDATE_KEY_LABEL = "collectionToolUpdateKey";
const INTERNAL_ATTR_NAMES = new Set([ CREATE_KEY_LABEL, UPDATE_KEY_LABEL ]);

type LabelType = "text" | "textarea" | "number" | "boolean" | "select" | "date" | "datetime" | "time" | "url" | "email" | "phone" | "color";

interface CollectionProperty {
    name: string;
    originalName: string;
    type: LabelType | "relation" | "title";
    kind: "title" | "label" | "relation";
    attributeType: "label" | "relation" | null;
    attrName: string | null;
    multiplicity: "single" | "multi";
    options: string[] | null;
    inverseRelation: string | null;
    definitionName: string | null;
    numberPrecision?: number;
}

interface CollectionSchema {
    collection: BNote;
    properties: CollectionProperty[];
}

interface RelationTargetInfo {
    noteId: string;
    title: string;
    notionId?: string;
}

interface RowRecord {
    note: BNote;
    title: string;
    archived: boolean;
    labelValues: Map<string, string[]>;
    relationTargets: Map<string, RelationTargetInfo[]>;
}

interface QueryRow {
    noteId: string;
    title: string;
    archived: boolean;
    properties: Record<string, unknown>;
}

class ToolError extends Error {}

function fail(message: string): never {
    throw new ToolError(message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapError(err: unknown): { error: string } {
    if (err instanceof ToolError) {
        return { error: err.message };
    }
    return { error: err instanceof Error ? err.message : "Collection operation failed" };
}

const titleProperty: CollectionProperty = {
    name: "title",
    originalName: "title",
    type: "title",
    kind: "title",
    attributeType: null,
    attrName: null,
    multiplicity: "single",
    options: null,
    inverseRelation: null,
    definitionName: null
};

function buildCollectionSchema(collection: BNote): CollectionSchema {
    const properties: CollectionProperty[] = [ titleProperty ];
    const seenDefinitions = new Set<string>();
    const seenDefinedNames = new Set<string>();

    for (const attr of collection.getAttributes("label")) {
        if (!attr.isDefinition() || seenDefinitions.has(attr.name)) {
            continue;
        }
        seenDefinitions.add(attr.name);

        const [ defType, definedName ] = extractAttributeDefinitionTypeAndName(attr.name);
        if (!definedName || INTERNAL_ATTR_NAMES.has(definedName) || seenDefinedNames.has(definedName)) {
            continue;
        }
        seenDefinedNames.add(definedName);

        const def = attr.getDefinition();
        const multiplicity = def.multiplicity ?? "single";
        if (defType === "relation") {
            properties.push({
                name: definedName,
                originalName: def.promotedAlias ?? definedName,
                type: "relation",
                kind: "relation",
                attributeType: "relation",
                attrName: definedName,
                multiplicity,
                options: null,
                inverseRelation: def.inverseRelation ?? null,
                definitionName: attr.name
            });
        } else {
            const labelType: LabelType = def.labelType ?? "text";
            properties.push({
                name: definedName,
                originalName: def.promotedAlias ?? definedName,
                type: labelType,
                kind: "label",
                attributeType: "label",
                attrName: definedName,
                multiplicity,
                options: labelType === "select" && def.selectOptions?.length ? [ ...def.selectOptions ] : null,
                inverseRelation: null,
                definitionName: attr.name,
                ...(labelType === "number" && def.numberPrecision !== undefined && !Number.isNaN(def.numberPrecision)
                    ? { numberPrecision: def.numberPrecision }
                    : {})
            });
        }
    }

    return { collection, properties };
}

function requireCollection(collectionId: string, forWriting: boolean): BNote {
    const collection = getLlmNote(collectionId);
    if (!collection) {
        fail("Collection not found");
    }
    if (forWriting && isManagedFinanceNote(collection)) {
        fail(FINANCE_WRITE_ERROR);
    }
    if (collection.type !== "book" || collection.getLabelValue("viewType") !== "table") {
        fail("Note is not a table collection");
    }
    if (collection.isProtected || !collection.isContentAvailable()) {
        fail(forWriting ? "Collection is protected and cannot be modified" : "Collection is protected and cannot be accessed");
    }
    return collection;
}

function resolveProperty(schema: CollectionSchema, key: string): CollectionProperty {
    if (typeof key !== "string" || !key.trim()) {
        fail("Property name must be a non-empty string");
    }

    const exact = new Set<CollectionProperty>();
    for (const property of schema.properties) {
        if (property.name === key || property.originalName === key) {
            exact.add(property);
        }
    }
    if (exact.size === 1) {
        return [ ...exact ][0];
    }
    if (exact.size > 1) {
        fail(`Property '${key}' is ambiguous`);
    }

    const lower = key.toLowerCase();
    const caseInsensitive = schema.properties.filter((property) =>
        property.name.toLowerCase() === lower || property.originalName.toLowerCase() === lower);
    if (caseInsensitive.length === 1) {
        return caseInsensitive[0];
    }
    if (caseInsensitive.length > 1) {
        fail(`Property '${key}' is ambiguous`);
    }
    fail(`Property '${key}' not found in collection schema`);
}

function propertyDescription(property: CollectionProperty) {
    return {
        name: property.name,
        originalName: property.originalName,
        type: property.type,
        kind: property.kind,
        multiplicity: property.multiplicity,
        ...(property.definitionName ? { definitionName: property.definitionName } : {}),
        ...(property.attributeType ? { attributeType: property.attributeType } : {}),
        ...(property.kind === "label" ? { labelType: property.type } : {}),
        ...(property.options ? { options: [ ...property.options ] } : {}),
        ...(property.inverseRelation ? { inverseRelation: property.inverseRelation } : {}),
        ...(property.numberPrecision !== undefined ? { numberPrecision: property.numberPrecision } : {})
    };
}

function isRowVisible(row: BNote, includeArchived: boolean): boolean {
    if (row.hasLabel("_hidden") || !row.isContentAvailable()) {
        return false;
    }
    return includeArchived || !row.isArchived;
}

function getVisibleRows(collection: BNote, includeArchived: boolean): BNote[] {
    return getLlmChildNotes(collection).filter((row) => isRowVisible(row, includeArchived));
}

function useCreateKeyLabel(row: BNote): string | null {
    return row.getOwnedLabelValue(CREATE_KEY_LABEL);
}

function useUpdateKeyLabel(row: BNote): string | null {
    return row.getOwnedLabelValue(UPDATE_KEY_LABEL);
}

function buildRowRecord(row: BNote, schema: CollectionSchema): RowRecord {
    const labelValues = new Map<string, string[]>();
    const relationTargets = new Map<string, RelationTargetInfo[]>();

    for (const property of schema.properties) {
        if (property.kind === "title" || !property.attrName) {
            continue;
        }
        if (property.kind === "label") {
            const values = row.getLabels(property.attrName)
                .filter((attr) => isAttributeVisibleToLlm(attr) && attr.value !== "")
                .map((attr) => attr.value);
            labelValues.set(property.name, values);
        } else {
            const targets: RelationTargetInfo[] = [];
            const seen = new Set<string>();
            for (const attr of row.getRelations(property.attrName)) {
                if (!isAttributeVisibleToLlm(attr)) {
                    continue;
                }
                const target = getLlmNote(attr.value);
                if (!target || !target.isContentAvailable() || seen.has(target.noteId)) {
                    continue;
                }
                seen.add(target.noteId);
                const info: RelationTargetInfo = {
                    noteId: target.noteId,
                    title: target.getTitleOrProtected()
                };
                const notionId = target.getLabelValue("notionId");
                if (notionId) {
                    info.notionId = notionId;
                }
                targets.push(info);
            }
            relationTargets.set(property.name, targets);
        }
    }

    return {
        note: row,
        title: row.getTitleOrProtected(),
        archived: row.isArchived,
        labelValues,
        relationTargets
    };
}

function convertStoredLabel(property: CollectionProperty, value: string): unknown {
    switch (property.type) {
        case "number": {
            const parsed = Number(value);
            return Number.isFinite(parsed) ? parsed : value;
        }
        case "boolean":
            return value !== "false";
        default:
            return value;
    }
}

function readOutputValue(record: RowRecord, property: CollectionProperty): unknown {
    if (property.kind === "title") {
        return record.title;
    }
    if (property.kind === "relation") {
        const targets = record.relationTargets.get(property.name) ?? [];
        if (property.multiplicity === "multi") {
            return targets.map((target) => ({ ...target }));
        }
        return targets[0] ? { ...targets[0] } : null;
    }

    const values = record.labelValues.get(property.name) ?? [];
    if (property.multiplicity === "multi") {
        return values.map((value) => convertStoredLabel(property, value));
    }
    return values.length > 0 ? convertStoredLabel(property, values[0]) : null;
}

function serializeRow(record: RowRecord, selected: CollectionProperty[]): QueryRow {
    const properties: Record<string, unknown> = {};
    for (const property of selected) {
        properties[property.name] = readOutputValue(record, property);
    }
    return {
        noteId: record.note.noteId,
        title: record.title,
        archived: record.archived,
        properties
    };
}

// --- Filtering -------------------------------------------------------------------------------

type FilterOperator = "equals" | "not_equals" | "contains" | "does_not_contain" | "gt" | "gte" | "lt" | "lte"
    | "is_empty" | "is_not_empty" | "starts_with" | "ends_with";

interface FilterNode {
    and?: FilterNode[];
    or?: FilterNode[];
    not?: FilterNode;
    property?: string;
    field?: string;
    operator?: string;
    op?: string;
    value?: unknown;
    values?: unknown[];
}

const OPERATOR_ALIASES: Record<string, FilterOperator> = {
    "=": "equals",
    "==": "equals",
    eq: "equals",
    equal: "equals",
    equals: "equals",
    is: "equals",
    "!=": "not_equals",
    "<>": "not_equals",
    ne: "not_equals",
    neq: "not_equals",
    not_equal: "not_equals",
    not_equals: "not_equals",
    notequals: "not_equals",
    is_not: "not_equals",
    contains: "contains",
    contain: "contains",
    includes: "contains",
    include: "contains",
    has: "contains",
    does_not_contain: "does_not_contain",
    not_contains: "does_not_contain",
    excludes: "does_not_contain",
    exclude: "does_not_contain",
    ">": "gt",
    gt: "gt",
    greater_than: "gt",
    after: "gt",
    is_after: "gt",
    ">=": "gte",
    gte: "gte",
    greater_than_or_equal: "gte",
    greater_than_or_equals: "gte",
    on_or_after: "gte",
    is_on_or_after: "gte",
    "<": "lt",
    lt: "lt",
    less_than: "lt",
    before: "lt",
    is_before: "lt",
    "<=": "lte",
    lte: "lte",
    less_than_or_equal: "lte",
    less_than_or_equals: "lte",
    on_or_before: "lte",
    is_on_or_before: "lte",
    is_empty: "is_empty",
    empty: "is_empty",
    isempty: "is_empty",
    is_not_empty: "is_not_empty",
    not_empty: "is_not_empty",
    isnotempty: "is_not_empty",
    starts_with: "starts_with",
    startswith: "starts_with",
    ends_with: "ends_with",
    endswith: "ends_with"
};

function normalizeOperator(rawOperator: unknown): FilterOperator {
    if (typeof rawOperator !== "string" || !rawOperator.trim()) {
        fail("Filter operator must be a non-empty string");
    }
    let normalized = rawOperator.trim().toLowerCase().replace(/[\s\-]+/g, "_");
    const direct = OPERATOR_ALIASES[normalized];
    if (direct) {
        return direct;
    }
    normalized = normalized.replace(/^(enum|select|multi_select|checkbox|text|number|date)_/, "");
    const stripped = OPERATOR_ALIASES[normalized];
    if (stripped) {
        return stripped;
    }
    fail(`Unsupported filter operator '${rawOperator}'`);
}

function parseFiniteNumber(value: unknown, context: string): number {
    if (typeof value === "number") {
        if (Number.isFinite(value)) return value;
        fail(`Invalid number for ${context}`);
    }
    if (typeof value === "string" && value.trim() !== "") {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    fail(`Invalid number for ${context}`);
}

function parseBoolean(value: unknown, context: string): boolean {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
        const lower = value.trim().toLowerCase();
        if (lower === "true") return true;
        if (lower === "false") return false;
    }
    fail(`Invalid boolean for ${context}`);
}

function normalizeDateValue(property: CollectionProperty, value: unknown, context: string): string {
    if (typeof value !== "string" || !value.trim()) {
        fail(`Invalid date for ${context}`);
    }
    const parsed = dayjs(value);
    if (!parsed.isValid()) {
        fail(`Invalid date '${value}' for ${context}`);
    }
    return parsed.format(property.type === "datetime" ? "YYYY-MM-DD[T]HH:mm" : "YYYY-MM-DD");
}

interface PreparedScalarExpected {
    isArray: false;
    scalar: unknown;
}

interface PreparedArrayExpected {
    isArray: true;
    values: unknown[];
}

type PreparedExpected = PreparedScalarExpected | PreparedArrayExpected;

function prepareExpected(property: CollectionProperty, operator: FilterOperator, raw: unknown): PreparedExpected {
    if (property.kind === "relation") {
        if ([ "gt", "gte", "lt", "lte", "starts_with", "ends_with" ].includes(operator)) {
            fail(`Operator '${operator}' is not supported for relation property '${property.name}'`);
        }
        if (Array.isArray(raw)) {
            return { isArray: true, values: raw.map((item) => prepareRelationMatcher(item, property)) };
        }
        return { isArray: false, scalar: prepareRelationMatcher(raw, property) };
    }

    if (property.kind === "label" && property.type === "boolean" && ![ "equals", "not_equals" ].includes(operator)) {
        fail(`Operator '${operator}' is not supported for boolean property '${property.name}'`);
    }
    if (property.kind === "label" && property.type === "number" && [ "starts_with", "ends_with" ].includes(operator)) {
        fail(`Operator '${operator}' is not supported for number property '${property.name}'`);
    }

    if (Array.isArray(raw)) {
        if (property.multiplicity !== "multi") {
            fail(`Array filter value is not allowed for single-valued property '${property.name}'`);
        }
        if (![ "equals", "not_equals", "contains", "does_not_contain" ].includes(operator)) {
            fail(`Array filter values are not supported with operator '${operator}'`);
        }
        return { isArray: true, values: raw.map((item) => prepareScalar(property, operator, item)) };
    }

    if (raw === null) {
        fail(`Filter on '${property.name}' requires a value; use 'is_empty' to match empty values`);
    }
    return { isArray: false, scalar: prepareScalar(property, operator, raw) };
}

function prepareScalar(property: CollectionProperty, operator: FilterOperator, raw: unknown): unknown {
    const context = `property '${property.name}'`;
    if (property.kind === "title" || property.kind === "label") {
        switch (property.type) {
            case "number":
                return parseFiniteNumber(raw, context);
            case "boolean":
                return parseBoolean(raw, context);
            case "date":
            case "datetime":
                return normalizeDateValue(property, raw, context);
            default:
                if (typeof raw !== "string") {
                    fail(`Invalid value for ${context}: expected a string`);
                }
                if (operator !== "is_empty" && operator !== "is_not_empty" && raw === "" && property.type !== "text" && property.type !== "textarea") {
                    fail(`Invalid empty value for ${context}`);
                }
                return raw;
        }
    }
    fail(`Unsupported property kind '${property.kind}'`);
}

interface RelationMatcher {
    raw?: string;
    noteId?: string;
    notionId?: string;
    title?: string;
}

function prepareRelationMatcher(raw: unknown, property: CollectionProperty): RelationMatcher {
    if (typeof raw === "string") {
        if (!raw.trim()) fail(`Invalid relation filter value for '${property.name}'`);
        return { raw };
    }
    if (isPlainObject(raw)) {
        const matcher: RelationMatcher = {};
        for (const key of [ "noteId", "notionId", "title" ]) {
            const value = raw[key];
            if (value !== undefined) {
                if (typeof value !== "string" || !value.trim()) {
                    fail(`Invalid relation filter '${key}' for '${property.name}'`);
                }
                matcher[key as "noteId" | "notionId" | "title"] = value;
            }
        }
        if (!matcher.noteId && !matcher.notionId && !matcher.title) {
            fail(`Relation filter object for '${property.name}' needs noteId, notionId or title`);
        }
        return matcher;
    }
    fail(`Invalid relation filter value for '${property.name}'`);
}

function normalizeText(value: string): string {
    return value.toLocaleLowerCase();
}

function uniqueStrings(values: string[]): string[] {
    return [ ...new Set(values) ];
}

function stringSetEqual(actual: string[], expected: string[]): boolean {
    const actualSet = new Set(uniqueStrings(actual));
    const expectedSet = new Set(uniqueStrings(expected));
    if (actualSet.size !== expectedSet.size) return false;
    for (const value of expectedSet) {
        if (!actualSet.has(value)) return false;
    }
    return true;
}

function numberSetEqual(actual: number[], expected: number[]): boolean {
    const actualSet = new Set(actual);
    const expectedSet = new Set(expected);
    if (actualSet.size !== expectedSet.size) return false;
    for (const value of expectedSet) {
        if (!actualSet.has(value)) return false;
    }
    return true;
}

function compareStrings(operator: FilterOperator, actual: string, expected: string): boolean {
    switch (operator) {
        case "gt": return actual > expected;
        case "gte": return actual >= expected;
        case "lt": return actual < expected;
        case "lte": return actual <= expected;
        default: return false;
    }
}

function relationTargetMatches(target: RelationTargetInfo, matcher: RelationMatcher): boolean {
    if (matcher.raw !== undefined) {
        return target.noteId === matcher.raw
            || target.notionId === matcher.raw
            || normalizeText(target.title) === normalizeText(matcher.raw);
    }
    if (matcher.noteId !== undefined && target.noteId !== matcher.noteId) return false;
    if (matcher.notionId !== undefined && target.notionId !== matcher.notionId) return false;
    if (matcher.title !== undefined && normalizeText(target.title) !== normalizeText(matcher.title)) return false;
    return true;
}

function matchStringProperty(
    property: CollectionProperty,
    rawValues: string[],
    operator: FilterOperator,
    expected: PreparedExpected
): boolean {
    const isSelect = property.type === "select";
    const effective = property.multiplicity === "single" ? rawValues.slice(0, 1) : rawValues;
    const values = effective.map(normalizeText);

    const valueContains = (value: string, needle: string) => (
        isSelect ? value === needle : value.includes(needle)
    );

    if (operator === "equals") {
        if (expected.isArray) {
            return stringSetEqual(values, expected.values.map((item) => normalizeText(String(item))));
        }
        const target = normalizeText(String(expected.scalar));
        if (property.multiplicity === "multi") {
            return stringSetEqual(values, [ target ]);
        }
        return values.length === 1 && values[0] === target;
    }
    if (operator === "not_equals") {
        if (expected.isArray) {
            return !stringSetEqual(values, expected.values.map((item) => normalizeText(String(item))));
        }
        const target = normalizeText(String(expected.scalar));
        if (property.multiplicity === "multi") {
            return !stringSetEqual(values, [ target ]);
        }
        return !(values.length === 1 && values[0] === target);
    }
    if (operator === "contains") {
        if (expected.isArray) {
            return expected.values.every((item) => {
                const needle = normalizeText(String(item));
                return values.some((value) => valueContains(value, needle));
            });
        }
        const needle = normalizeText(String(expected.scalar));
        return values.some((value) => valueContains(value, needle));
    }
    if (operator === "does_not_contain") {
        if (expected.isArray) {
            return expected.values.every((item) => {
                const needle = normalizeText(String(item));
                return !values.some((value) => valueContains(value, needle));
            });
        }
        const needle = normalizeText(String(expected.scalar));
        return !values.some((value) => valueContains(value, needle));
    }
    if (operator === "starts_with" || operator === "ends_with") {
        const needle = normalizeText(String(expected.isArray ? expected.values[0] : expected.scalar));
        return values.some((value) => operator === "starts_with" ? value.startsWith(needle) : value.endsWith(needle));
    }
    if ([ "gt", "gte", "lt", "lte" ].includes(operator)) {
        const target = normalizeText(String(expected.isArray ? expected.values[0] : expected.scalar));
        return values.some((value) => compareStrings(operator, value, target));
    }
    return false;
}

function matchNumberProperty(values: number[], operator: FilterOperator, expected: PreparedExpected): boolean {
    if (operator === "equals") {
        if (expected.isArray) {
            return numberSetEqual(values, expected.values as number[]);
        }
        const target = expected.scalar as number;
        return values.includes(target);
    }
    if (operator === "not_equals") {
        if (expected.isArray) {
            return !numberSetEqual(values, expected.values as number[]);
        }
        return !values.includes(expected.scalar as number);
    }
    if (operator === "contains") {
        if (expected.isArray) {
            return (expected.values as number[]).every((target) => values.includes(target));
        }
        return values.includes(expected.scalar as number);
    }
    if (operator === "does_not_contain") {
        if (expected.isArray) {
            return (expected.values as number[]).every((target) => !values.includes(target));
        }
        return !values.includes(expected.scalar as number);
    }
    const target = (expected.isArray ? expected.values[0] : expected.scalar) as number;
    return values.some((value) => {
        switch (operator) {
            case "gt": return value > target;
            case "gte": return value >= target;
            case "lt": return value < target;
            case "lte": return value <= target;
            default: return false;
        }
    });
}

function matchLeaf(record: RowRecord, property: CollectionProperty, operator: FilterOperator, expected?: PreparedExpected): boolean {
    if (property.kind === "relation") {
        const targets = record.relationTargets.get(property.name) ?? [];
        if (operator === "is_empty") return targets.length === 0;
        if (operator === "is_not_empty") return targets.length > 0;
        const targetExpected = expected!;
        const matchers = targetExpected.isArray ? targetExpected.values as RelationMatcher[] : [ targetExpected.scalar as RelationMatcher ];
        const matches = (matcher: RelationMatcher) => targets.some((target) => relationTargetMatches(target, matcher));
        if (operator === "does_not_contain") {
            return targetExpected.isArray ? matchers.every((matcher) => !matches(matcher)) : !matches(matchers[0]);
        }
        if (operator === "not_equals") {
            return targetExpected.isArray ? !matchers.every(matches) : !matches(matchers[0]);
        }
        return targetExpected.isArray ? matchers.every(matches) : matches(matchers[0]);
    }

    if (property.kind === "title") {
        const values = record.title === "" ? [] : [ record.title ];
        if (operator === "is_empty") return record.title === "";
        if (operator === "is_not_empty") return record.title !== "";
        return matchStringProperty(property, values, operator, expected!);
    }

    const raw = record.labelValues.get(property.name) ?? [];
    if (operator === "is_empty") return raw.length === 0;
    if (operator === "is_not_empty") return raw.length > 0;
    const valueExpected = expected!;

    if (property.type === "number") {
        const numbers = raw.map(Number).filter(Number.isFinite);
        if (property.multiplicity === "single") {
            return numbers.length > 0 && matchNumberProperty(numbers.slice(0, 1), operator, valueExpected);
        }
        return matchNumberProperty(numbers, operator, valueExpected);
    }
    if (property.type === "boolean") {
        const actual = raw.some((value) => value !== "false");
        const target = valueExpected.isArray ? Boolean(valueExpected.values[0]) : Boolean(valueExpected.scalar);
        return operator === "equals" ? actual === target : actual !== target;
    }
    if (property.type === "date" || property.type === "datetime") {
        return matchStringProperty(property, raw, operator, valueExpected);
    }
    return matchStringProperty(property, raw, operator, valueExpected);
}

function compileFilterNode(schema: CollectionSchema, node: unknown): (record: RowRecord) => boolean {
    if (Array.isArray(node)) {
        const children = node.map((child) => compileFilterNode(schema, child));
        return (record) => children.every((child) => child(record));
    }
    if (!isPlainObject(node)) {
        fail("Filter must be an object or an array of filter objects");
    }
    const filter = node as FilterNode;
    const logicalKeys = [ "and", "or", "not" ].filter((key) => filter[key as keyof FilterNode] !== undefined);
    const hasLeaf = filter.property !== undefined || filter.field !== undefined || filter.operator !== undefined || filter.op !== undefined;

    if (logicalKeys.length > 1 || (logicalKeys.length === 1 && hasLeaf)) {
        fail("A filter node must contain exactly one of 'and', 'or', 'not' or a property condition");
    }

    if (filter.and !== undefined) {
        if (!Array.isArray(filter.and)) fail("'and' must be an array of filters");
        const children = filter.and.map((child) => compileFilterNode(schema, child));
        return (record) => children.every((child) => child(record));
    }
    if (filter.or !== undefined) {
        if (!Array.isArray(filter.or)) fail("'or' must be an array of filters");
        const children = filter.or.map((child) => compileFilterNode(schema, child));
        return (record) => children.some((child) => child(record));
    }
    if (filter.not !== undefined) {
        const child = compileFilterNode(schema, filter.not);
        return (record) => !child(record);
    }

    const propertyKey = filter.property ?? filter.field;
    if (typeof propertyKey !== "string" || !propertyKey.trim()) {
        fail("Filter condition needs a 'property' name");
    }
    const property = resolveProperty(schema, propertyKey);
    const operator = normalizeOperator(filter.operator ?? filter.op);
    const hasValue = Object.prototype.hasOwnProperty.call(filter, "value") || filter.values !== undefined;
    const rawValue = Object.prototype.hasOwnProperty.call(filter, "value") ? filter.value : filter.values;

    if (operator === "is_empty" || operator === "is_not_empty") {
        return (record) => matchLeaf(record, property, operator);
    }
    if (!hasValue || rawValue === undefined) {
        fail(`Filter on '${property.name}' with operator '${operator}' requires a value`);
    }
    const expected = prepareExpected(property, operator, rawValue);
    return (record) => matchLeaf(record, property, operator, expected);
}

function compileFilters(schema: CollectionSchema, filters: unknown): ((record: RowRecord) => boolean) | null {
    if (filters === undefined || filters === null) {
        return null;
    }
    return compileFilterNode(schema, filters);
}

// --- Sorting ---------------------------------------------------------------------------------

type SortDirection = "asc" | "desc";

interface SortSpec {
    property: CollectionProperty;
    direction: SortDirection;
}

function normalizeSortDirection(raw: unknown): SortDirection {
    if (raw === undefined) return "asc";
    if (typeof raw === "string") {
        const lower = raw.trim().toLowerCase();
        if (lower === "asc" || lower === "ascending") return "asc";
        if (lower === "desc" || lower === "descending") return "desc";
    }
    fail(`Invalid sort direction '${String(raw)}'`);
}

function propertySortValues(record: RowRecord, property: CollectionProperty): unknown {
    const value = readOutputValue(record, property);
    if (value === null || value === undefined) {
        return null;
    }
    if (Array.isArray(value)) {
        if (value.length === 0) return null;
        if (property.kind === "relation") {
            return (value as RelationTargetInfo[]).map((target) => target.title).join(", ");
        }
        return value.join(", ");
    }
    if (property.kind === "relation") {
        return (value as RelationTargetInfo).title;
    }
    return value;
}

function isMissingSortValue(value: unknown): boolean {
    return value === null || value === undefined || value === "";
}

function compareSortValues(a: unknown, b: unknown): number {
    if (typeof a === "number" && typeof b === "number") {
        return a - b;
    }
    if (typeof a === "boolean" && typeof b === "boolean") {
        return Number(a) - Number(b);
    }
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

function compileSorts(schema: CollectionSchema, rawSorts: unknown): SortSpec[] {
    if (rawSorts === undefined || rawSorts === null) {
        return [];
    }
    const list = Array.isArray(rawSorts) ? rawSorts : [ rawSorts ];
    return list.map((item) => {
        if (!isPlainObject(item)) {
            fail("Each sort specification must be an object with 'property' and optional 'direction'");
        }
        const propertyKey = item.property ?? item.field;
        if (typeof propertyKey !== "string" || !propertyKey.trim()) {
            fail("Sort specification needs a 'property' name");
        }
        const property = resolveProperty(schema, propertyKey);
        const direction = normalizeSortDirection(item.direction ?? item.order);
        return { property, direction };
    });
}

function sortRecords(records: RowRecord[], sorts: SortSpec[]): RowRecord[] {
    if (sorts.length === 0) {
        return records;
    }
    const keyed = records.map((record) => ({
        record,
        keys: sorts.map((sort) => propertySortValues(record, sort.property))
    }));
    keyed.sort((left, right) => {
        for (let index = 0; index < sorts.length; index++) {
            const sort = sorts[index];
            const leftValue = left.keys[index];
            const rightValue = right.keys[index];
            const leftMissing = isMissingSortValue(leftValue);
            const rightMissing = isMissingSortValue(rightValue);
            if (leftMissing || rightMissing) {
                if (leftMissing && rightMissing) continue;
                return leftMissing ? 1 : -1;
            }
            const comparison = compareSortValues(leftValue, rightValue);
            if (comparison !== 0) {
                return sort.direction === "desc" ? -comparison : comparison;
            }
        }
        const titleComparison = left.record.title.localeCompare(right.record.title, undefined, { numeric: true, sensitivity: "base" });
        if (titleComparison !== 0) {
            return titleComparison;
        }
        return left.record.note.noteId.localeCompare(right.record.note.noteId);
    });
    return keyed.map((entry) => entry.record);
}

// --- Input validation for writes -------------------------------------------------------------

interface OperationValue {
    kind: "replace" | "add" | "remove" | "clear";
    value?: unknown;
}

const OPERATION_KEYS: Record<string, OperationValue["kind"]> = {
    replace: "replace",
    set: "replace",
    add: "add",
    append: "add",
    remove: "remove",
    delete: "remove",
    clear: "clear",
    unset: "clear"
};

function parseOperationValue(raw: unknown): OperationValue {
    if (!isPlainObject(raw)) {
        return { kind: "replace", value: raw };
    }
    const recognized = Object.keys(raw).filter((key) => key in OPERATION_KEYS);
    const unknownKeys = Object.keys(raw).filter((key) => !(key in OPERATION_KEYS));
    if (recognized.length === 0) {
        fail("Property operation object must contain one of replace/set/add/remove/delete/clear");
    }
    if (unknownKeys.length > 0) {
        fail(`Unknown property operation key '${unknownKeys[0]}'`);
    }
    const kinds = new Set(recognized.map((key) => OPERATION_KEYS[key]));
    if (recognized.length > 1 || kinds.size > 1) {
        fail("Property operation must specify exactly one of replace/set/add/remove/delete/clear");
    }
    const key = recognized[0];
    const kind = OPERATION_KEYS[key];
    const value = raw[key];
    if (kind === "clear") {
        if (value === false) {
            fail("clear must be true");
        }
        return { kind };
    }
    if (value === undefined) {
        fail(`Operation '${key}' requires a value`);
    }
    return { kind, value };
}

function validateLabelScalar(property: CollectionProperty, raw: unknown): string {
    const context = `property '${property.name}'`;
    if (raw === null || raw === undefined) {
        fail(`Invalid null value for ${context}`);
    }
    switch (property.type) {
        case "number": {
            const number = parseFiniteNumber(raw, context);
            return String(number);
        }
        case "boolean": {
            const bool = parseBoolean(raw, context);
            return bool ? "true" : "false";
        }
        case "select": {
            if (typeof raw !== "string" || raw.trim() === "") {
                fail(`Invalid value for select ${context}: expected a non-empty string`);
            }
            const trimmed = raw.trim();
            if (property.options && property.options.length > 0) {
                const match = property.options.find((option) => option.toLocaleLowerCase() === trimmed.toLocaleLowerCase());
                if (!match) {
                    fail(`Invalid value '${raw}' for select ${context}; allowed: ${property.options.join(", ")}`);
                }
                return match;
            }
            return trimmed;
        }
        case "date":
        case "datetime":
            return normalizeDateValue(property, raw, context);
        case "url": {
            if (typeof raw !== "string" || raw.trim() === "") {
                fail(`Invalid URL for ${context}`);
            }
            try {
                new URL(raw);
            } catch {
                fail(`Invalid URL for ${context}`);
            }
            return raw;
        }
        case "email": {
            if (typeof raw !== "string" || raw.trim() === "") {
                fail(`Invalid email for ${context}`);
            }
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw.trim())) {
                fail(`Invalid email for ${context}`);
            }
            return raw;
        }
        case "time": {
            if (typeof raw !== "string" || !/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(raw.trim())) {
                fail(`Invalid time for ${context}: expected HH:mm`);
            }
            return raw.trim();
        }
        case "phone":
        case "color":
        case "textarea":
        case "text":
        default: {
            if (typeof raw !== "string") {
                fail(`Invalid value for ${context}: expected a string`);
            }
            return raw;
        }
    }
}

function normalizeStoredValue(property: CollectionProperty, raw: unknown): string[] {
    if (property.kind === "title") {
        fail(`Unsupported operation on title property`);
    }
    if (property.kind === "relation") {
        const items = Array.isArray(raw) ? raw : [ raw ];
        if (property.multiplicity === "single" && Array.isArray(raw)) {
            if (items.length > 1) {
                fail(`Property '${property.name}' is single-valued and accepts only one relation`);
            }
        }
        if (property.multiplicity === "multi" && !Array.isArray(raw)) {
            fail(`Property '${property.name}' is multi-valued and expects an array of relation targets`);
        }
        if (items.length === 0) {
            return [];
        }
        const ids: string[] = [];
        for (const item of items) {
            if (typeof item !== "string" || !item.trim()) {
                fail(`Invalid relation target for '${property.name}'`);
            }
            const targetId = item.trim();
            const target = getLlmNote(targetId);
            if (!target) {
                fail(`Relation target '${targetId}' for '${property.name}' not found`);
            }
            if (target.isProtected || !target.isContentAvailable()) {
                fail(`Relation target '${targetId}' for '${property.name}' is protected and cannot be referenced`);
            }
            if (!ids.includes(targetId)) {
                ids.push(targetId);
            }
        }
        return ids;
    }

    if (property.multiplicity === "single" && Array.isArray(raw)) {
        fail(`Property '${property.name}' is single-valued and does not accept an array`);
    }
    if (property.multiplicity === "multi" && !Array.isArray(raw)) {
        fail(`Property '${property.name}' is multi-valued and expects an array`);
    }

    const items = Array.isArray(raw) ? raw : [ raw ];
    if (items.length === 0) {
        return [];
    }
    const values: string[] = [];
    for (const item of items) {
        const value = validateLabelScalar(property, item);
        if (!values.includes(value)) {
            values.push(value);
        }
    }
    return values;
}

function normalizeWriteValue(property: CollectionProperty, raw: unknown): string[] {
    if (raw === null || raw === undefined) {
        return [];
    }
    if (property.kind !== "title" && property.kind !== "relation" && property.multiplicity === "single"
        && raw === "") {
        return [];
    }
    if (property.kind === "relation" && property.multiplicity === "single" && raw === "") {
        return [];
    }
    return normalizeStoredValue(property, raw);
}

function existingOwnedLabelValues(row: BNote, attrName: string): string[] {
    return row.getOwnedLabels(attrName)
        .map((attr) => attr.value)
        .filter((value) => value !== "");
}

function existingOwnedRelationIds(row: BNote, attrName: string): string[] {
    const ids: string[] = [];
    for (const attr of row.getOwnedRelations(attrName)) {
        if (attr.value && !ids.includes(attr.value)) {
            ids.push(attr.value);
        }
    }
    return ids;
}

function arraysEqualInOrder(left: string[], right: string[]): boolean {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

function computeFinalValues(property: CollectionProperty, existing: string[], operation: OperationValue): string[] {
    if (operation.kind === "clear") {
        return [];
    }
    const raw = operation.value;
    if (operation.kind === "replace") {
        return normalizeWriteValue(property, raw);
    }

    const input = normalizeStoredValue(property, raw);
    if (operation.kind === "add") {
        if (property.multiplicity === "single" && existing.length > 0) {
            if (input.length === 1 && input[0] === existing[0]) {
                return existing;
            }
            fail(`Cannot add a second value to single-valued property '${property.name}'; use replace`);
        }
        const result = [ ...existing ];
        for (const value of input) {
            if (property.multiplicity === "single") {
                if (result.includes(value)) continue;
                if (result.length >= 1) {
                    fail(`Cannot add a second value to single-valued property '${property.name}'; use replace`);
                }
            }
            if (!result.includes(value)) {
                result.push(value);
            }
        }
        return result;
    }

    // remove
    if (property.multiplicity === "single") {
        if (existing.length > 0 && input.includes(existing[0])) {
            return [];
        }
        return existing;
    }
    return existing.filter((value) => !input.includes(value));
}

function validateWritableProperty(property: CollectionProperty): void {
    if (property.kind === "title" || !property.attrName || !property.attributeType) {
        return;
    }
    if (isReminderServiceLabel(property.attrName)) {
        fail(`Property '${property.name}' is reserved by Trilium and cannot be written`);
    }
    if (attributeService.isAttributeDangerous(property.attributeType, property.attrName)) {
        fail(`Property '${property.name}' can run code and cannot be written through collection tools`);
    }
}

function applyStoredValues(row: BNote, property: CollectionProperty, desired: string[]): boolean {
    if (property.kind === "title" || !property.attrName || !property.attributeType) {
        fail("Cannot apply values to a non-attribute property");
    }
    validateWritableProperty(property);
    const attrName = property.attrName;
    const existingAttrs = property.kind === "label"
        ? row.getOwnedLabels(attrName)
        : row.getOwnedRelations(attrName);
    const existingValues = property.kind === "label"
        ? existingAttrs.map((attr) => attr.value).filter((value) => value !== "")
        : uniqueStrings(existingAttrs.map((attr) => attr.value).filter(Boolean));

    if (arraysEqualInOrder(existingValues, desired) && existingAttrs.length === existingValues.length) {
        return false;
    }

    for (const attr of existingAttrs) {
        attr.markAsDeleted();
    }
    for (const value of desired) {
        row.addAttribute(property.attributeType, attrName, value, false);
    }
    return true;
}

function resolveTitleInput(raw: unknown): string {
    let value: unknown;
    if (isPlainObject(raw)) {
        const allowed = [ "replace", "set" ];
        const keys = Object.keys(raw);
        if (keys.length !== 1 || !allowed.includes(keys[0])) {
            fail("Title can only be replaced with a string");
        }
        value = raw[keys[0]];
    } else {
        value = raw;
    }
    if (typeof value !== "string") {
        fail("Title must be a string");
    }
    const trimmed = value.trim();
    if (!trimmed) {
        fail("Title cannot be empty");
    }
    return trimmed;
}

function validatePropertiesInput(schema: CollectionSchema, properties: Record<string, unknown> | undefined): Map<CollectionProperty, OperationValue> {
    const map = new Map<CollectionProperty, OperationValue>();
    if (!properties) {
        return map;
    }
    for (const [ key, raw ] of Object.entries(properties)) {
        const property = resolveProperty(schema, key);
        if (map.has(property)) {
            fail(`Property '${property.name}' was specified more than once`);
        }
        validateWritableProperty(property);
        map.set(property, property.kind === "title" ? { kind: "replace", value: raw } : parseOperationValue(raw));
    }
    return map;
}

function resolveRowInCollection(schema: CollectionSchema, rowId: string, forWriting: boolean): BNote {
    const row = getLlmNote(rowId);
    if (!row) {
        fail("Row not found");
    }
    if (!row.getParentNotes().some((parent) => parent.noteId === schema.collection.noteId)) {
        fail("Row does not belong to this collection");
    }
    if (row.isProtected || !row.isContentAvailable()) {
        fail(forWriting ? "Row is protected and cannot be modified" : "Row is protected and cannot be accessed");
    }
    return row;
}

function matchRowByIdentifier(record: RowRecord, schema: CollectionSchema, identifier: Record<string, unknown>): boolean {
    if (Object.keys(identifier).length === 0) {
        fail("Match object must contain at least one property");
    }
    for (const [ key, expectedRaw ] of Object.entries(identifier)) {
        const property = resolveProperty(schema, key);
        const operator: FilterOperator = "equals";
        if (property.kind === "relation") {
            const prepared = prepareExpected(property, operator, expectedRaw);
            if (!matchLeaf(record, property, operator, prepared)) {
                return false;
            }
            continue;
        }
        if (expectedRaw === null || expectedRaw === undefined) {
            const isEmpty = matchLeaf(record, property, "is_empty");
            if (!isEmpty) return false;
            continue;
        }
        if (Array.isArray(expectedRaw) && property.multiplicity !== "multi") {
            fail(`Match value for '${property.name}' must be a single value`);
        }
        if (property.kind === "label" && property.type === "boolean" && Array.isArray(expectedRaw)) {
            fail(`Match value for boolean property '${property.name}' must be true or false`);
        }
        const prepared = prepareExpected(property, operator, expectedRaw);
        if (!matchLeaf(record, property, operator, prepared)) {
            return false;
        }
    }
    return true;
}

function findSingleRowByMatch(schema: CollectionSchema, identifier: Record<string, unknown>, includeArchived = true): BNote {
    const matches: BNote[] = [];
    for (const row of getVisibleRows(schema.collection, includeArchived)) {
        const record = buildRowRecord(row, schema);
        if (matchRowByIdentifier(record, schema, identifier)) {
            matches.push(row);
        }
    }
    if (matches.length === 0) {
        fail("Row not found");
    }
    if (matches.length > 1) {
        fail("Multiple rows match the identifier");
    }
    return matches[0];
}

function findRowByIdempotencyKey(schema: CollectionSchema, labelName: string, key: string, excludeNoteId?: string): BNote | null {
    for (const row of getLlmChildNotes(schema.collection)) {
        if (excludeNoteId && row.noteId === excludeNoteId) continue;
        const value = labelName === CREATE_KEY_LABEL ? useCreateKeyLabel(row) : useUpdateKeyLabel(row);
        if (value === key) {
            return row;
        }
    }
    return null;
}

function setRowKeyLabel(row: BNote, labelName: string, key: string): void {
    const existing = row.getOwnedLabels(labelName);
    if (existing.length === 1 && existing[0].value === key) {
        return;
    }
    for (const attr of existing) {
        attr.markAsDeleted();
    }
    row.addAttribute("label", labelName, key, false);
}

// --- Tools -----------------------------------------------------------------------------------

const filterSchema: z.ZodType<FilterNode> = z.lazy(() => z.object({
    and: z.array(filterSchema).optional(),
    or: z.array(filterSchema).optional(),
    not: filterSchema.optional(),
    property: z.string().optional(),
    field: z.string().optional(),
    operator: z.string().optional(),
    op: z.string().optional(),
    value: z.unknown().optional(),
    values: z.array(z.unknown()).optional()
}));

const sortDirectionSchema = z.union([ z.enum([ "asc", "desc", "ascending", "descending" ]), z.string() ]);
const sortSchema = z.union([
    z.object({
        property: z.string().optional(),
        field: z.string().optional(),
        direction: sortDirectionSchema.optional(),
        order: sortDirectionSchema.optional()
    }),
    z.array(z.object({
        property: z.string().optional(),
        field: z.string().optional(),
        direction: sortDirectionSchema.optional(),
        order: sortDirectionSchema.optional()
    }))
]);

const propertyNamesSchema = z.union([ z.string(), z.array(z.string()) ]);

const propertyOperationSchema = z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(z.unknown()),
    z.object({
        replace: z.unknown().optional(),
        set: z.unknown().optional(),
        add: z.unknown().optional(),
        append: z.unknown().optional(),
        remove: z.unknown().optional(),
        delete: z.unknown().optional(),
        clear: z.boolean().optional(),
        unset: z.boolean().optional()
    })
]);

function selectProperties(schema: CollectionSchema, rawProperties: unknown): CollectionProperty[] {
    if (rawProperties === undefined || rawProperties === null || rawProperties === "all" || rawProperties === "*") {
        return schema.properties;
    }
    let names: string[];
    if (typeof rawProperties === "string") {
        names = [ rawProperties ];
    } else if (Array.isArray(rawProperties)) {
        names = rawProperties.map((item) => {
            if (typeof item !== "string") fail("Property names must be strings");
            return item;
        });
    } else {
        fail("'properties' must be 'all' or an array of property names");
    }
    const selected: CollectionProperty[] = [];
    for (const name of names) {
        if (name === "*" || name.toLowerCase() === "all") {
            return schema.properties;
        }
        const property = resolveProperty(schema, name);
        if (!selected.includes(property)) {
            selected.push(property);
        }
    }
    return selected;
}

function performQuery(args: any): Record<string, unknown> {
    const collection = requireCollection(args.collectionId, false);
    const schema = buildCollectionSchema(collection);
    const includeArchived = args.includeArchived === true;
    const selected = selectProperties(schema, args.properties);
    const predicate = compileFilters(schema, args.filters);
    const sorts = compileSorts(schema, args.sort);
    const search = typeof args.search === "string" && args.search.trim() !== "" ? args.search : null;

    const offset = args.offset === undefined ? 0 : Number(args.offset);
    const limit = args.limit === undefined ? 50 : Number(args.limit);
    if (!Number.isInteger(offset) || offset < 0) {
        fail("offset must be a non-negative integer");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
        fail("limit must be an integer between 1 and 1000");
    }

    let rows = getVisibleRows(collection, includeArchived);
    if (search !== null) {
        const searchContext = new SearchContext({
            ancestorNoteId: collection.noteId,
            ancestorDepth: "eq1",
            includeArchivedNotes: includeArchived,
            fastSearch: args.fastSearch === true
        });
        let resultNoteIds: Set<string>;
        try {
            resultNoteIds = new Set(searchService.findResultsWithQuery(search, searchContext).map((result) => result.noteId));
        } catch (err) {
            fail(`Invalid search query: ${err instanceof Error ? err.message : "search failed"}`);
        }
        rows = rows.filter((row) => resultNoteIds.has(row.noteId));
    }

    let records = rows.map((row) => buildRowRecord(row, schema));
    if (predicate) {
        records = records.filter(predicate);
    }
    records = sortRecords(records, sorts);

    const totalCount = records.length;
    const pageRecords = records.slice(offset, offset + limit);
    const serialized = pageRecords.map((record) => serializeRow(record, selected));

    return {
        collectionId: collection.noteId,
        collectionTitle: collection.getTitleOrProtected(),
        totalCount,
        count: serialized.length,
        offset,
        limit,
        hasMore: offset + serialized.length < totalCount,
        nextOffset: offset + serialized.length < totalCount ? offset + serialized.length : null,
        properties: selected.map((property) => property.name),
        rows: serialized
    };
}

function baseRowResponse(collection: BNote, schema: CollectionSchema, row: BNote) {
    const record = buildRowRecord(row, schema);
    return serializeRow(record, schema.properties);
}

function performCreate(args: any): Record<string, unknown> {
    const collection = requireCollection(args.collectionId, true);
    const schema = buildCollectionSchema(collection);
    const idempotencyKey = typeof args.idempotencyKey === "string" && args.idempotencyKey.trim() !== ""
        ? args.idempotencyKey.trim()
        : null;

    if (idempotencyKey) {
        const existingByKey = findRowByIdempotencyKey(schema, CREATE_KEY_LABEL, idempotencyKey);
        if (existingByKey) {
            const row = baseRowResponse(collection, schema, existingByKey);
            return {
                success: true,
                collectionId: collection.noteId,
                noteId: row.noteId,
                title: row.title,
                deduplicated: true,
                row
            };
        }
    }

    const operationValues = validatePropertiesInput(schema, args.properties);
    let title: string | null = null;
    const titlePropertyOps: OperationValue[] = [];
    for (const [ property, operation ] of operationValues) {
        if (property.kind === "title") {
            titlePropertyOps.push(operation);
        }
    }
    if (titlePropertyOps.length > 0) {
        title = resolveTitleInput(titlePropertyOps[0].value);
    }
    if (args.title !== undefined) {
        if (typeof args.title !== "string" || args.title.trim() === "") {
            fail("title must be a non-empty string");
        }
        const trimmed = args.title.trim();
        if (title !== null && title !== trimmed) {
            fail("Title was provided both as 'title' and in 'properties' with different values");
        }
        title = trimmed;
    }
    if (title === null) {
        title = "Untitled";
    }
    if (args.content !== undefined && typeof args.content !== "string") {
        fail("content must be a string");
    }

    // Resolve every property operation before creating anything.
    const desiredByProperty = new Map<CollectionProperty, string[]>();
    for (const [ property, operation ] of operationValues) {
        if (property.kind === "title") continue;
        const desired = computeFinalValues(property, [], operation);
        desiredByProperty.set(property, desired);
    }

    const content = typeof args.content === "string"
        ? markdownImport.renderToHtml(args.content, title)
        : "";
    const note = getSql().transactional(() => {
        const { note } = noteService.createNewNote({
            parentNoteId: collection.noteId,
            title,
            content,
            type: "text",
            mime: "text/html"
        });

        for (const [ property, desired ] of desiredByProperty) {
            if (property.kind !== "title") {
                applyStoredValues(note, property, desired);
            }
        }
        if (idempotencyKey) {
            setRowKeyLabel(note, CREATE_KEY_LABEL, idempotencyKey);
        }
        if (typeof args.content === "string" && args.content !== "") {
            scanWrittenContent(note);
        }
        return note;
    });

    const row = baseRowResponse(collection, schema, note);
    return {
        success: true,
        collectionId: collection.noteId,
        noteId: row.noteId,
        title: row.title,
        deduplicated: false,
        row
    };
}

function performUpdate(args: any): Record<string, unknown> {
    const collection = requireCollection(args.collectionId, true);
    const schema = buildCollectionSchema(collection);
    const rowId = typeof args.rowId === "string" ? args.rowId : (typeof args.noteId === "string" ? args.noteId : null);
    const match = args.match !== undefined ? args.match : args.identifier;
    if (rowId === null && match === undefined) {
        fail("Either rowId or match is required");
    }
    if (match !== undefined && !isPlainObject(match)) {
        fail("match must be an object mapping property names to values");
    }

    let row: BNote;
    if (rowId !== null) {
        row = resolveRowInCollection(schema, rowId, true);
        if (match !== undefined) {
            const record = buildRowRecord(row, schema);
            if (!matchRowByIdentifier(record, schema, match)) {
                fail("Row does not match the provided identifier");
            }
        }
    } else {
        row = findSingleRowByMatch(schema, match as Record<string, unknown>, true);
        if (row.isProtected || !row.isContentAvailable()) {
            fail("Row is protected and cannot be modified");
        }
    }

    const idempotencyKey = typeof args.idempotencyKey === "string" && args.idempotencyKey.trim() !== ""
        ? args.idempotencyKey.trim()
        : null;
    if (idempotencyKey) {
        const currentKey = useUpdateKeyLabel(row);
        if (currentKey === idempotencyKey) {
            const existingRow = baseRowResponse(collection, schema, row);
            return {
                success: true,
                collectionId: collection.noteId,
                noteId: existingRow.noteId,
                title: existingRow.title,
                updatedProperties: [],
                idempotent: true,
                row: existingRow
            };
        }
        const otherRow = findRowByIdempotencyKey(schema, UPDATE_KEY_LABEL, idempotencyKey, row.noteId);
        if (otherRow) {
            fail("Idempotency key has already been used for another row");
        }
    }

    const operationValues = validatePropertiesInput(schema, args.properties);
    let newTitle: string | null = null;
    for (const [ property, operation ] of operationValues) {
        if (property.kind === "title") {
            newTitle = resolveTitleInput(operation.value);
            break;
        }
    }
    if (args.title !== undefined) {
        if (typeof args.title !== "string" || args.title.trim() === "") {
            fail("title must be a non-empty string");
        }
        const trimmed = args.title.trim();
        if (newTitle !== null && newTitle !== trimmed) {
            fail("Title was provided both as 'title' and in 'properties' with different values");
        }
        newTitle = trimmed;
    }
    if (args.content !== undefined && typeof args.content !== "string") {
        fail("content must be a string");
    }

    // Validate and compute every property change before mutating the row.
    const changes = new Map<CollectionProperty, { operation: OperationValue; desired: string[] }>();
    for (const [ property, operation ] of operationValues) {
        if (property.kind === "title") continue;
        const existing = property.kind === "relation"
            ? existingOwnedRelationIds(row, property.attrName!)
            : existingOwnedLabelValues(row, property.attrName!);
        const desired = computeFinalValues(property, existing, operation);
        changes.set(property, { operation, desired });
    }

    const updatedProperties: string[] = [];
    let titleChanged = false;
    let contentChanged = false;

    getSql().transactional(() => {
        if (newTitle !== null && newTitle !== row.title) {
            row.title = newTitle;
            row.save();
            titleChanged = true;
        }
        if (typeof args.content === "string") {
            const currentContent = getNoteContentForLlm(row);
            if (currentContent !== args.content) {
                saveLlmRevision(row);
                setNoteContentFromLlm(row, args.content);
                scanWrittenContent(row);
                contentChanged = true;
            }
        }

        for (const [ property, change ] of changes) {
            if (applyStoredValues(row, property, change.desired)) {
                updatedProperties.push(property.name);
            }
        }
        if (idempotencyKey) {
            setRowKeyLabel(row, UPDATE_KEY_LABEL, idempotencyKey);
        }
    });

    const updatedRow = baseRowResponse(collection, schema, row);
    return {
        success: true,
        collectionId: collection.noteId,
        noteId: updatedRow.noteId,
        title: updatedRow.title,
        updatedProperties,
        titleChanged,
        contentChanged,
        idempotent: false,
        row: updatedRow
    };
}

export const collectionTools = defineTools({
    get_collection_schema: {
        description: [
            "Inspect a Trilium table collection (a 'book' note with #viewType=table) and return its columns.",
            "Columns come from the collection's label:/relation: attribute definitions (including inherited ones).",
            "The synthetic 'title' property holds each row note's title. Select columns include their",
            "full option list, multiplicity, and relation inverse metadata. Property names and display",
            "aliases are both accepted by the other collection tools."
        ].join(" "),
        inputSchema: z.object({
            collectionId: z.string().describe("The note ID of the table collection")
        }),
        execute: (args) => {
            try {
                const collection = requireCollection(args.collectionId, false);
                const schema = buildCollectionSchema(collection);
                return {
                    collectionId: collection.noteId,
                    title: collection.getTitleOrProtected(),
                    viewType: "table",
                    propertyCount: schema.properties.length,
                    properties: schema.properties.map(propertyDescription)
                };
            } catch (err) {
                return unwrapError(err);
            }
        }
    },

    query_collection: {
        description: [
            "Query rows of a Trilium table collection. Rows are the collection's direct child notes.",
            "Returns typed properties in one structured response (filtered properties or all by default),",
            "with filtering (nested and/or/not; operators equals, not_equals, contains, does_not_contain,",
            "gt, gte, lt, lte, starts_with, ends_with, is_empty, is_not_empty), multi-property sorting,",
            "pagination (offset/limit, max 1000) and totalCount. Supports select/multi-select exact",
            "membership, number/boolean/date comparisons, relation matching by noteId/notionId/title,",
            "and optional full-text search scoped to the collection. Protected rows and rows excluded",
            "from the assistant are omitted."
        ].join(" "),
        inputSchema: z.object({
            collectionId: z.string().describe("The note ID of the table collection"),
            properties: propertyNamesSchema.optional().describe("'all' (default) or a list of property names/aliases to return"),
            filters: z.union([ filterSchema, z.array(filterSchema) ]).optional()
                .describe("A filter object (property/operator/value or nested and/or/not) or an implicit AND array"),
            sort: sortSchema.optional().describe("One sort spec or a list of { property, direction: 'asc'|'desc' }"),
            offset: z.number().int().min(0).optional().describe("Rows to skip; defaults to 0"),
            limit: z.number().int().min(1).max(1000).optional().describe("Page size (1-1000); defaults to 50"),
            includeArchived: z.boolean().optional().describe("Include archived rows when true"),
            search: z.string().optional().describe("Optional full-text search query scoped to the collection"),
            fastSearch: z.boolean().optional().describe("Skip content search for the optional full-text query")
        }),
        execute: (args) => {
            try {
                return performQuery(args);
            } catch (err) {
                return unwrapError(err);
            }
        }
    },

    create_collection_row: {
        description: [
            "Create a new row (child note) in a Trilium table collection with many properties in one call.",
            "Values are validated against the collection schema: property names/aliases, types, select",
            "options, single/multi multiplicity, date formats and relation targets. Direct values replace",
            "the property; operations { replace/set, add }, { remove/delete }, { clear: true } are also accepted.",
            "If idempotencyKey is provided, retrying returns the already-created row (deduplicated: true)",
            "instead of creating a duplicate. Title and Markdown content can be supplied."
        ].join(" "),
        inputSchema: z.object({
            collectionId: z.string().describe("The note ID of the table collection"),
            title: z.string().optional().describe("Row title (or pass the title property inside properties)"),
            properties: z.record(z.string(), propertyOperationSchema).optional()
                .describe("Map of property name/alias to value or operation object"),
            content: z.string().optional().describe("Optional Markdown body for the row note"),
            idempotencyKey: z.string().optional().describe("Optional request key; repeated calls return the same row")
        }),
        mutates: true,
        additive: true,
        execute: (args) => {
            try {
                return performCreate(args);
            } catch (err) {
                return unwrapError(err);
            }
        }
    },

    update_collection_row: {
        description: [
            "Update many properties of one row in a Trilium table collection atomically in a single call.",
            "Unspecified properties are never touched. Direct values replace the property; operations",
            "distinguish adding to multi-valued values ({ add: ... }), replacing ({ replace/set: ... }),",
            "removing specific values ({ remove/delete: ... }) and clearing ({ clear: true }). Multi-select",
            "options and relations are preserved unless explicitly changed. Every value, select option,",
            "relation target and multiplicity is validated before any write. Identify the row by rowId",
            "(its note ID) or match (unique property value). With idempotencyKey, replaying the same call",
            "returns the current row with idempotent: true."
        ].join(" "),
        inputSchema: z.object({
            collectionId: z.string().describe("The note ID of the table collection"),
            rowId: z.string().optional().describe("The row note ID"),
            noteId: z.string().optional().describe("Alias for rowId"),
            match: z.record(z.string(), z.unknown()).optional()
                .describe("Identifier map of property names to values; must identify exactly one row"),
            identifier: z.record(z.string(), z.unknown()).optional().describe("Alias for match"),
            properties: z.record(z.string(), propertyOperationSchema).optional()
                .describe("Map of property name/alias to value or { replace/set | add | remove/delete | clear }"),
            title: z.string().optional().describe("New row title"),
            content: z.string().optional().describe("New Markdown body for the row note"),
            idempotencyKey: z.string().optional().describe("Optional request key; repeated calls are no-ops")
        }),
        mutates: true,
        execute: (args) => {
            try {
                return performUpdate(args);
            } catch (err) {
                return unwrapError(err);
            }
        }
    }
});
