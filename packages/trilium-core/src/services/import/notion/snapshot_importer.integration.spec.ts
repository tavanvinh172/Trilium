import { describe, expect, it } from "vitest";

import becca from "../../../becca/becca.js";
import type BNote from "../../../becca/entities/bnote.js";
import { getContext } from "../../context.js";
import TaskContext from "../../task_context.js";
import notionSnapshotImportService from "./snapshot_importer.js";
import { parseNotionSnapshot } from "./snapshot.js";

const VOCAB_DS = "394f819d-e226-4d36-9b74-4b19682bbb70";
const ATTEMPTS_DS = "a3530199-c317-46e1-acee-46608d57b259";

function makeSnapshot() {
    return {
        format: "trilium-notion-snapshot",
        version: 1,
        exportedAt: "2026-01-10T00:00:00Z",
        source: { provider: "notion", workspace: "integration-test" },
        databases: [
            {
                id: "db-vocab",
                title: "Vocabulary",
                url: "https://notion.example/db-vocab",
                dataSources: [{
                    id: VOCAB_DS,
                    name: "Vocabulary",
                    description: "Vocabulary bank",
                    properties: [
                        { name: "Word", type: "title" },
                        { name: "Status", type: "select", options: [
                            { name: "Learning" }, { name: "Mastered" }, { name: "Unused" }
                        ] },
                        { name: "Incorrect", type: "number" },
                        { name: "Tags", type: "multi_select", options: [ { name: "A" }, { name: "B" } ] },
                        { name: "Due", type: "date" },
                        { name: "Range", type: "date" },
                        { name: "Seen", type: "checkbox" },
                        { name: "URL", type: "url" },
                        { name: "Email", type: "email" },
                        { name: "Phone", type: "phone_number" },
                        { name: "Notes", type: "rich_text" },
                        {
                            name: "Attempts",
                            type: "relation",
                            relation: {
                                dataSourceId: ATTEMPTS_DS,
                                propertyId: "prop-attempts",
                                reciprocalPropertyName: "Learning Item"
                            }
                        },
                        { name: "Formula", type: "formula" }
                    ],
                    views: [
                        {
                            id: "view-learning",
                            name: "Learning",
                            type: "table",
                            config: {
                                advancedFilter: {
                                    operator: "or",
                                    type: "group",
                                    filters: [
                                        { property: "Status", operator: "enum_is", value: { value: "Learning" } },
                                        { property: "Status", operator: "enum_is", value: { value: "Reviewing" } }
                                    ]
                                },
                                sorts: [ { property: "Incorrect", direction: "descending" } ],
                                displayProperties: [ "Word", "Status", "Incorrect" ]
                            }
                        },
                        {
                            id: "view-topics",
                            name: "By topic",
                            type: "table",
                            config: {
                                simpleFilters: [
                                    { filter: { property: "Tags", operator: "enum_contains", value: { type: "exact" } } }
                                ]
                            }
                        },
                        {
                            id: "view-multi-sort",
                            name: "Sorted",
                            type: "table",
                            config: {
                                simpleFilters: [
                                    { filter: { property: "Status", operator: "enum_contains", value: { value: "Mastered" } } }
                                ],
                                groupBy: { property: "Tags", type: "multi_select" },
                                sorts: [
                                    { property: "Incorrect", direction: "descending" },
                                    { property: "Word", direction: "ascending" }
                                ]
                            }
                        },
                        {
                            id: "view-seen",
                            name: "Seen",
                            type: "table",
                            config: {
                                simpleFilters: [
                                    { filter: { property: "Seen", operator: "checkbox_is", value: { value: true } } }
                                ],
                                sorts: [ { property: "Word", direction: "ascending" } ]
                            }
                        }
                    ]
                }]
            },
            {
                id: "db-attempts",
                title: "Attempts",
                dataSources: [{
                    id: ATTEMPTS_DS,
                    name: "Attempts",
                    properties: [
                        { name: "Title", type: "title" },
                        {
                            name: "Learning Item",
                            type: "relation",
                            relation: {
                                dataSourceId: VOCAB_DS,
                                reciprocalPropertyName: "Attempts"
                            }
                        },
                        { name: "Result", type: "select", options: [ { name: "Correct" }, { name: "Wrong" } ] },
                        { name: "Date", type: "date" },
                        { name: "Mistake", type: "relation", relation: { dataSourceId: VOCAB_DS } }
                    ],
                    views: [
                        {
                            id: "view-attempts-date",
                            name: "Attempts by date",
                            type: "table",
                            config: {
                                groupBy: { property: "Result", type: "select" },
                                sorts: [ { property: "Date", direction: "ascending" } ]
                            }
                        }
                    ]
                }]
            }
        ],
        pages: [
            {
                id: "word-1",
                url: "https://notion.example/word-1",
                databaseId: "db-vocab",
                dataSourceId: VOCAB_DS,
                createdTime: "2026-01-01T01:02:03.000Z",
                lastEditedTime: "2026-01-05T04:05:06.000Z",
                title: "hello",
                properties: {
                    Word: "hello",
                    Status: "Learning",
                    Incorrect: 0,
                    Tags: [ "A" ],
                    Due: null,
                    Range: { start: "2026-01-01", end: "2026-01-03" },
                    Seen: false,
                    URL: "https://example.com/hello",
                    Email: "hello@example.com",
                    Phone: "+84 123 456",
                    Notes: "first note",
                    Attempts: [ "attempt-1", "missing-attempt" ],
                    Formula: "raw formula"
                },
                content: "<p>Hello <b>world</b> <mention url=\"https://notion.example/page\">child</mention> <date start=\"2026-01-02\" />.</p>\n<toggle>\nSummary line\n\nToggle body\n</toggle>\n### Heading\n<script>evil()</script>",
                contentStatus: "present"
            },
            {
                id: "word-2",
                url: "https://notion.example/word-2",
                databaseId: "db-vocab",
                dataSourceId: VOCAB_DS,
                createdTime: null,
                lastEditedTime: "2026-02-02T00:00:00Z",
                title: "world",
                properties: {
                    Word: "world",
                    Status: "Mastered",
                    Incorrect: null,
                    Due: { start: "2026-02-01" },
                    Range: null,
                    Seen: false,
                    URL: "",
                    Email: null,
                    Notes: "",
                    Attempts: []
                },
                content: null,
                contentStatus: "blank"
            },
            {
                id: "attempt-1",
                url: "https://notion.example/attempt-1",
                databaseId: "db-attempts",
                dataSourceId: ATTEMPTS_DS,
                createdTime: "2026-01-02T10:30:00.000Z",
                lastEditedTime: "2026-01-02T10:30:00.000Z",
                title: "Attempt 1",
                properties: {
                    Title: "Attempt 1",
                    "Learning Item": [ "word-1" ],
                    Result: "Correct",
                    Date: { start: "2026-01-02T10:30", isDateTime: true },
                    Mistake: [ "missing-vocab" ]
                },
                content: null,
                contentStatus: "blank"
            },
            {
                id: "attempt-2",
                url: "https://notion.example/attempt-2",
                databaseId: "db-attempts",
                dataSourceId: ATTEMPTS_DS,
                createdTime: "2026-01-03T00:00:00.000Z",
                lastEditedTime: "2026-01-03T00:00:00.000Z",
                title: "Attempt 2",
                properties: {
                    Title: "Attempt 2",
                    "Learning Item": [ "word-1" ],
                    Result: "Wrong",
                    Date: { start: "2026-01-03" },
                    Mistake: []
                },
                content: null,
                contentStatus: "blank"
            }
        ],
        statistics: { pageCount: 4 }
    };
}

