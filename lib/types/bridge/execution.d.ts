import type { Context } from '@deepseek-ai/cordis';
import type { BridgeLogger } from '../log.js';
import type { BridgeStatus } from '../status.js';
import type { foldGoalFacts } from '../goal-facts.js';
import type { GoalControlStore } from '../goal-control.js';
import type { WorkspaceBaseline } from '../workspace-guard.js';
import type { Bridge } from '../bridge.js';
import type { LoadedView } from './types.js';
import type { BridgeGoals } from './goals.js';
export declare function isMutatingTool(toolName: string, command?: string): boolean;
interface BridgeExecutionDependencies {
    ctx: Context;
    bridge: Pick<Bridge, 'idempotencyManager' | 'workspaceGuard'>;
    log: BridgeLogger;
    noteGoalEvent: BridgeGoals['noteGoalEvent'];
    goalStore: GoalControlStore;
}
/** Workspace ownership, mutation tracking and execution evidence. */
export declare class BridgeExecution {
    private readonly deps;
    readonly workspaceBaselines: Map<string, WorkspaceBaseline>;
    private readonly recordedMutationCalls;
    private readonly recordedExecutionEvidenceCalls;
    private readonly observedSuccessfulMutationCalls;
    private readonly pendingBaselineRefresh;
    private readonly pendingExecutionFingerprints;
    constructor(deps: BridgeExecutionDependencies);
    private isLockHolderActive;
    private workspaceLockedError;
    assertMutableWorkspaceAvailable(workspacePath: string, sessionId: string | undefined, override: boolean, isReadOnly: boolean): void;
    takeWorkspaceLock(workspacePath: string, sessionId: string, override: boolean, isReadOnly: boolean): Promise<void>;
    releaseWorkspaceIfTerminal(sessionId: string, status: BridgeStatus): void;
    skipIdempotentStep(sessionId: string, toolName: string, command: string | undefined, workspacePath: string, snapshot?: WorkspaceBaseline, callId?: string): {
        code: string;
        evidenceId: string;
    } | undefined;
    recordObservedExecutions(sessionId: string, view: LoadedView, facts: ReturnType<typeof foldGoalFacts>): void;
    recordObservedExecutionFacts(sessionId: string, workspacePath: string, facts: ReturnType<typeof foldGoalFacts>): void;
    private executionFingerprintExtra;
    refreshWorkspaceBaselineIfNeeded(sessionId: string, workspacePath: string): Promise<void>;
    noteMutation(workspacePath: string, sessionId: string, toolName: string, command: string | undefined, callId?: string): void;
    private rememberMutationCall;
    private rememberExecutionEvidenceCall;
    private rememberObservedSuccessfulMutationCall;
    private rememberPendingExecutionFingerprint;
}
export {};
