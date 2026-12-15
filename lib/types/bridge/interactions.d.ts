import type { Context } from '@deepseek-ai/cordis';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval';
import type { BridgeLogger } from '../log.js';
import { type GoalControlStore } from '../goal-control.js';
import { type ApiProxyLike } from '../web-gateway.js';
import type { Bridge } from '../bridge.js';
import { type BridgeExecution } from './execution.js';
import type { PendingApproval, ApprovalLayer, ApprovalRequestLike, PendingQuestion, WaitingState } from './types.js';
import type { BridgeGoals } from './goals.js';
interface BridgeInteractionsDependencies {
    ctx: Context;
    log: BridgeLogger;
    managed: ReadonlySet<string>;
    bridge: Pick<Bridge, 'approvalPolicy' | 'decideApproval' | 'now' | 'workspaceGuard'>;
    execution: Pick<BridgeExecution, 'noteMutation' | 'recordObservedExecutionFacts' | 'refreshWorkspaceBaselineIfNeeded' | 'skipIdempotentStep' | 'workspaceBaselines'>;
    noteGoalEvent: BridgeGoals['noteGoalEvent'];
    goalStore: GoalControlStore;
}
/** Scoped approval and question lifecycle, including the DSH Web mux. */
export declare class BridgeInteractions {
    private readonly deps;
    readonly approvals: Map<string, PendingApproval>;
    readonly questions: Map<string, PendingQuestion>;
    private questionSeq;
    approvalsEnabled: boolean;
    questionsEnabled: boolean;
    private started;
    apiProxy: ApiProxyLike | undefined;
    private muxAbort;
    private webOwnsApprovals;
    constructor(deps: BridgeInteractionsDependencies);
    /** Register the approval answerer and the user-questions provider. */
    start(): void;
    waitingFor(sessionId: string, events?: readonly SessionEvent[]): WaitingState;
    failClosedWaiting(sessionId: string): Promise<void>;
    /**
     * Decide a DSH approval/request for a managed session.
     * Idempotent high-cost steps are skipped; L0/L1 may auto-approve;
     * deny/reject always remain reachable even if approve is blocked.
     */
    decideApproval(request: ApprovalRequestLike, next: () => Promise<ApprovalOutcome> | ApprovalOutcome): Promise<ApprovalOutcome>;
    private rejectConstraint;
    answerQuestion(questionId: string, sessionId: string | undefined, answer: {
        selected: string[];
        custom?: string;
    }): Promise<{
        answered: true;
    }>;
    approve(sessionId: string, approvalId: string, decision: 'approve' | 'reject'): Promise<{
        approval_id: string;
        session_id: string;
        decision: 'approve' | 'reject';
        outcome: ApprovalOutcome;
        layer: ApprovalLayer;
        fail_closed?: boolean;
    }>;
}
export {};
