import type { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentOptions, AgentSetup } from '@deepseek-ai/dsh-agent';
import type { Workspace } from '@deepseek-ai/dsh-workspace';
import type { ResolvedBridgeConfig } from '../config.js';
import type { BridgeLogger } from '../log.js';
import { type BridgeStatus } from '../status.js';
import type { ExecutionSupervisionView } from '../goal.js';
import type { BlockedInfo } from '../goal-graph.js';
import type { GoalHistoryEvent, GoalSupervisionView } from '../goal-control.js';
import type { Bridge } from '../bridge.js';
import type { WaitingState, WorkspaceView, SessionView, SessionSummary, ResultView, LoadedView } from './types.js';
import type { BridgeGoals } from './goals.js';
import type { BridgeInteractions } from './interactions.js';
import type { BridgeExecution } from './execution.js';
interface BridgeSessionsDependencies {
    ctx: Context;
    bridge: Pick<Bridge, 'getSession' | 'getStructuredResult' | 'resolveWorkspace'>;
    adopt: (sessionId: string) => void;
    log: BridgeLogger;
    interactions: Pick<BridgeInteractions, 'waitingFor'>;
    cfg: ResolvedBridgeConfig;
    goalFields: BridgeGoals['goalFields'];
    execution: Pick<BridgeExecution, 'releaseWorkspaceIfTerminal'>;
}
/** Session and workspace operations over the DSH registry, agents and persistence. */
export declare class BridgeSessions {
    private readonly deps;
    constructor(deps: BridgeSessionsDependencies);
    agentOptions(): AgentOptions;
    /** Agent-scoped model selection with log-derived fallback for resumes. */
    private installSelection;
    /** Compose the preset+selection setup used at agent creation/resume. */
    composeSetupFor(presetId: string | undefined): Promise<{
        agentPreset?: string;
        setup: AgentSetup;
    }>;
    loadView(sessionId: string): Promise<LoadedView>;
    /** Resolve a live agent, resuming the persisted session when needed. */
    ensureAgent(sessionId: string): Promise<Agent>;
    listWorkspaces(): Promise<WorkspaceView[]>;
    /**
     * Resolve a workspace reference (id, canonical path, or title) against the
     * REGISTERED workspace set only. Never auto-registers and never opens an
     * arbitrary path: an unregistered path is rejected.
     */
    resolveWorkspace(input: string): Promise<Workspace>;
    createSession(workspaceInput: string, title?: string, initialMessage?: string): Promise<SessionView>;
    sendMessage(sessionId: string, message: string): Promise<{
        session_id: string;
        accepted: boolean;
    }>;
    cancelTask(sessionId: string): Promise<{
        session_id: string;
        cancelled: boolean;
    }>;
    statusOf(sessionId: string, view: LoadedView): Promise<BridgeStatus>;
    private titleOf;
    private viewOf;
    getSession(sessionId: string, maxItems?: number, maxChars?: number): Promise<SessionView>;
    listSessions(options: {
        limit?: number;
        offset?: number;
        workspace?: string;
    }): Promise<SessionSummary[]>;
    /** Zero-I/O cached title for a cold session, when a projection cache is mounted. */
    private cachedTitle;
    getResult(sessionId: string, maxChars?: number): Promise<ResultView>;
    getTaskStatus(sessionId: string): Promise<{
        session_id: string;
        status: BridgeStatus;
        live: boolean;
        agent_status?: 'idle' | 'running';
        pending: {
            nextTurn: number;
            nextStep: number;
        };
        waiting: WaitingState;
        last_turn?: {
            turn: number;
            reason?: string;
        };
        updated_at?: string;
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
    }>;
}
export {};
