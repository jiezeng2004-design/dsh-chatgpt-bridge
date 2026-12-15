import type { Context } from '@deepseek-ai/cordis';
import type { ResolvedBridgeConfig } from '../config.js';
import type { GoalControlStore } from '../goal-control.js';
import { type ResultSchema, type CredentialStatus } from '../result-schema.js';
import type { Bridge } from '../bridge.js';
import type { HealthReport } from './types.js';
import type { BridgeSessions } from './sessions.js';
import type { BridgeInteractions } from './interactions.js';
/** DSH version string, resolved lazily from the installed package. */
export declare function dshVersion(): string;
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
export declare class BridgeDiagnostics {
    private readonly deps;
    constructor(deps: BridgeDiagnosticsDependencies);
    health(): Promise<HealthReport>;
    getStructuredResult(sessionId: string): Promise<ResultSchema>;
    getCredentialStatus(): CredentialStatus[];
}
export {};
