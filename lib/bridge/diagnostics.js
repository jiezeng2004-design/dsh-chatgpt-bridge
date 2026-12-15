import { createRequire } from 'node:module';
import { buildResultSchema, inspectCredentials, } from '../result-schema.js';
import { SecretStore } from '../control/secret-store.js';
import { BRIDGE_NAME, BRIDGE_VERSION } from '../version.js';
const require = createRequire(import.meta.url);
/** DSH version string, resolved lazily from the installed package. */
export function dshVersion() {
    try {
        return require('@deepseek-ai/dsh/package.json').version ?? 'unknown';
    }
    catch {
        return 'unknown';
    }
}
/** Host health, credential status and structured results. */
export class BridgeDiagnostics {
    deps;
    constructor(deps) {
        this.deps = deps;
    }
    async health() {
        const agents = this.deps.ctx.agents.list();
        let persisted = 0;
        try {
            persisted = (await this.deps.ctx.get('sessionPersistence')?.list())?.length ?? 0;
        }
        catch {
            persisted = -1;
        }
        const workspaces = this.deps.ctx.get('workspaceRegistry')?.list() ?? [];
        return {
            status: 'ok',
            bridge: { name: BRIDGE_NAME, version: BRIDGE_VERSION },
            dsh: { version: dshVersion() },
            runtime: { pid: process.pid, uptimeMs: Math.round(process.uptime() * 1000) },
            sessions: {
                live: agents.length,
                persisted: Math.max(persisted, 0),
                active: agents.filter((agent) => agent.status === 'running').length,
            },
            capabilities: {
                transports: this.deps.cfg.transport === 'stdio' ? ['stdio'] : ['streamable-http'],
                authMode: this.deps.cfg.authMode,
                workspaceRegistry: this.deps.ctx.get('workspaceRegistry') !== undefined,
                sessionPersistence: this.deps.ctx.get('sessionPersistence') !== undefined,
                agentPresets: this.deps.ctx.get('agentPresets') !== undefined,
                userQuestions: this.deps.interactions.questionsEnabled,
                approvals: this.deps.interactions.approvalsEnabled,
                workspaces: workspaces.length,
                webSurface: this.deps.interactions.apiProxy !== undefined
                    || this.deps.ctx.get('webRuntime') !== undefined
                    || this.deps.ctx.get('webServer') !== undefined,
                goalSupervision: true,
            },
        };
    }
    async getStructuredResult(sessionId) {
        this.deps.adopt(sessionId);
        const view = await this.deps.sessions.loadView(sessionId);
        const status = await this.deps.sessions.statusOf(sessionId, view);
        const record = this.deps.goalStore.get(sessionId);
        const workspace = view.header?.cwd ?? '';
        const warnings = [];
        if (record?.history) {
            for (const event of record.history) {
                if (event.metadata?.reason === 'WORKSPACE_DRIFT') {
                    const details = typeof event.metadata.details === 'string'
                        ? event.metadata.details
                        : 'Workspace drift detected';
                    warnings.push(details);
                }
            }
        }
        const lastMutation = workspace === '' ? undefined : this.deps.bridge.workspaceGuard.getLastMutation(workspace);
        return buildResultSchema({
            sessionId,
            record,
            events: view.events,
            status,
            workspace,
            evidenceIds: this.deps.bridge.idempotencyManager.listEvidence({ sessionId }).map((item) => item.evidenceId),
            credentialRefs: this.deps.bridge.getCredentialStatus()
                .filter((item) => item.credentialAvailable)
                .map((item) => item.credentialRef),
            originatingStep: lastMutation?.stepId ?? lastMutation?.type,
            warnings,
        });
    }
    getCredentialStatus() {
        const home = this.deps.cfg.dshHome;
        let runtimeKeyConfigured = false;
        if (typeof home === 'string' && home !== '') {
            try {
                runtimeKeyConfigured = new SecretStore(home).runtimeApiKeyConfigured();
            }
            catch {
                runtimeKeyConfigured = false;
            }
        }
        return inspectCredentials({
            env: process.env,
            ...(typeof home === 'string' && home !== '' ? { dshHome: home } : {}),
            runtimeKeyConfigured,
        });
    }
}