async function runImport(root: BNote, snapshot: unknown, taskId = "snapshot-integration") {
    const taskContext = TaskContext.getInstance(taskId, "importNotes", { safeImport: true });
    return new Promise<BNote>((resolve, reject) => {
        void getContext().init(async () => {
            try {
                const importRoot = becca.getNoteOrThrow("root");
                resolve(await notionSnapshotImportService.importSnapshot(taskContext, snapshot, importRoot));
            } catch (err) {
                reject(err);
            }
        });
    });
}

function attachmentJson(note: BNote, title: string) {
    const attachment = note.getAttachmentByTitle(title);
    expect(attachment, `attachment ${title}`).toBeTruthy();
    const content = attachment!.getContent() as unknown;
    const text = typeof content === "string" ? content : new TextDecoder().decode(content as Uint8Array);
    return JSON.parse(text);
}

function childByLabel(parent: BNote, label: string, value: string): BNote | undefined {
    return parent.getChildNotes().find((child) => child.getOwnedLabelValue(label) === value);
}

describe("Notion snapshot parser", () => {
    it("rejects malformed snapshot structures", () => {
        expect(() => parseNotionSnapshot({ format: "other", version: 1, databases: [], pages: [] }))
            .toThrow(/expected format/);
        expect(() => parseNotionSnapshot({ format: "trilium-notion-snapshot", version: 2, databases: [], pages: [] }))
            .toThrow(/Unsupported snapshot version/);
        expect(() => parseNotionSnapshot({
            format: "trilium-notion-snapshot",
            version: 1,
            databases: [{
                id: "db",
                dataSources: [{ id: "ds", properties: [], views: [] }]
            }],
            pages: [{
                id: "p1",
                databaseId: "other-db",
                dataSourceId: "ds",
                properties: {}
            }]
        })).toThrow(/inconsistent databaseId\/dataSourceId/);
    });
});

