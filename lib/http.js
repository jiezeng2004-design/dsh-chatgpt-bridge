/**
 * Streamable HTTP transport for the MCP server, hosted on the bridge's own
 * node:http server. STATE-FUL mode, one McpServer instance per MCP session
 * (the SDK's Protocol allows exactly one transport per instance). Each
 * session's tools call into the shared Bridge, so per-session server
 * instances are thin and cheap. Loopback-only by default; every request is
 * authenticated against the bearer token when authMode is 'token'.
 *
 * Endpoints (MCP Streamable HTTP):
 *   POST /mcp  JSON-RPC messages (initialize first, then tools/list, tools/call...)
 *   GET  /mcp  SSE stream for server notifications (requires mcp-session-id)
 *   DELETE /mcp  close the MCP session
 */
import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { bridgeHttpUrl, isLoopbackHost } from './config.js';
import { isLoopbackHostHeader, isLoopbackOriginHeader } from './loopback-headers.js';
function safeEqual(a, b) {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    if (left.length !== right.length)
        return false;
    return timingSafeEqual(left, right);
}
export const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024; // 4MB
const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;
const MAX_SESSIONS = 128;
class JsonParseError extends Error {
}
/** Read a JSON request body once so malformed input never reaches the transport. */
function readJsonBody(req, maxBytes = MAX_MCP_BODY_BYTES) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
                req.destroy();
                reject(new Error('payload-too-large'));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            try {
                resolve(JSON.parse(raw));
            }
            catch {
                reject(new JsonParseError());
            }
        });
        req.on('error', reject);
    });
}
function sendJson(res, status, body) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
}
export function startHttpServer(createSessionServer, options, log) {
    if (options.authMode === 'none' && !isLoopbackHost(options.host)) {
        return Promise.reject(new Error(`authMode none is only allowed for loopback HTTP listeners; refusing non-loopback host ${options.host}`));
    }
    return new Promise((resolve, reject) => {
        const authorize = (req) => {
            if (options.authMode === 'none')
                return true;
            const header = req.headers.authorization;
            if (header === undefined)
                return false;
            const match = /^Bearer\s+(.+)$/i.exec(header);
            return match !== null && safeEqual(match[1], options.authToken);
        };
        // Iteration order is least to most recently active, including timestamp ties.
        const sessions = new Map();
        const closeSession = (entry) => entry.server.close().catch(() => { });
        const evictSession = (id, entry) => {
            sessions.delete(id);
            void closeSession(entry);
        };
        const sweepIdle = () => {
            const now = Date.now();
            for (const [id, entry] of sessions) {
                if (now - entry.lastActiveAt >= SESSION_IDLE_TIMEOUT_MS)
                    evictSession(id, entry);
            }
        };
        const httpServer = createServer(async (req, res) => {
            try {
                const url = req.url ?? '/';
                const path = url.split('?')[0];
                // Token mode relies on the bearer token because the tunnel may forward its own Host.
                const origin = req.headers.origin;
                if (path === '/mcp' && options.authMode === 'none' && (!isLoopbackHostHeader(req.headers.host) ||
                    (origin !== undefined && !isLoopbackOriginHeader(origin)))) {
                    sendJson(res, 403, { error: 'forbidden' });
                    return;
                }
                if (req.method === 'OPTIONS') {
                    res.statusCode = 204;
                    res.end();
                    return;
                }
                if (path !== '/mcp') {
                    sendJson(res, 404, { error: 'not-found' });
                    return;
                }
                if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') {
                    sendJson(res, 405, { error: 'method-not-allowed' });
                    return;
                }
                if (!authorize(req)) {
                    log.warn('MCP request rejected: missing or invalid bearer token');
                    sendJson(res, 401, { error: 'unauthorized' });
                    return;
                }
                const sessionId = req.headers['mcp-session-id'];
                if (typeof sessionId === 'string') {
                    const existing = sessions.get(sessionId);
                    if (existing !== undefined) {
                        existing.lastActiveAt = Date.now();
                        sessions.delete(sessionId);
                        sessions.set(sessionId, existing);
                        const parsedBody = req.method === 'POST' ? await readJsonBody(req) : undefined;
                        await existing.transport.handleRequest(req, res, parsedBody);
                        return;
                    }
                }
                if (sessionId !== undefined || req.method !== 'POST') {
                    sendJson(res, sessionId !== undefined ? 404 : 400, { error: 'session-not-found' });
                    return;
                }
                const parsedBody = await readJsonBody(req);
                // Fresh MCP session: one transport + one server instance.
                const transport = new StreamableHTTPServerTransport({
                    sessionIdGenerator: () => randomUUID(),
                    onsessioninitialized: (id) => {
                        if (sessions.size >= MAX_SESSIONS)
                            sweepIdle();
                        const oldest = sessions.entries().next().value;
                        if (sessions.size >= MAX_SESSIONS && oldest !== undefined)
                            evictSession(...oldest);
                        entry.lastActiveAt = Date.now();
                        sessions.set(id, entry);
                    },
                });
                const entry = { transport, server: createSessionServer(), lastActiveAt: Date.now() };
                // The SDK wraps this callback during connect and also runs its protocol cleanup.
                transport.onclose = () => {
                    const id = transport.sessionId;
                    if (id !== undefined)
                        sessions.delete(id);
                };
                await entry.server.connect(transport);
                await transport.handleRequest(req, res, parsedBody);
            }
            catch (error) {
                if (error instanceof JsonParseError) {
                    sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
                    return;
                }
                log.error(`MCP HTTP request failed: ${error instanceof Error ? error.message : String(error)}`);
                if (!res.headersSent) {
                    const isLarge = error instanceof Error && error.message === 'payload-too-large';
                    sendJson(res, isLarge ? 413 : 500, { error: isLarge ? 'payload-too-large' : 'internal-error' });
                }
                else {
                    res.destroy();
                }
            }
        });
        httpServer.once('error', reject);
        httpServer.listen(options.port, options.host, () => {
            const address = httpServer.address();
            const port = address.port;
            const url = bridgeHttpUrl(options.host, port);
            const sweepTimer = setInterval(sweepIdle, SESSION_SWEEP_INTERVAL_MS).unref();
            log.info(`MCP Streamable HTTP server listening on ${url} (auth: ${options.authMode})`);
            resolve({
                port,
                url,
                close: async () => {
                    clearInterval(sweepTimer);
                    for (const entry of [...sessions.values()]) {
                        await closeSession(entry);
                    }
                    sessions.clear();
                    await new Promise((done, fail) => {
                        httpServer.close((error) => {
                            if (error)
                                fail(error);
                            else
                                done();
                        });
                        httpServer.closeAllConnections();
                    });
                },
            });
        });
    });
}
