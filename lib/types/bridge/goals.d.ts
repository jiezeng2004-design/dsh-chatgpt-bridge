import type { Context } from '@deepseek-ai/cordis';
import type { BridgeStatus } from '../status.js';
import { type ExecutionSupervisionView, type GoalStartResult, type GoalWaitResult } from '../goal.js';
import { type BlockedInfo } from '../goal-graph.js';
import { type GoalControlStore, type GoalHistoryEvent, type GoalSupervisionView } from '../goal-control.js';
import { type ExecutionMode, type GoalConstraints } from '../goal-constraints.js';
import type { Bridge } from '../bridge.js';
import type { LoadedView } from './types.js';
import type { BridgeSessions } from './sessions.js';
import type { BridgeInteractions } from './interactions.js';
import type { BridgeExecution } from './execution.js';
interface BridgeGoalsDependencies {
    bridge: Pick<Bridge, 'createSession' | 'idempotencyManager' | 'now' | 'resolveWorkspace' | 'sendMessage' | 'sleep' | 'startGoal' | 'updateGoal' | 'workspaceGuard'>;
    adopt: (sessionId: string) => void;
    ctx: Context;
    goalStore: GoalControlStore;
    sessions: Pick<BridgeSessions, 'ensureAgent' | 'loadView' | 'statusOf'>;
    execution: Pick<BridgeExecution, 'assertMutableWorkspaceAvailable' | 'recordObservedExecutions' | 'releaseWorkspaceIfTerminal' | 'takeWorkspaceLock'>;
    interactions: Pick<BridgeInteractions, 'failClosedWaiting' | 'waitingFor'>;
}
/** Goal commands, supervision state and progress snapshots. */
export declare class BridgeGoals {
    private readonly deps;
    private readonly goalRequests;
    private readonly pollCursors;
    constructor(deps: BridgeGoalsDependencies);
    createGoal(input: {
        workspace: string;
        goal: string;
        plan?: string;
        execution_mode?: ExecutionMode;
        constraints?: GoalConstraints;
        request_id?: string;
        workspace_lock_override?: boolean;
    }): Promise<GoalStartResult>;
    reviseGoal(input: {
        session_id: string;
        goal?: string;
        plan?: string;
        execution_mode?: ExecutionMode;
        constraints?: GoalConstraints;
        expected_revision?: number;
        revision_reason?: string;
        request_id?: string;
        workspace_lock_override?: boolean;
    }): Promise<GoalStartResult>;
    pauseGoal(sessionId: string): Promise<{
        session_id: string;
        status: BridgeStatus;
        paused: boolean;
        checkpoint_revision: number;
    }>;
    resumeGoal(sessionId: string, resumeSteps?: string[], requestId?: string, workspaceLockOverride?: boolean): Promise<GoalStartResult>;
    retryStep(sessionId: string, stepId: string, requestId?: string, workspaceLockOverride?: boolean): Promise<GoalStartResult>;
    rerunStep(sessionId: string, stepId: string, requestId?: string, workspaceLockOverride?: boolean): Promise<GoalStartResult>;
    waitUntilActionRequired(sessionId: string, waitSeconds: number): Promise<GoalWaitResult>;
    startGoal(input: {
        workspace: string;
        goal: string;
        plan?: string;
        session_id?: string;
        request_id?: string;
        execution_mode?: ExecutionMode;
        constraints?: GoalConstraints;
        expected_revision?: number;
        workspace_lock_override?: boolean;
    }): Promise<GoalStartResult>;
    updateGoal(input: {
        session_id: string;
        action?: 'revise' | 'defer' | 'resume';
        goal?: string;
        plan?: string;
        execution_mode?: ExecutionMode;
        constraints?: GoalConstraints;
        expected_revision?: number;
        defer_steps?: string[];
        resume_steps?: string[];
        revision_reason?: string;
        request_id?: string;
        workspace?: string;
        workspace_lock_override?: boolean;
    }): Promise<GoalStartResult>;
    waitGoal(sessionId: string, waitSeconds?: number): Promise<GoalWaitResult>;
    stopGoal(sessionId: string): Promise<{
        session_id: string;
        stopped: true;
        already_stopped: boolean;
        status: BridgeStatus;
        cleanup_warning?: string;
    }>;
    private applyStartOrRevise;
    private controlMessage;
    private mapGoalStart;
    noteGoalEvent(sessionId: string, type: GoalHistoryEvent['type'], extra?: {
        step_id?: string;
        metadata?: Record<string, unknown>;
    }): void;
    private observeGoal;
    goalFields(sessionId: string, view: LoadedView, status: BridgeStatus): {
        todos?: {
            content: string;
            status: string;
        }[];
        blocked?: BlockedInfo;
        deferred_steps?: string[];
        blocked_steps?: string[];
        remaining_runnable_steps?: string[];
        goal?: GoalSupervisionView;
        execution?: ExecutionSupervisionView;
        history?: GoalHistoryEvent[];
    };
    private cleanupGoalTemps;
    private goalSnapshot;
}
export {};
