import { beforeEach, describe, expect, it, vi } from "vitest";

import BNote from "../../../becca/entities/bnote.js";
import * as cls from "../../../services/context.js";
import noteService from "../../../services/notes.js";
import { getSql } from "../../../services/sql/index.js";
import { buildPromotedDefinition } from "../../import/collection_utils.js";
import { collectionTools } from "./collection_tools.js";
import type { ToolDefinition } from "./tool_registry.js";

function getTool(name: string): ToolDefinition {
    for (const [ toolName, def ] of collectionTools) {
        if (toolName === name) return def;
    }
    throw new Error(`Tool ${name} not registered`);
}

function call(name: string, args: object) {
    return cls.init(() => getTool(name).execute(args)) as any;
}

interface Fixture {
    collection: BNote;
    hello: BNote;
    world: BNote;
    gamma: BNote;
    archived: BNote;
    excluded: BNote;
    target1: BNote;
    target2: BNote;
    hiddenTarget: BNote;
    outside: BNote;
    protectedCollection: BNote;
}

function addDefinition(collection: BNote, name: string, definition: string, position: number) {
    collection.addAttribute("label", name, definition, true, position);
}

function createRow(
    collection: BNote,
    title: string,
    values: {
        status?: string;
        incorrect?: string;
        tags?: string[];
        due?: string;
        reviewed?: string;
        notes?: string;
        related?: string[];
        content?: string;
        archived?: boolean;
        exclude?: boolean;
    }
) {
    const row = noteService.createNewNote({
        parentNoteId: collection.noteId,
        title,
        type: "text",
        mime: "text/html",
        content: values.content ?? ""
    }).note;
    if (values.status !== undefined) row.addAttribute("label", "status", values.status);
    if (values.incorrect !== undefined) row.addAttribute("label", "incorrect", values.incorrect);
    for (const tag of values.tags ?? []) row.addAttribute("label", "tags", tag);
    if (values.due !== undefined) row.addAttribute("label", "due", values.due);
    if (values.reviewed !== undefined) row.addAttribute("label", "reviewed", values.reviewed);
    if (values.notes !== undefined) row.addAttribute("label", "notes", values.notes);
    for (const target of values.related ?? []) row.addAttribute("relation", "related", target);
    if (values.archived) row.addAttribute("label", "archived", "");
    if (values.exclude) row.addAttribute("label", "excludeFromLlm", "");
    return row;
}

function createCollection(title: string) {
    const collection = noteService.createNewNote({
        parentNoteId: "root",
        title,
        type: "book",
        content: ""
    }).note;
    collection.addAttribute("label", "viewType", "table");
    addDefinition(collection, "label:status", buildPromotedDefinition({
        alias: "Status",
        labelType: "select",
        multiplicity: "single",
        selectOptions: [ "Learning", "Mastered", "Unused" ]
    }), 10);
    addDefinition(collection, "label:incorrect", buildPromotedDefinition({
        alias: "Incorrect",
        labelType: "number",
        multiplicity: "single"
    }), 20);
    addDefinition(collection, "label:tags", buildPromotedDefinition({
        alias: "Tags",
        labelType: "select",
        multiplicity: "multi",
        selectOptions: [ "A", "B", "C" ]
    }), 30);
    addDefinition(collection, "label:due", buildPromotedDefinition({
        alias: "Due",
        labelType: "date",
        multiplicity: "single"
    }), 40);
    addDefinition(collection, "label:reviewed", buildPromotedDefinition({
        alias: "Reviewed",
        labelType: "boolean",
        multiplicity: "single"
    }), 50);
    addDefinition(collection, "label:notes", buildPromotedDefinition({
        alias: "Notes",
        labelType: "text",
        multiplicity: "single"
    }), 60);
    addDefinition(collection, "relation:related", buildPromotedDefinition({
        alias: "Related",
        multiplicity: "multi"
    }), 70);
    return collection;
}

