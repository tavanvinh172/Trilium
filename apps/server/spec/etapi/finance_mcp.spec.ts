import { cls, options } from "@triliumnext/core";
import type { Application } from "express";
import supertest from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { grantsFinanceAccess } from "../../src/routes/finance_mcp.js";
import config from "../../src/services/config.js";
import { loginPage } from "./notification_utils.js";
import { callMcpTool, login, parseSseResponse } from "./utils.js";

const introspect = vi.hoisted(() => vi.fn());
vi.mock("openid-client", async (importOriginal) => ({
    ...await importOriginal<typeof import("openid-client")>(),
    discovery: vi.fn(async () => ({})),
    tokenIntrospection: introspect
}));

const resource = new URL("https://notes.example.test/mcp/finance");
const issuer = new URL("https://identity.example.test/user");
const scope = "trilium:finance";
const subject = "owner";
const access = { active: true, sub: subject, aud: resource.href, scope, iss: issuer.href, exp: 2_200_000_000 };

describe("Finance over MCP and the dashboard API", () => {
    let app: Application;
    let token: string;

    beforeAll(async () => {
        vi.stubEnv("TRILIUM_FINANCE_MCP_RESOURCE", resource.href);
        vi.stubEnv("TRILIUM_FINANCE_MCP_ISSUER", issuer.href);
        vi.stubEnv("TRILIUM_FINANCE_MCP_SUBJECT", subject);
        vi.stubEnv("TRILIUM_FINANCE_MCP_INTROSPECTION_CLIENT_ID", "finance-inspector");
        vi.stubEnv("TRILIUM_FINANCE_MCP_INTROSPECTION_CLIENT_SECRET", "test-client-secret");
        config.General.noAuthentication = false;
        app = await (await import("../../src/app.js")).default();
        token = await login(app);
        cls.init(() => options.setOption("mcpEnabled", "true"));
    });

    afterAll(() => vi.unstubAllEnvs());

    it("requires a current grant for the configured user, resource and scope", async () => {
        const policy = { resource, issuer, scope, subject };
        const now = 2_100_000_000;
        expect(grantsFinanceAccess(access, policy, now)).toBe(true);
        for (const invalid of [
            { active: false }, { sub: "other" }, { aud: "some-other-app" }, { scope: "read" },
            { exp: now }, { nbf: now + 1 }, { iss: "https://wrong.example.test" }
        ]) {
            expect(grantsFinanceAccess({ ...access, ...invalid }, policy, now)).toBe(false);
        }
        await supertest(app).get("/.well-known/oauth-protected-resource/mcp/finance")
            .expect(200).expect(({ body }) => expect(body).toMatchObject({ resource: resource.href, authorization_servers: [issuer.href] }));
        await supertest(app).post("/mcp/finance").expect(401)
            .expect("WWW-Authenticate", /resource_metadata="https:\/\/notes.example.test/);
    });

    it("exposes only Finance tools on the OAuth endpoint and records a natural-language batch for the dashboard", async () => {
        introspect.mockResolvedValue(access);
        const send = (method: string, params?: object) => supertest(app)
            .post("/mcp/finance").set("Authorization", "Bearer test-oauth-token")
            .set("Accept", "application/json, text/event-stream")
            .send({ jsonrpc: "2.0", id: 1, method, params }).expect(200);

        const tools = parseSseResponse((await send("tools/list")).text).result.tools;
        expect(tools.length).toBeGreaterThan(10);
        expect(tools.every(({ name }: { name: string }) => name.startsWith("finance_"))).toBe(true);
        const setup = await callMcpTool(app, token, "finance_setup", {});
        expect(setup.isError).toBeFalsy();
        const { ledgerId, defaultAccountId, categories } = setup.body;
        const date = "2025-08-01";
        const args = {
            requestId: "chatgpt-two-expenses",
            transactions: [
                { title: "Ăn trưa", date, amountMinor: 27000, categoryId: categories.find((row: { title: string }) => row.title === "Ăn uống").id },
                { title: "Cà phê", date, amountMinor: 39000, categoryId: categories.find((row: { title: string }) => row.title === "Cà phê").id }
            ].map((row) => ({ ...row, kind: "expense", accountId: defaultAccountId }))
        };
        const saved = parseSseResponse((await send("tools/call", { name: "finance_record", arguments: args })).text).result;
        expect(saved.isError).toBeFalsy();
        expect(JSON.parse(saved.content[0].text).transactions).toHaveLength(2);

        const replay = await callMcpTool(app, token, "finance_record", args);
        expect(replay.body).toEqual(JSON.parse(saved.content[0].text));
        const duplicate = parseSseResponse((await send("tools/call", {
            name: "finance_record", arguments: { ...args, requestId: "duplicate-chatgpt-two-expenses" }
        })).text).result;
        expect(duplicate.isError).toBe(true);

        const filter = { period: "day", anchor: date };
        const stats = await callMcpTool(app, token, "finance_summary", filter);
        expect(stats.body.totals).toMatchObject({ expenseMinor: 66000, count: 2 });
        const { agent, csrfToken } = await loginPage(app);
        const dashboard = await agent.post(`/api/finance/${ledgerId}/summary`).set("x-csrf-token", csrfToken).send(filter).expect(200);
        expect(dashboard.body).toEqual(stats.body);
        await supertest(app).post(`/api/finance/${ledgerId}/summary`).send(filter).expect(401);

        const statement = await callMcpTool(app, token, "finance_import_statement", {
            requestId: "one-csv-line", accountId: defaultAccountId, source: {
                format: "csv", csv: 'externalId,date,signedMinor,title\r\n1,2025-08-01,-27000,"Lunch, cash"'
            }
        });
        expect(statement.body).toMatchObject({ created: 1, items: [{ status: "pending", title: "Lunch, cash" }] });
        const lines = await callMcpTool(app, token, "finance_statement_lines", {});
        expect(lines.body.items[0].candidates).toEqual([expect.objectContaining({ title: "Ăn trưa" })]);
    });
});
