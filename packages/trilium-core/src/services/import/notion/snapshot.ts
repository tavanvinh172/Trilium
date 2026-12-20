/**
 * Notion API-style snapshot model and structural validation.
 *
 * Unlike the HTML/zip export importer, this format is produced from the official Notion API (or MCP
 * read tools): it carries the complete database schema — including property types, descriptions and
 * unused select options — typed row values, relations, page bodies and saved view configurations.
 */

export interface NotionSnapshotOption {
    name: string;
    color?: string;
}

export interface NotionSnapshotRelation {
    dataSourceId?: string | null;
    dataSourceUrl?: string | null;
    databaseId?: string | null;
    propertyId?: string | null;
    propertyUrl?: string | null;
    reciprocalPropertyName?: string;
}

export interface NotionSnapshotProperty {
    name: string;
    type: string;
    description?: string | null;
    options?: NotionSnapshotOption[];
    relation?: NotionSnapshotRelation;
}

export interface NotionSnapshotView {
    id: string;
    url?: string;
    name?: string;
    type?: string;
    config: Record<string, unknown>;
}

export interface NotionSnapshotDataSource {
    id: string;
    url?: string;
    name?: string;
    description?: string | null;
    databaseId?: string;
    properties: NotionSnapshotProperty[];
    views: NotionSnapshotView[];
}

export interface NotionSnapshotDatabase {
    id: string;
    url?: string;
    title?: string;
    parentPage?: { url?: string; title?: string } | null;
    dataSources: NotionSnapshotDataSource[];
}

export interface NotionSnapshotDateValue {
    start: string;
    end?: string | null;
    isDateTime?: boolean;
}

export interface NotionSnapshotPage {
    id: string;
    url?: string;
    databaseId: string;
    dataSourceId: string;
    createdTime?: string | null;
    lastEditedTime?: string | null;
    title?: string;
    properties: Record<string, unknown>;
    content?: string | null;
    contentStatus?: string;
}

export interface NotionSnapshot {
    format: "trilium-notion-snapshot";
    version: number;
    exportedAt?: string;
    source?: Record<string, unknown>;
    databases: NotionSnapshotDatabase[];
    pages: NotionSnapshotPage[];
    statistics?: Record<string, unknown>;
}

export class NotionSnapshotError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "NotionSnapshotError";
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, where: string): string {
    if (typeof value !== "string" || value.trim() === "") {
        throw new NotionSnapshotError(`${where} must be a non-empty string`);
    }
    return value;
}

function optionalString(value: unknown, where: string): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    if (typeof value !== "string") {
        throw new NotionSnapshotError(`${where} must be a string`);
    }
    return value;
}

/**
 * Validates the structural contract of a snapshot. Property values are intentionally left for the
 * importer to coerce/report per value, so malformed cells become recorded import warnings instead of
 * failing the whole import.
 */