function buildFixture(): Fixture {
    return cls.init(() => getSql().transactional(() => {
        const collection = createCollection("Vocabulary");

        const target1 = noteService.createNewNote({
            parentNoteId: "root",
            title: "Alpha Target",
            type: "text",
            content: ""
        }).note;
        target1.addAttribute("label", "notionId", "notion-target-1");

        const target2 = noteService.createNewNote({
            parentNoteId: "root",
            title: "Beta Target",
            type: "text",
            content: ""
        }).note;
        target2.addAttribute("label", "notionId", "notion-target-2");

        const hiddenTarget = noteService.createNewNote({
            parentNoteId: "root",
            title: "Hidden Target",
            type: "text",
            content: ""
        }).note;
        hiddenTarget.addAttribute("label", "notionId", "notion-hidden");
        hiddenTarget.addAttribute("label", "excludeFromLlm", "");

        const hello = createRow(collection, "hello", {
            status: "Learning",
            incorrect: "0",
            tags: [ "A", "B" ],
            due: "2026-01-10",
            reviewed: "false",
            notes: "First note",
            related: [ target1.noteId, hiddenTarget.noteId ],
            content: "<p>UniqueAlphaToken body</p>"
        });
        const world = createRow(collection, "world", {
            status: "Mastered",
            incorrect: "3",
            tags: [ "B", "C" ],
            due: "2026-02-15",
            reviewed: "true",
            content: "<p>Beta body</p>"
        });
        const gamma = createRow(collection, "gamma", {
            status: "Mastered",
            tags: [ "A" ],
            due: "2026-01-20",
            reviewed: "false",
            notes: "Third",
            related: [ target1.noteId ]
        });
        const archived = createRow(collection, "archived row", {
            status: "Learning",
            incorrect: "1",
            tags: [ "A" ],
            due: "2026-03-01",
            reviewed: "false",
            archived: true
        });
        const excluded = createRow(collection, "secret row", {
            status: "Learning",
            incorrect: "9",
            tags: [ "A" ],
            exclude: true
        });
        const outside = noteService.createNewNote({
            parentNoteId: "root",
            title: "Outside",
            type: "text",
            content: "UniqueScopedOutsideToken"
        }).note;

        const protectedCollection = createCollection("Protected Collection");
        protectedCollection.isProtected = true;

        return {
            collection: collection,
            hello,
            world,
            gamma,
            archived,
            excluded,
            target1,
            target2,
            hiddenTarget,
            outside,
            protectedCollection
        };
    }));
}

