import { getLog, options } from "@triliumnext/core";
import type { Application, RequestHandler } from "express";
import rateLimit from "express-rate-limit";

const PATH = "/mcp/finance";
const METADATA = `/.well-known/oauth-protected-resource${PATH}`;
type Client = typeof import("openid-client");
type Connection = Awaited<ReturnType<Client["discovery"]>>;
type TokenInfo = Awaited<ReturnType<Client["tokenIntrospection"]>>;

interface FinanceOAuthSettings {
    resource: URL;
    issuer: URL;
    subject: string;
    scope: string;
    clientId: string;
    clientSecret: string;
}

function httpsUrl(value: string) {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
        throw new Error("Use an HTTPS URL without credentials, query or fragment");
    }
    return url;
}

function settings(env: NodeJS.ProcessEnv): FinanceOAuthSettings | undefined {
    if (!env.TRILIUM_FINANCE_MCP_RESOURCE) return undefined;
    const resource = httpsUrl(env.TRILIUM_FINANCE_MCP_RESOURCE);
    if (resource.pathname !== PATH) throw new Error(`Finance MCP resource must end with ${PATH}`);
    const issuer = httpsUrl(env.TRILIUM_FINANCE_MCP_ISSUER ?? "");
    const scope = env.TRILIUM_FINANCE_MCP_SCOPE ?? "trilium:finance";
    const subject = env.TRILIUM_FINANCE_MCP_SUBJECT;
    const clientId = env.TRILIUM_FINANCE_MCP_INTROSPECTION_CLIENT_ID;
    const clientSecret = env.TRILIUM_FINANCE_MCP_INTROSPECTION_CLIENT_SECRET;
    if (!subject || !clientId || !clientSecret || !/^[a-zA-Z0-9:_./-]+$/.test(scope)) {
        throw new Error("Finance MCP requires an allowed subject, scope and introspection client credentials");
    }
    return { resource, issuer, scope, subject, clientId, clientSecret };
}

export function grantsFinanceAccess(
    token: Pick<TokenInfo, "active" | "exp" | "sub" | "aud" | "scope" | "iss" | "nbf" | "cnf" | "token_type">,
    policy: Pick<FinanceOAuthSettings, "resource" | "issuer" | "subject" | "scope">,
    now = Date.now() / 1000
) {
    const audiences = Array.isArray(token.aud) ? token.aud : [token.aud];
    return token.active === true && token.sub === policy.subject && typeof token.exp === "number" && token.exp > now
        && audiences.includes(policy.resource.href) && (!token.iss || new URL(token.iss).href === policy.issuer.href)
        && (!token.nbf || token.nbf <= now) && !token.cnf && (!token.token_type || token.token_type.toLowerCase() === "bearer")
        && !!token.scope?.split(/\s+/).includes(policy.scope);
}

/** Optional OAuth resource server. The administrator's IdP issues and introspects the access tokens. */
export function registerFinanceMcp(app: Application, handle: RequestHandler) {
    let policy;
    try {
        policy = settings(process.env);
    } catch (error) {
        getLog().warn(`Finance MCP OAuth was not registered: ${error instanceof Error ? error.message : "invalid configuration"}`);
        return;
    }
    if (!policy) return;
    const oauth = policy;
    const resourceMetadata = new URL(METADATA, oauth.resource.origin);
    let discovery: Promise<Connection> | undefined;

    app.get(METADATA, (_req, res) => {
        res.json({
            resource: oauth.resource.href,
            authorization_servers: [oauth.issuer.href],
            scopes_supported: [oauth.scope],
            bearer_methods_supported: ["header"]
        });
    });

    const authenticate: RequestHandler = async (req, res, next) => {
        if (options.getOptionOrNull("mcpEnabled") !== "true") {
            res.status(403).json({ error: "MCP server is disabled" });
            return;
        }
        const issuerChallenge = `Bearer resource_metadata="${resourceMetadata.href}", scope="${oauth.scope}"`;
        const token = /^Bearer ([^\s,]+)$/i.exec(req.headers.authorization ?? "")?.[1];
        if (!token || token.length > 16_384) {
            res.set("WWW-Authenticate", issuerChallenge).status(401).json({ error: "Finance OAuth access token required" });
            return;
        }
        try {
            const client = await import("openid-client");
            discovery ??= client.discovery(oauth.issuer, oauth.clientId, oauth.clientSecret, client.ClientSecretBasic()).catch((error) => {
                discovery = undefined;
                throw error;
            });
            const details = await client.tokenIntrospection(await discovery, token, { token_type_hint: "access_token" });
            if (grantsFinanceAccess(details, oauth)) {
                next();
                return;
            }
        } catch {
            // Never log credentials or introspection response bodies.
            res.status(503).json({ error: "Finance OAuth validation unavailable" });
            return;
        }
        res.set("WWW-Authenticate", `${issuerChallenge}, error="invalid_token"`).status(401).json({ error: "Finance OAuth access denied" });
    };
    const rateLimiter = rateLimit({ windowMs: 60_000, limit: 180, standardHeaders: true, legacyHeaders: false });
    app.post(PATH, rateLimiter, authenticate, handle);
    app.get(PATH, rateLimiter, authenticate, handle);
    app.delete(PATH, rateLimiter, authenticate, handle);
}