describe("Notion snapshot importer — integration", () => {
    it("imports schema, typed values, relations, placeholders, views and reports, and is idempotent", async () => {
        const snapshot = makeSnapshot();
        const root = await runImport(becca.getNoteOrThrow("root"), snapshot);

        const mapping = attachmentJson(root, "notion-import-mapping.json");
        const report = attachmentJson(root, "notion-import-report.json");
        expect(report.errors).toEqual([]);
        expect(report.safeImport).toBe(true);

        // Collections: one table collection per data source, located by Notion data-source label.
        const vocabCollection = childByLabel(root, "notionDataSourceId", VOCAB_DS);
        const attemptsCollection = childByLabel(root, "notionDataSourceId", ATTEMPTS_DS);
        expect(vocabCollection?.type).toBe("book");
        expect(vocabCollection?.getLabelValue("viewType")).toBe("table");
        expect(attemptsCollection?.type).toBe("book");
        expect(vocabCollection?.getOwnedLabelValue("notionImportManaged")).toBe("true");

        // Complete schema: unused select options and relation inverse survive as promoted definitions.
        const statusDef = vocabCollection!.getOwnedLabels("label:status")[0];
        expect(statusDef.isInheritable).toBe(true);
        const parsedStatus = statusDef.getDefinition();
        expect(parsedStatus.selectOptions).toEqual([ "Learning", "Mastered", "Unused" ]);
        expect(parsedStatus.promotedAlias).toBe("Status");
        expect(parsedStatus.multiplicity).toBe("single");
        const attemptsDef = vocabCollection!.getOwnedLabels("relation:attempts")[0];
        expect(attemptsDef.getDefinition().inverseRelation).toBe("learningItem");
        expect(attemptsDef.getDefinition().multiplicity).toBe("multi");
        const learningItemDef = attemptsCollection!.getOwnedLabels("relation:learningItem")[0];
        expect(learningItemDef.getDefinition().inverseRelation).toBe("attempts");
        // Synthetic end column for a date range and fallback for unsupported formula type.
        expect(vocabCollection!.getOwnedLabels("label:rangeEnd").length).toBe(1);
        expect(vocabCollection!.getOwnedLabels("label:formula").length).toBe(1);

        // Rows: direct child notes with source ids, content and timestamps.
        const word1 = childByLabel(vocabCollection!, "notionId", "word-1");
        const word2 = childByLabel(vocabCollection!, "notionId", "word-2");
        const attempt1 = childByLabel(attemptsCollection!, "notionId", "attempt-1");
        const attempt2 = childByLabel(attemptsCollection!, "notionId", "attempt-2");
        expect(word1).toBeTruthy();
        expect(word2).toBeTruthy();
        expect(attempt1).toBeTruthy();
        expect(attempt2).toBeTruthy();
        expect(word1!.type).toBe("text");
        expect(word1!.title).toBe("hello");
        expect(word1!.utcDateCreated).toContain("2026-01-01");
        expect(word1!.utcDateModified).toContain("2026-01-05");
        expect(word1!.getContent()).toContain("Hello");
        expect(word1!.getContent()).toContain("<a href=\"https://notion.example/page\">child</a>");
        expect(word1!.getContent()).toContain("<time title=\"2026-01-02\">2026-01-02</time>");
        expect(word1!.getContent()).toContain("<summary>Summary line</summary>");
        expect(word1!.getContent()).toContain("<div>Toggle body</div>");
        expect(word1!.getContent()).toContain("<h4>Heading</h4>");
        expect(word1!.getContent()).not.toContain("script");
        expect(word1!.getContent()).not.toContain("mention");
        expect(word1!.getContent()).not.toContain("<date");
        expect(word1!.getContent()).not.toContain("toggle>");
        expect(word2!.getContent()).toBe("");

        // Zero vs null vs empty string and boolean false are preserved as values/absence as appropriate.
        expect(word1!.getOwnedLabelValues("incorrect")).toEqual([ "0" ]);
        expect(word1!.getOwnedLabelValues("seen")).toEqual([ "false" ]);
        expect(word1!.getOwnedLabelValues("tags")).toEqual([ "A" ]);
        expect(word1!.getOwnedLabelValues("status")).toEqual([ "Learning" ]);
        expect(word1!.getOwnedLabelValues("range")).toEqual([ "2026-01-01" ]);
        expect(word1!.getOwnedLabelValues("rangeEnd")).toEqual([ "2026-01-03" ]);
        expect(word1!.getOwnedLabelValues("phone")).toEqual([ "+84 123 456" ]);
        expect(word2!.getOwnedLabelValues("incorrect")).toEqual([]);
        expect(word2!.getOwnedLabelValues("due")).toEqual([ "2026-02-01" ]);
        expect(word2!.getOwnedLabelValues("notes")).toEqual([]);
        expect(word2!.getOwnedLabelValues("email")).toEqual([]);
        expect(word2!.getOwnedLabelValues("seen")).toEqual([ "false" ]);

        // Dates resolved to datetime in Attempts because one value carries a clock time.
        expect(attempt1!.getOwnedLabelValues("date")).toEqual([ "2026-01-02T10:30" ]);
        expect(attempt2!.getOwnedLabelValues("date")).toEqual([ "2026-01-03T00:00" ]);

        // Relations are preserved on both sides and unresolved targets become labeled placeholders.
        const word1Targets = word1!.getOwnedRelations("attempts").map((attr) => attr.value);
        expect(word1Targets).toContain(attempt1!.noteId);
        expect(attempt1!.getOwnedRelations("learningItem").map((attr) => attr.value)).toContain(word1!.noteId);
        const auxRoot = childByLabel(root, "notionImportAuxiliary", "true");
        expect(auxRoot).toBeTruthy();
        const placeholderAttempt = childByLabel(auxRoot!, "notionId", "missing-attempt");
        const placeholderVocab = childByLabel(auxRoot!, "notionId", "missing-vocab");
        expect(placeholderAttempt?.getOwnedLabelValue("notionUnresolvedReference")).toBe("true");
        expect(placeholderVocab?.getOwnedLabelValue("notionUnresolvedReference")).toBe("true");
        expect(word1Targets).toContain(placeholderAttempt!.noteId);
        expect(attempt1!.getOwnedRelations("mistake").map((attr) => attr.value)).toContain(placeholderVocab!.noteId);
        expect(report.unresolvedRelations).toHaveLength(2);
        expect(report.unresolvedRelations.map((entry: any) => entry.targetPageId).sort())
            .toEqual([ "missing-attempt", "missing-vocab" ]);
        expect(report.counts.placeholders.uniqueTargets).toBe(2);
        expect(report.counts.placeholders.created).toBe(2);
        expect(mapping.unresolvedRelationPlaceholders).toHaveLength(2);

        // Mapping traces database -> collection, page -> note and property -> attribute.
        const vocabMapping = mapping.databases.find((entry: any) => entry.notionDataSourceId === VOCAB_DS);
        expect(vocabMapping.collectionNoteId).toBe(vocabCollection!.noteId);
        expect(mapping.pages.find((entry: any) => entry.notionPageId === "word-1").noteId).toBe(word1!.noteId);
        const attemptsProp = mapping.properties.find((entry: any) => entry.notionDataSourceId === VOCAB_DS && entry.notionPropertyName === "Attempts");
        expect(attemptsProp).toMatchObject({
            kind: "relation",
            attributeName: "attempts",
            attributeType: "relation",
            multiplicity: "multi",
            inverseRelation: "learningItem"
        });
        const statusProp = mapping.properties.find((entry: any) => entry.notionDataSourceId === VOCAB_DS && entry.notionPropertyName === "Status");
        expect(statusProp.options).toEqual([ "Learning", "Mastered", "Unused" ]);

        // Views become saved searches under the auxiliary folder, with translated filters/sorts.
        const learningView = childByLabel(auxRoot!, "notionViewId", "view-learning");
        expect(learningView?.type).toBe("search");
        expect(learningView?.getOwnedLabelValue("ancestorDepth")).toBe("eq1");
        expect(learningView?.getOwnedRelationValue("ancestor")).toBe(vocabCollection!.noteId);
        expect(learningView?.getOwnedLabelValue("searchString")).toBe("(#status=Learning or #status=Reviewing)");
        expect(learningView?.getOwnedLabelValue("orderBy")).toBe("#incorrect");
        expect(learningView?.getOwnedLabelValue("orderDirection")).toBe("desc");
        const topicView = childByLabel(auxRoot!, "notionViewId", "view-topics");
        expect(topicView?.getOwnedLabelValue("searchString")).toBe("");
        const multiSortView = childByLabel(auxRoot!, "notionViewId", "view-multi-sort");
        expect(multiSortView?.getOwnedLabelValue("searchString")).toBe("#status~=Mastered");
        expect(multiSortView?.getOwnedLabelValue("notionViewGroupBy")).toContain("Tags");
        expect(multiSortView?.getOwnedLabelValue("notionViewSorts")).toContain("Word");
        const attemptsDateView = childByLabel(auxRoot!, "notionViewId", "view-attempts-date");
        expect(attemptsDateView?.getOwnedLabelValue("orderBy")).toBe("#date");
        expect(attemptsDateView?.getOwnedLabelValue("orderDirection")).toBe("asc");

        // Diagnostics: warnings, value statistics, content status, missing timestamps, schema attachments.
        const warningCodes = report.warnings.map((warning: any) => warning.code);
        expect(warningCodes).toContain("unsupported_property_type");
        expect(warningCodes).toContain("missing_property_values");
        expect(report.viewWarnings.map((warning: any) => warning.code)).toEqual(
            expect.arrayContaining([ "view_filter_missing_value", "view_multiple_sorts" ])
        );
        expect(report.contentStatusCounts).toEqual({ present: 1, blank: 3 });
        expect(report.missingTimestamps.createdTime).toContain("word-2");
        expect(report.valueStatistics[VOCAB_DS].Incorrect).toMatchObject({ nonEmpty: 1, nullCount: 1, missing: 0 });
        expect(report.valueStatistics[VOCAB_DS].Incorrect.nonEmpty).toBe(1);
        expect(vocabCollection!.getAttachmentByTitle("notion-schema.json")).toBeTruthy();
        expect(vocabCollection!.getAttachmentByTitle("notion-views.json")).toBeTruthy();
        expect(vocabCollection!.getAttachmentByTitle("notion-mapping.json")).toBeTruthy();

        // Re-running the same snapshot writes nothing new and creates no duplicates.
        const rootAgain = await runImport(becca.getNoteOrThrow("root"), snapshot, "snapshot-integration-rerun");
        expect(rootAgain.noteId).toBe(root.noteId);
        const reportAgain = attachmentJson(rootAgain, "notion-import-report.json");
        expect(reportAgain.counts.collections).toMatchObject({ created: 0, updated: 0, unchanged: 2 });
        expect(reportAgain.counts.rows.created).toBe(0);
        expect(reportAgain.counts.rows.updated).toBe(0);
        expect(reportAgain.counts.rows.unchanged).toBe(4);
        expect(reportAgain.counts.views.created).toBe(0);
        expect(reportAgain.counts.views.updated).toBe(0);
        expect(reportAgain.counts.placeholders).toMatchObject({ uniqueTargets: 2, created: 0, existing: 2 });
        expect(vocabCollection!.getChildNotes().filter((child) => child.getOwnedLabelValue("notionId") === "word-1")).toHaveLength(1);
        expect(auxRoot!.getChildNotes().filter((child) => child.getOwnedLabelValue("notionViewId") === "view-learning")).toHaveLength(1);
    });
});