describe("collection_tools", () => {
    let fixture: Fixture;

    beforeEach(() => {
        fixture = buildFixture();
    });

    describe("get_collection_schema", () => {
        it("returns title plus collection columns with types, aliases, options and multiplicity", () => {
            const schema = call("get_collection_schema", { collectionId: fixture.collection.noteId });
            expect(schema).toMatchObject({
                collectionId: fixture.collection.noteId,
                title: "Vocabulary",
                viewType: "table",
                propertyCount: 8
            });
            expect(schema.properties.map((property: any) => property.name))
                .toEqual([ "title", "status", "incorrect", "tags", "due", "reviewed", "notes", "related" ]);
            expect(schema.properties.find((p: any) => p.name === "status")).toMatchObject({
                originalName: "Status",
                type: "select",
                kind: "label",
                labelType: "select",
                multiplicity: "single",
                attributeType: "label",
                options: [ "Learning", "Mastered", "Unused" ]
            });
            expect(schema.properties.find((p: any) => p.name === "tags")).toMatchObject({
                type: "select",
                multiplicity: "multi",
                options: [ "A", "B", "C" ]
            });
            expect(schema.properties.find((p: any) => p.name === "incorrect")).toMatchObject({
                type: "number",
                multiplicity: "single"
            });
            expect(schema.properties.find((p: any) => p.name === "related")).toMatchObject({
                type: "relation",
                kind: "relation",
                attributeType: "relation",
                multiplicity: "multi"
            });
            expect(schema.properties[0]).toMatchObject({ name: "title", kind: "title", type: "title" });
        });

        it("rejects non-collections, excluded and protected collections", () => {
            expect(call("get_collection_schema", { collectionId: fixture.outside.noteId }))
                .toEqual({ error: "Note is not a table collection" });
            expect(call("get_collection_schema", { collectionId: "missing" }))
                .toEqual({ error: "Collection not found" });
            expect(call("get_collection_schema", { collectionId: fixture.protectedCollection.noteId }))
                .toEqual({ error: "Collection is protected and cannot be accessed" });

            cls.init(() => fixture.collection.addAttribute("label", "excludeFromLlm", ""));
            expect(call("get_collection_schema", { collectionId: fixture.collection.noteId }))
                .toEqual({ error: "Collection not found" });
        });
    });

    describe("query_collection", () => {
        it("returns typed full rows while hiding excluded/archived rows and excluded relation targets", () => {
            const result = call("query_collection", { collectionId: fixture.collection.noteId });
            expect(result).toMatchObject({
                collectionId: fixture.collection.noteId,
                collectionTitle: "Vocabulary",
                totalCount: 3,
                count: 3,
                offset: 0,
                limit: 50,
                hasMore: false,
                nextOffset: null
            });
            expect(result.properties).toEqual([ "title", "status", "incorrect", "tags", "due", "reviewed", "notes", "related" ]);
            expect(result.rows.map((row: any) => row.title)).toEqual([ "hello", "world", "gamma" ]);

            const hello = result.rows.find((row: any) => row.title === "hello");
            expect(hello.properties).toEqual({
                title: "hello",
                status: "Learning",
                incorrect: 0,
                tags: [ "A", "B" ],
                due: "2026-01-10",
                reviewed: false,
                notes: "First note",
                related: [ { noteId: fixture.target1.noteId, title: "Alpha Target", notionId: "notion-target-1" } ]
            });

            const world = result.rows.find((row: any) => row.title === "world");
            expect(world.properties).toMatchObject({
                incorrect: 3,
                tags: [ "B", "C" ],
                reviewed: true,
                notes: null,
                related: []
            });

            const gamma = result.rows.find((row: any) => row.title === "gamma");
            expect(gamma.properties).toMatchObject({
                incorrect: null,
                tags: [ "A" ],
                reviewed: false,
                notes: "Third",
                related: [ { noteId: fixture.target1.noteId, title: "Alpha Target", notionId: "notion-target-1" } ]
            });
            expect(result.rows.some((row: any) => row.title === "secret row")).toBe(false);
            expect(result.rows.some((row: any) => row.title === "archived row")).toBe(false);
        });

        it("returns only selected properties and includes archived rows on request", () => {
            const selected = call("query_collection", {
                collectionId: fixture.collection.noteId,
                properties: [ "Status", "incorrect" ]
            });
            expect(selected.properties).toEqual([ "status", "incorrect" ]);
            expect(Object.keys(selected.rows[0].properties)).toEqual([ "status", "incorrect" ]);

            const withArchived = call("query_collection", {
                collectionId: fixture.collection.noteId,
                includeArchived: true
            });
            expect(withArchived.totalCount).toBe(4);
            const archived = withArchived.rows.find((row: any) => row.title === "archived row");
            expect(archived).toMatchObject({ archived: true, properties: { status: "Learning", incorrect: 1 } });
            expect(withArchived.rows.some((row: any) => row.title === "secret row")).toBe(false);

            expect(call("query_collection", {
                collectionId: fixture.collection.noteId,
                properties: [ "Missing" ]
            })).toEqual({ error: "Property 'Missing' not found in collection schema" });
        });

        it("filters by select, boolean, text, number, dates, tags and relations", () => {
            const titles = (filters: unknown) => call("query_collection", {
                collectionId: fixture.collection.noteId,
                filters
            }).rows.map((row: any) => row.title);

            expect(titles({ property: "Status", operator: "equals", value: "learning" })).toEqual([ "hello" ]);
            expect(titles({ property: "status", operator: "not_equals", value: "Learning" })).toEqual([ "world", "gamma" ]);
            expect(titles({ property: "Reviewed", operator: "equals", value: false })).toEqual([ "hello", "gamma" ]);
            expect(titles({ property: "Reviewed", operator: "equals", value: true })).toEqual([ "world" ]);
            expect(titles({ property: "Notes", operator: "is_empty" })).toEqual([ "world" ]);
            expect(titles({ property: "Notes", operator: "is_not_empty" })).toEqual([ "hello", "gamma" ]);
            expect(titles({ property: "Notes", operator: "contains", value: "NOTE" })).toEqual([ "hello" ]);
            expect(titles({ property: "title", operator: "starts_with", value: "he" })).toEqual([ "hello" ]);

            expect(titles({ property: "Incorrect", operator: "gt", value: 0 })).toEqual([ "world" ]);
            expect(titles({ property: "Incorrect", operator: "gte", value: 0 })).toEqual([ "hello", "world" ]);
            expect(titles({ property: "Incorrect", operator: "lt", value: 3 })).toEqual([ "hello" ]);
            expect(titles({ property: "Incorrect", operator: "lte", value: 0 })).toEqual([ "hello" ]);
            expect(titles({ property: "Incorrect", operator: "is_empty" })).toEqual([ "gamma" ]);

            expect(titles({ property: "Due", operator: "before", value: "2026-02-01" })).toEqual([ "hello", "gamma" ]);
            expect(titles({ property: "Due", operator: "on_or_after", value: "2026-02-01" })).toEqual([ "world" ]);
            expect(titles({ property: "Due", operator: "on_or_before", value: "2026-01-20" })).toEqual([ "hello", "gamma" ]);

            expect(titles({ property: "Tags", operator: "contains", value: "B" })).toEqual([ "hello", "world" ]);
            expect(titles({ property: "Tags", operator: "contains", values: [ "A", "B" ] })).toEqual([ "hello" ]);
            expect(titles({ property: "Tags", operator: "does_not_contain", value: "B" })).toEqual([ "gamma" ]);
            expect(titles({ property: "Tags", operator: "equals", value: [ "B", "A" ] })).toEqual([ "hello" ]);

            expect(titles({ property: "Related", operator: "contains", value: fixture.target1.noteId })).toEqual([ "hello", "gamma" ]);
            expect(titles({ property: "Related", operator: "contains", value: { notionId: "notion-target-1" } })).toEqual([ "hello", "gamma" ]);
            expect(titles({ property: "Related", operator: "contains", value: { title: "alpha target" } })).toEqual([ "hello", "gamma" ]);
            expect(titles({ property: "Related", operator: "does_not_contain", value: fixture.target1.noteId })).toEqual([ "world" ]);
            expect(titles({ property: "Related", operator: "is_empty" })).toEqual([ "world" ]);
            expect(titles({ property: "Related", operator: "contains", value: { title: "Hidden Target" } })).toEqual([]);
        });

        it("supports nested and/or/not filters and Notion-style operator aliases", () => {
            const titles = (filters: unknown) => call("query_collection", {
                collectionId: fixture.collection.noteId,
                filters
            }).rows.map((row: any) => row.title);

            expect(titles({
                and: [
                    { property: "Status", operator: "equals", value: "Mastered" },
                    { property: "Incorrect", operator: "gt", value: 0 }
                ]
            })).toEqual([ "world" ]);
            expect(titles({ or: [
                { property: "Tags", operator: "contains", value: "A" },
                { property: "Reviewed", operator: "equals", value: true }
            ] })).toEqual([ "hello", "world", "gamma" ]);
            expect(titles({ not: { property: "Status", operator: "equals", value: "Mastered" } }))
                .toEqual([ "hello" ]);
            expect(titles([ { property: "Status", operator: "=", value: "Learning" } ])).toEqual([ "hello" ]);

            expect(titles({ property: "Status", op: "enum_is", value: "Mastered" })).toEqual([ "world", "gamma" ]);
            expect(titles({ property: "Incorrect", operator: "number_greater_than", value: 0 })).toEqual([ "world" ]);
            expect(titles({ property: "Reviewed", operator: "checkbox_is", value: false })).toEqual([ "hello", "gamma" ]);
            expect(titles({ property: "Due", operator: "date_is_before", value: "2026-02-01" })).toEqual([ "hello", "gamma" ]);
            expect(titles({ field: "Tags", op: "multi_select_contains", value: "C" })).toEqual([ "world" ]);
            expect(titles({ property: "Tags", operator: "multi_select_does_not_contain", value: "C" })).toEqual([ "hello", "gamma" ]);
            expect(titles({ property: "Notes", operator: "text_contains", value: "First" })).toEqual([ "hello" ]);
        });

        it("returns structured errors for invalid filters", () => {
            const query = (filters: unknown) => call("query_collection", {
                collectionId: fixture.collection.noteId,
                filters
            });

            expect(query({ property: "Missing", operator: "equals", value: "x" }))
                .toEqual({ error: "Property 'Missing' not found in collection schema" });
            expect(query({ property: "Status", operator: "wat", value: "x" }))
                .toEqual({ error: "Unsupported filter operator 'wat'" });
            expect(query({ property: "Status", operator: "equals", value: [ "Learning" ] }))
                .toEqual({ error: "Array filter value is not allowed for single-valued property 'status'" });
            expect(query({ property: "Incorrect", operator: "gt", value: "abc" }))
                .toEqual({ error: "Invalid number for property 'incorrect'" });
            expect(query({ property: "Due", operator: "before", value: "not-a-date" }))
                .toEqual({ error: "Invalid date 'not-a-date' for property 'due'" });
            expect(query({ property: "Status", operator: "equals" }))
                .toEqual({ error: "Filter on 'status' with operator 'equals' requires a value" });
            expect(query({ property: "Related", operator: "gt", value: fixture.target1.noteId }))
                .toEqual({ error: "Operator 'gt' is not supported for relation property 'related'" });
            expect(query({ and: [ { property: "Status", operator: "equals", value: "Learning" } ], property: "title", operator: "equals", value: "hello" }))
                .toEqual({ error: "A filter node must contain exactly one of 'and', 'or', 'not' or a property condition" });
        });

        it("sorts by multiple properties and keeps missing values last", () => {
            const order = (sort: unknown) => call("query_collection", {
                collectionId: fixture.collection.noteId,
                sort
            }).rows.map((row: any) => row.title);

            expect(order({ property: "Incorrect", direction: "desc" })).toEqual([ "world", "hello", "gamma" ]);
            expect(order({ property: "Incorrect", direction: "asc" })).toEqual([ "hello", "world", "gamma" ]);
            expect(order({ property: "Due", direction: "ascending" })).toEqual([ "hello", "gamma", "world" ]);
            expect(order({ property: "title", direction: "asc" })).toEqual([ "gamma", "hello", "world" ]);
            expect(order([
                { property: "Status", direction: "asc" },
                { property: "Incorrect", direction: "desc" }
            ])).toEqual([ "hello", "world", "gamma" ]);
            expect(call("query_collection", {
                collectionId: fixture.collection.noteId,
                sort: { property: "Missing", direction: "asc" }
            })).toEqual({ error: "Property 'Missing' not found in collection schema" });
        });

        it("paginates with total count and next offset", () => {
            const first = call("query_collection", {
                collectionId: fixture.collection.noteId,
                sort: { property: "title", direction: "asc" },
                limit: 2
            });
            expect(first).toMatchObject({
                totalCount: 3,
                count: 2,
                offset: 0,
                limit: 2,
                hasMore: true,
                nextOffset: 2
            });
            expect(first.rows.map((row: any) => row.title)).toEqual([ "gamma", "hello" ]);

            const second = call("query_collection", {
                collectionId: fixture.collection.noteId,
                sort: { property: "title", direction: "asc" },
                offset: 2,
                limit: 2
            });
            expect(second).toMatchObject({
                totalCount: 3,
                count: 1,
                offset: 2,
                limit: 2,
                hasMore: false,
                nextOffset: null
            });
            expect(second.rows.map((row: any) => row.title)).toEqual([ "world" ]);

            expect(call("query_collection", { collectionId: fixture.collection.noteId, limit: 0 }))
                .toEqual({ error: "limit must be an integer between 1 and 1000" });
            expect(call("query_collection", { collectionId: fixture.collection.noteId, limit: 1001 }))
                .toEqual({ error: "limit must be an integer between 1 and 1000" });
            expect(call("query_collection", { collectionId: fixture.collection.noteId, offset: -1 }))
                .toEqual({ error: "offset must be a non-negative integer" });
        });

        it("full-text search is scoped to the collection", () => {
            const result = call("query_collection", {
                collectionId: fixture.collection.noteId,
                search: "UniqueAlphaToken"
            });
            expect(result.totalCount).toBe(1);
            expect(result.rows[0].title).toBe("hello");

            const empty = call("query_collection", {
                collectionId: fixture.collection.noteId,
                search: "UniqueScopedOutsideToken"
            });
            expect(empty.totalCount).toBe(0);
        });
    });

    describe("create_collection_row", () => {
        it("creates a row with many validated properties, content and normalizes stored values", () => {
            const result = call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "new entry",
                content: "Hello **world**",
                properties: {
                    Status: "learning",
                    Incorrect: 0,
                    Tags: [ "A", "C" ],
                    Due: "2026-03-05",
                    Reviewed: false,
                    Notes: "Created via tool",
                    Related: [ fixture.target1.noteId, fixture.target2.noteId ]
                }
            });
            expect(result).toMatchObject({
                success: true,
                collectionId: fixture.collection.noteId,
                title: "new entry",
                deduplicated: false
            });
            expect(result.row.properties).toEqual({
                title: "new entry",
                status: "Learning",
                incorrect: 0,
                tags: [ "A", "C" ],
                due: "2026-03-05",
                reviewed: false,
                notes: "Created via tool",
                related: [
                    { noteId: fixture.target1.noteId, title: "Alpha Target", notionId: "notion-target-1" },
                    { noteId: fixture.target2.noteId, title: "Beta Target", notionId: "notion-target-2" }
                ]
            });

            const note = cls.init(() => fixture.collection.getChildNotes().find((child) => child.noteId === result.noteId)!);
            expect(note.getContent()).toContain("<strong>world</strong>");
            expect(note.getOwnedLabels("status")[0].value).toBe("Learning");
            expect(note.getOwnedLabels("incorrect")[0].value).toBe("0");
            expect(note.getOwnedLabels("reviewed")[0].value).toBe("false");
        });

        it("accepts the title and aliases inside properties", () => {
            const viaProperties = call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                properties: { title: "Title from properties", Status: "Mastered", Incorrect: 2 }
            });
            expect(viaProperties).toMatchObject({
                success: true,
                title: "Title from properties",
                row: { properties: { status: "Mastered", incorrect: 2 } }
            });

            const defaultTitle = call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                properties: { Tags: [] }
            });
            expect(defaultTitle.title).toBe("Untitled");
            expect(defaultTitle.row.properties.tags).toEqual([]);

            expect(call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "A",
                properties: { title: "B" }
            })).toEqual({ error: "Title was provided both as 'title' and in 'properties' with different values" });
        });

        it("validates schema, types, options, multiplicity and relation targets before writing", () => {
            const countRows = () => call("query_collection", { collectionId: fixture.collection.noteId }).totalCount;
            const before = countRows();

            expect(call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "bad select",
                properties: { Status: "Unknown" }
            })).toEqual({ error: "Invalid value 'Unknown' for select property 'status'; allowed: Learning, Mastered, Unused" });
            expect(call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "bad scalar",
                properties: { Status: [ "Learning" ] }
            })).toEqual({ error: "Property 'status' is single-valued and does not accept an array" });
            expect(call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "bad multi",
                properties: { Tags: "A" }
            })).toEqual({ error: "Property 'tags' is multi-valued and expects an array" });
            expect(call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "bad missing target",
                properties: { Related: [ "missing-target" ] }
            })).toEqual({ error: "Relation target 'missing-target' for 'related' not found" });
            expect(call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "bad excluded target",
                properties: { Related: [ fixture.hiddenTarget.noteId ] }
            })).toEqual({ error: `Relation target '${fixture.hiddenTarget.noteId}' for 'related' not found` });
            expect(call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "bad number",
                properties: { Incorrect: "NaN" }
            })).toEqual({ error: "Invalid number for property 'incorrect'" });
            expect(call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "bad date",
                properties: { Due: "nope" }
            })).toEqual({ error: "Invalid date 'nope' for property 'due'" });
            expect(call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "bad url",
                properties: { "Status": "Learning", "Missing": 1 }
            })).toEqual({ error: "Property 'Missing' not found in collection schema" });
            expect(call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "",
                properties: {}
            })).toEqual({ error: "title must be a non-empty string" });
            expect(call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "bad op",
                properties: { status: { rename: "Learning" } }
            })).toEqual({ error: "Property operation object must contain one of replace/set/add/remove/delete/clear" });
            expect(call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "bad op shape",
                properties: { status: { replace: "Learning", add: "Mastered" } }
            })).toEqual({ error: "Property operation must specify exactly one of replace/set/add/remove/delete/clear" });

            expect(countRows()).toBe(before);
        });

        it("rejects protected collections and protected relation targets", () => {
            expect(call("create_collection_row", {
                collectionId: fixture.protectedCollection.noteId,
                title: "x"
            })).toEqual({ error: "Collection is protected and cannot be modified" });

            const protectedTarget = cls.init(() => noteService.createNewNote({
                parentNoteId: "root",
                title: "Protected Target",
                type: "text",
                content: ""
            }).note);
            protectedTarget.isProtected = true;
            expect(call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "x",
                properties: { Related: [ protectedTarget.noteId ] }
            })).toEqual({ error: `Relation target '${protectedTarget.noteId}' for 'related' is protected and cannot be referenced` });
        });

        it("is idempotent when an idempotency key is supplied", () => {
            const first = call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "idempotent row",
                properties: { Status: "Learning" },
                idempotencyKey: "create-key-1"
            });
            expect(first.deduplicated).toBe(false);

            const second = call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "different title is ignored on replay",
                properties: { Status: "Mastered" },
                idempotencyKey: "create-key-1"
            });
            expect(second).toMatchObject({
                success: true,
                noteId: first.noteId,
                title: "idempotent row",
                deduplicated: true,
                row: { properties: { status: "Learning" } }
            });

            const countAfterReplay = call("query_collection", { collectionId: fixture.collection.noteId }).totalCount;
            expect(countAfterReplay).toBe(4);

            const noKey = call("create_collection_row", {
                collectionId: fixture.collection.noteId,
                title: "idempotent row",
                properties: { Status: "Learning" }
            });
            expect(noKey.deduplicated).toBe(false);
            expect(noKey.noteId).not.toBe(first.noteId);
        });
    });

    describe("update_collection_row", () => {
        it("updates multiple properties, title and content without touching unspecified properties", () => {
            const result = call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                rowId: fixture.hello.noteId,
                title: "hello updated",
                content: "Updated **content**",
                properties: {
                    Status: "Mastered",
                    Incorrect: "7",
                    Due: "2026-04-01",
                    Reviewed: true,
                    Notes: "Changed"
                }
            });
            expect(result).toMatchObject({
                success: true,
                noteId: fixture.hello.noteId,
                title: "hello updated",
                titleChanged: true,
                contentChanged: true,
                idempotent: false
            });
            expect(result.updatedProperties.sort()).toEqual([ "due", "incorrect", "notes", "reviewed", "status" ]);
            expect(result.row.properties).toMatchObject({
                title: "hello updated",
                status: "Mastered",
                incorrect: 7,
                due: "2026-04-01",
                reviewed: true,
                notes: "Changed",
                tags: [ "A", "B" ],
                related: [ { noteId: fixture.target1.noteId, title: "Alpha Target", notionId: "notion-target-1" } ]
            });
            expect(cls.init(() => fixture.hello.getContent())).toContain("<strong>content</strong>");

            const unchanged = call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                noteId: fixture.hello.noteId,
                title: "hello updated",
                content: "Updated **content**",
                properties: { Status: "Mastered" }
            });
            expect(unchanged).toMatchObject({
                success: true,
                updatedProperties: [],
                titleChanged: false,
                contentChanged: false
            });
        });

        it("distinguishes replace, add, remove and clear for multi-values and relations", () => {
            const update = (properties: Record<string, unknown>) => call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                rowId: fixture.hello.noteId,
                properties
            });

            expect(update({ Tags: { add: [ "C", "A" ] } }).row.properties.tags).toEqual([ "A", "B", "C" ]);
            expect(update({ Tags: { remove: [ "A" ] } }).row.properties.tags).toEqual([ "B", "C" ]);
            expect(update({ Tags: { remove: "C" } }).error).toBe("Property 'tags' is multi-valued and expects an array");
            expect(update({ Tags: { clear: true } }).row.properties.tags).toEqual([]);
            expect(update({ Tags: { replace: [ "B" ] } }).row.properties.tags).toEqual([ "B" ]);
            expect(update({ Tags: { set: [ "A", "B" ] } }).row.properties.tags).toEqual([ "A", "B" ]);

            expect(update({ Related: { add: [ fixture.target2.noteId ] } }).row.properties.related)
                .toEqual([
                    { noteId: fixture.target1.noteId, title: "Alpha Target", notionId: "notion-target-1" },
                    { noteId: fixture.target2.noteId, title: "Beta Target", notionId: "notion-target-2" }
                ]);
            expect(update({ Related: { remove: [ fixture.target1.noteId ] } }).row.properties.related)
                .toEqual([
                    { noteId: fixture.target2.noteId, title: "Beta Target", notionId: "notion-target-2" }
                ]);
            expect(update({ Related: { clear: true } }).row.properties.related).toEqual([]);
            expect(update({ Related: [ fixture.target1.noteId ] }).row.properties.related)
                .toEqual([ { noteId: fixture.target1.noteId, title: "Alpha Target", notionId: "notion-target-1" } ]);

            expect(update({ Status: { add: "Learning" } }).row.properties.status).toBe("Learning");
            expect(update({ Status: { add: "Mastered" } }).error)
                .toBe("Cannot add a second value to single-valued property 'status'; use replace");
            expect(update({ Status: { remove: "Learning" } }).row.properties.status).toBeNull();
            expect(update({ Status: "" }).row.properties.status).toBeNull();
            expect(update({ Tags: [ "A", "B" ] }).row.properties.tags).toEqual([ "A", "B" ]);
            expect(update({ Tags: { replace: [ "A" ], total: 1 } }).error)
                .toBe("Unknown property operation key 'total'");
        });

        it("validates every change before writing anything", () => {
            const result = call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                rowId: fixture.hello.noteId,
                properties: {
                    Status: "Mastered",
                    Incorrect: 5,
                    Tags: [ "A", "Z" ]
                }
            });
            expect(result).toEqual({ error: "Invalid value 'Z' for select property 'tags'; allowed: A, B, C" });

            const row = call("query_collection", {
                collectionId: fixture.collection.noteId,
                filters: { property: "title", operator: "equals", value: "hello" }
            }).rows[0];
            expect(row.properties).toMatchObject({ status: "Learning", incorrect: 0, tags: [ "A", "B" ] });
        });

        it("rolls back all writes when a mid-write error occurs", () => {
            const original = BNote.prototype.addAttribute;
            const spy = vi.spyOn(BNote.prototype, "addAttribute").mockImplementation(function (this: BNote, ...args: Parameters<BNote["addAttribute"]>) {
                if (args[1] === "notes") {
                    throw new Error("simulated mid-write failure");
                }
                return original.apply(this, args);
            });
            let result: any;
            try {
                result = call("update_collection_row", {
                    collectionId: fixture.collection.noteId,
                    rowId: fixture.hello.noteId,
                    properties: {
                        Status: "Mastered",
                        Notes: "should roll back"
                    }
                });
            } finally {
                spy.mockRestore();
            }
            expect(result).toEqual({ error: "simulated mid-write failure" });

            const active = getSql().getRows(
                "SELECT name, value FROM attributes WHERE noteId = ? AND type = 'label' AND isDeleted = 0 AND name IN ('status', 'notes') ORDER BY name",
                [ fixture.hello.noteId ]
            );
            expect(active).toEqual([
                { name: "notes", value: "First note" },
                { name: "status", value: "Learning" }
            ]);
        });

        it("identifies a row by a unique match or rejects ambiguous/missing identifiers", () => {
            const unique = call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                match: { Status: "Learning", Incorrect: 0 },
                properties: { Notes: "Matched" }
            });
            expect(unique).toMatchObject({ success: true, noteId: fixture.hello.noteId });

            expect(call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                match: { Status: "Mastered" },
                properties: { Notes: "ambiguous" }
            })).toEqual({ error: "Multiple rows match the identifier" });
            expect(call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                match: { title: "nope" },
                properties: { Notes: "missing" }
            })).toEqual({ error: "Row not found" });
            expect(call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                match: [],
                properties: { Notes: "bad" }
            })).toEqual({ error: "match must be an object mapping property names to values" });
            expect(call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                properties: { Notes: "no identifier" }
            })).toEqual({ error: "Either rowId or match is required" });
            expect(call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                rowId: fixture.outside.noteId,
                properties: { Notes: "outside" }
            })).toEqual({ error: "Row does not belong to this collection" });
            expect(call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                rowId: fixture.hello.noteId,
                match: { Status: "Mastered" },
                properties: { Notes: "mismatch" }
            })).toEqual({ error: "Row does not match the provided identifier" });
            expect(call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                rowId: fixture.excluded.noteId,
                properties: { Notes: "excluded" }
            })).toEqual({ error: "Row not found" });
        });

        it("is idempotent per row and key", () => {
            const first = call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                rowId: fixture.hello.noteId,
                properties: { Notes: "idempotent update" },
                idempotencyKey: "update-key-1"
            });
            expect(first).toMatchObject({ success: true, idempotent: false, updatedProperties: [ "notes" ] });

            const replay = call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                rowId: fixture.hello.noteId,
                properties: { Notes: "different on replay" },
                idempotencyKey: "update-key-1"
            });
            expect(replay).toMatchObject({
                success: true,
                noteId: fixture.hello.noteId,
                idempotent: true,
                updatedProperties: [],
                row: { properties: { notes: "idempotent update" } }
            });
            expect(cls.init(() => fixture.hello.getOwnedLabelValues("notes"))).toEqual([ "idempotent update" ]);

            expect(call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                rowId: fixture.world.noteId,
                properties: { Notes: "reused key" },
                idempotencyKey: "update-key-1"
            })).toEqual({ error: "Idempotency key has already been used for another row" });
        });

        it("rejects protected rows and collections", () => {
            expect(call("update_collection_row", {
                collectionId: fixture.protectedCollection.noteId,
                rowId: fixture.hello.noteId,
                properties: { Notes: "x" }
            })).toEqual({ error: "Collection is protected and cannot be modified" });

            fixture.hello.isProtected = true;
            expect(call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                rowId: fixture.hello.noteId,
                properties: { Notes: "x" }
            })).toEqual({ error: "Row is protected and cannot be modified" });
        });

        it("does not allow writing run-code or internal reminder service labels", () => {
            cls.init(() => {
                fixture.collection.addAttribute(
                    "label",
                    "label:run",
                    buildPromotedDefinition({ alias: "Run", labelType: "text", multiplicity: "single" }),
                    true,
                    80
                );
                fixture.collection.addAttribute(
                    "label",
                    "label:reminder:state",
                    buildPromotedDefinition({ alias: "Reminder State", labelType: "text", multiplicity: "single" }),
                    true,
                    90
                );
            });
            expect(call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                rowId: fixture.hello.noteId,
                properties: { "Run": "alert(1)" }
            })).toEqual({ error: "Property 'run' can run code and cannot be written through collection tools" });
            expect(call("update_collection_row", {
                collectionId: fixture.collection.noteId,
                rowId: fixture.hello.noteId,
                properties: { "Reminder State": "x" }
            })).toEqual({ error: "Property 'reminder:state' is reserved by Trilium and cannot be written" });
        });
    });
});