export function parseNotionSnapshot(input: unknown): NotionSnapshot {
    if (typeof input === "string") {
        let parsed: unknown;
        try {
            parsed = JSON.parse(input);
        } catch (err) {
            throw new NotionSnapshotError(`Invalid snapshot JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
        return parseNotionSnapshot(parsed);
    }
    if (!isRecord(input)) {
        throw new NotionSnapshotError("Notion snapshot must be a JSON object");
    }
    if (input.format !== "trilium-notion-snapshot") {
        throw new NotionSnapshotError("Not a Trilium Notion snapshot (expected format 'trilium-notion-snapshot')");
    }
    if (typeof input.version !== "number" || !Number.isInteger(input.version) || input.version < 1) {
        throw new NotionSnapshotError("Snapshot version must be a positive integer");
    }
    if (input.version > 1) {
        throw new NotionSnapshotError(`Unsupported snapshot version ${input.version}; this build understands version 1`);
    }
    if (!Array.isArray(input.databases)) {
        throw new NotionSnapshotError("Snapshot 'databases' must be an array");
    }
    if (!Array.isArray(input.pages)) {
        throw new NotionSnapshotError("Snapshot 'pages' must be an array");
    }

    const databaseIds = new Set<string>();
    const dataSourceIds = new Set<string>();
    const databases: NotionSnapshotDatabase[] = [];

    input.databases.forEach((rawDb, dbIndex) => {
        if (!isRecord(rawDb)) {
            throw new NotionSnapshotError(`databases[${dbIndex}] must be an object`);
        }
        const dbId = requireString(rawDb.id, `databases[${dbIndex}].id`);
        if (databaseIds.has(dbId)) {
            throw new NotionSnapshotError(`Duplicate database id '${dbId}'`);
        }
        databaseIds.add(dbId);
        if (!Array.isArray(rawDb.dataSources) || rawDb.dataSources.length === 0) {
            throw new NotionSnapshotError(`databases[${dbIndex}].dataSources must be a non-empty array`);
        }
        const dataSources: NotionSnapshotDataSource[] = rawDb.dataSources.map((rawDs, dsIndex) => {
            if (!isRecord(rawDs)) {
                throw new NotionSnapshotError(`databases[${dbIndex}].dataSources[${dsIndex}] must be an object`);
            }
            const dsId = requireString(rawDs.id, `databases[${dbIndex}].dataSources[${dsIndex}].id`);
            if (dataSourceIds.has(dsId)) {
                throw new NotionSnapshotError(`Duplicate data source id '${dsId}'`);
            }
            dataSourceIds.add(dsId);
            if (!Array.isArray(rawDs.properties)) {
                throw new NotionSnapshotError(`Data source '${dsId}' properties must be an array`);
            }
            const propertyNames = new Set<string>();
            const properties: NotionSnapshotProperty[] = rawDs.properties.map((rawProp, propIndex) => {
                if (!isRecord(rawProp)) {
                    throw new NotionSnapshotError(`Data source '${dsId}' properties[${propIndex}] must be an object`);
                }
                const name = requireString(rawProp.name, `Data source '${dsId}' properties[${propIndex}].name`);
                if (propertyNames.has(name)) {
                    throw new NotionSnapshotError(`Data source '${dsId}' has duplicate property '${name}'`);
                }
                propertyNames.add(name);
                const type = requireString(rawProp.type, `Property '${name}' of data source '${dsId}' type`);
                const options = rawProp.options === undefined || rawProp.options === null ? undefined : rawProp.options;
                if (options !== undefined) {
                    if (!Array.isArray(options)) {
                        throw new NotionSnapshotError(`Property '${name}' options must be an array`);
                    }
                    for (const option of options) {
                        if (!isRecord(option)) {
                            throw new NotionSnapshotError(`Property '${name}' has a non-object option`);
                        }
                        requireString(option.name, `Option name of property '${name}'`);
                    }
                }
                if (rawProp.relation !== undefined && rawProp.relation !== null && !isRecord(rawProp.relation)) {
                    throw new NotionSnapshotError(`Property '${name}' relation must be an object`);
                }
                return {
                    name,
                    type,
                    description: optionalString(rawProp.description, `Property '${name}' description`) ?? null,
                    ...(options ? { options: options as NotionSnapshotOption[] } : {}),
                    ...(isRecord(rawProp.relation) ? { relation: rawProp.relation as NotionSnapshotRelation } : {})
                };
            });

            const rawViews = Array.isArray(rawDs.views) ? rawDs.views : [];
            const views: NotionSnapshotView[] = rawViews.map((rawView, viewIndex) => {
                if (!isRecord(rawView)) {
                    throw new NotionSnapshotError(`Data source '${dsId}' views[${viewIndex}] must be an object`);
                }
                if (!isRecord(rawView.config)) {
                    throw new NotionSnapshotError(`View '${rawView.id ?? viewIndex}' config must be an object`);
                }
                return {
                    id: requireString(rawView.id, `Data source '${dsId}' views[${viewIndex}].id`),
                    url: optionalString(rawView.url, "view.url"),
                    name: optionalString(rawView.name, "view.name"),
                    type: optionalString(rawView.type, "view.type"),
                    config: rawView.config
                };
            });

            return {
                id: dsId,
                url: optionalString(rawDs.url, `Data source '${dsId}' url`),
                name: optionalString(rawDs.name, `Data source '${dsId}' name`),
                description: optionalString(rawDs.description, `Data source '${dsId}' description`) ?? null,
                databaseId: dbId,
                properties,
                views
            };
        });

        databases.push({
            id: dbId,
            url: optionalString(rawDb.url, `databases[${dbIndex}].url`),
            title: optionalString(rawDb.title, `databases[${dbIndex}].title`),
            parentPage: isRecord(rawDb.parentPage)
                ? { url: optionalString(rawDb.parentPage.url, "parentPage.url"), title: optionalString(rawDb.parentPage.title, "parentPage.title") }
                : null,
            dataSources
        });
    });

    const dataSourceDatabase = new Map<string, NotionSnapshotDatabase>();
    for (const db of databases) {
        for (const ds of db.dataSources) {
            dataSourceDatabase.set(ds.id, db);
        }
    }

    const pageIds = new Set<string>();
    const pages: NotionSnapshotPage[] = input.pages.map((rawPage, pageIndex) => {
        if (!isRecord(rawPage)) {
            throw new NotionSnapshotError(`pages[${pageIndex}] must be an object`);
        }
        const pageId = requireString(rawPage.id, `pages[${pageIndex}].id`);
        if (pageIds.has(pageId)) {
            throw new NotionSnapshotError(`Duplicate page id '${pageId}'`);
        }
        pageIds.add(pageId);
        const dataSourceId = requireString(rawPage.dataSourceId, `Page '${pageId}' dataSourceId`);
        if (!dataSourceIds.has(dataSourceId)) {
            throw new NotionSnapshotError(`Page '${pageId}' references unknown data source '${dataSourceId}'`);
        }
        const databaseId = rawPage.databaseId === undefined
            ? dataSourceDatabase.get(dataSourceId)!.id
            : requireString(rawPage.databaseId, `Page '${pageId}' databaseId`);
        if (dataSourceDatabase.get(dataSourceId)!.id !== databaseId) {
            throw new NotionSnapshotError(`Page '${pageId}' references inconsistent databaseId/dataSourceId`);
        }
        if (!isRecord(rawPage.properties)) {
            throw new NotionSnapshotError(`Page '${pageId}' properties must be an object`);
        }
        return {
            id: pageId,
            url: optionalString(rawPage.url, `Page '${pageId}' url`),
            databaseId,
            dataSourceId,
            createdTime: optionalString(rawPage.createdTime, `Page '${pageId}' createdTime`) ?? null,
            lastEditedTime: optionalString(rawPage.lastEditedTime, `Page '${pageId}' lastEditedTime`) ?? null,
            title: optionalString(rawPage.title, `Page '${pageId}' title`) ?? "",
            properties: rawPage.properties,
            content: rawPage.content === undefined || rawPage.content === null
                ? null
                : requireStringOrEmpty(rawPage.content, `Page '${pageId}' content`),
            contentStatus: optionalString(rawPage.contentStatus, `Page '${pageId}' contentStatus`)
        };
    });

    return {
        format: "trilium-notion-snapshot",
        version: input.version,
        exportedAt: optionalString(input.exportedAt, "exportedAt"),
        source: isRecord(input.source) ? input.source : undefined,
        databases,
        pages,
        statistics: isRecord(input.statistics) ? input.statistics : undefined
    };
}

function requireStringOrEmpty(value: unknown, where: string): string {
    if (typeof value !== "string") {
        throw new NotionSnapshotError(`${where} must be a string or null`);
    }
    return value;
}
