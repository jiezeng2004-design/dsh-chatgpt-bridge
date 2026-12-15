import { createRequire } from 'node:module';
import type { Context } from '@deepseek-ai/cordis';
import type { ResolvedBridgeConfig } from '../config.js';
import type { GoalControlStore } from '../goal-control.js';
import {
  buildResultSchema,
  inspectCredentials,
  type ResultSchema,
  type CredentialStatus,
} from '../result-schema.js';
import { SecretStore } from '../control/secret-store.js';
import { BRIDGE_NAME, BRIDGE_VERSION } from '../version.js';
import type { Bridge } from '../bridge.js';
import type { HealthReport } from './types.js';
import type { BridgeSessions } from './sessions.js';
import type { BridgeInteractions } from './interactions.js';

const require = createRequire(import.meta.url);

/** DSH version string, resolved lazily from the installed package. */
export function dshVersion(): string {
  try {
    return (require('@deepseek-ai/dsh/package.json') as { version?: string }).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

interface BridgeDiagnosticsDependencies {
  ctx: Context;
  cfg: ResolvedBridgeConfig;
  interactions: Pick<BridgeInteractions, 'apiProxy' | 'approvalsEnabled' | 'questionsEnabled'>;
  adopt: (sessionId: string) => void;
  sessions: Pick<BridgeSessions, 'loadView' | 'statusOf'>;
  goalStore: GoalControlStore;
  bridge: Pick<Bridge, 'getCredentialStatus' | 'idempotencyManager' | 'workspaceGuard'>;
}

/** Host health, credential status and structured results. */
export class BridgeDiagnostics {
  private readonly deps: BridgeDiagnosticsDependencies;

  constructor(deps: BridgeDiagnosticsDependencies) {
    this.deps = deps;
  }

  async health(): Promise<HealthReport> {
    const agents = this.deps.ctx.agents.list();
    let persisted = 0;
    try {
      persisted = (await this.deps.ctx.get('sessionPersistence')?.list())?.length ?? 0;
    } catch {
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

  async getStructuredResult(sessionId: string): Promise<ResultSchema> {
    this.deps.adopt(sessionId);
    const view = await this.deps.sessions.loadView(sessionId);
    const status = await this.deps.sessions.statusOf(sessionId, view);
    const record = this.deps.goalStore.get(sessionId);
    const workspace = view.header?.cwd ?? '';
    const warnings: string[] = [];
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

  getCredentialStatus(): CredentialStatus[] {
    const home = this.deps.cfg.dshHome;
    let runtimeKeyConfigured = false;
    if (typeof home === 'string' && home !== '') {
      try {
        runtimeKeyConfigured = new SecretStore(home).runtimeApiKeyConfigured();
      } catch {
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
