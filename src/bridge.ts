import type { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentOptions, AgentSetup } from '@deepseek-ai/dsh-agent';
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval';
import type { Workspace } from '@deepseek-ai/dsh-workspace';
import type { ResolvedBridgeConfig } from './config.js';
import type { BridgeLogger } from './log.js';
import type { BridgeStatus } from './status.js';
import type { ExecutionSupervisionView, GoalStartResult, GoalWaitResult } from './goal.js';
import type { BlockedInfo } from './goal-graph.js';
import {
  GoalControlStore,
  fileStoreIo,
  goalControlDir,
  type GoalHistoryEvent,
  type GoalSupervisionView,
} from './goal-control.js';
import type { ExecutionMode, GoalConstraints } from './goal-constraints.js';
import { DEFAULT_APPROVAL_POLICY, type UserApprovalPolicy } from './approval-policy.js';
import { WorkspaceConcurrencyGuard } from './workspace-guard.js';
import { ExecutionIdempotencyManager } from './execution-idempotency.js';
import type { ResultSchema, CredentialStatus } from './result-schema.js';
import type {
  ApprovalLayer,
  ApprovalRequestLike,
  WaitingState,
  HealthReport,
  WorkspaceView,
  SessionView,
  SessionSummary,
  ResultView,
} from './bridge/types.js';
import { BridgeSessions } from './bridge/sessions.js';
import { BridgeGoals } from './bridge/goals.js';
import { BridgeInteractions } from './bridge/interactions.js';
import { BridgeExecution } from './bridge/execution.js';
import { BridgeDiagnostics } from './bridge/diagnostics.js';

export { normalizePath } from './paths.js';
export { BridgeError } from './bridge/error.js';
export { dshVersion } from './bridge/diagnostics.js';
export type {
  PendingApproval,
  ApprovalLayer,
  ApprovalRequestLike,
  PendingQuestion,
  ApprovalSummary,
  QuestionSummary,
  WaitingState,
  HealthReport,
  WorkspaceView,
  SessionView,
  SessionSummary,
  ResultView,
} from './bridge/types.js';

/** The bridge service. One instance per plugin activation. */
export class Bridge {
  private readonly sessions: BridgeSessions;
  private readonly goals: BridgeGoals;
  private readonly interactions: BridgeInteractions;
  private readonly execution: BridgeExecution;
  private readonly diagnostics: BridgeDiagnostics;
  /** Sessions created through this bridge (approval answering scope). */
  private readonly managed = new Set<string>();
  private readonly goalStore: GoalControlStore;
  readonly workspaceGuard = new WorkspaceConcurrencyGuard();
  readonly idempotencyManager = new ExecutionIdempotencyManager();
  approvalPolicy: UserApprovalPolicy = DEFAULT_APPROVAL_POLICY;
  /** Test hooks for bounded wait loops. */
  now: () => number = () => Date.now();
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  constructor(ctx: Context, cfg: ResolvedBridgeConfig, log: BridgeLogger) {
    if (cfg.approvalPolicy) {
      this.approvalPolicy = { ...DEFAULT_APPROVAL_POLICY, ...cfg.approvalPolicy };
    }
    const home = typeof cfg.dshHome === 'string' && cfg.dshHome !== '' ? cfg.dshHome : undefined;
    this.goalStore = new GoalControlStore(
      home === undefined ? undefined : fileStoreIo(goalControlDir(home)),
    );

    const adopt = (sessionId: string) => this.adopt(sessionId);
    // Goal observation uses session and interaction state, and both report
    // back into goal history. These callbacks run only after construction.
    const noteGoalEvent: BridgeGoals['noteGoalEvent'] = (...args) => this.goals.noteGoalEvent(...args);
    const goalFields: BridgeGoals['goalFields'] = (...args) => this.goals.goalFields(...args);
    this.execution = new BridgeExecution({ ctx, log, bridge: this, goalStore: this.goalStore, noteGoalEvent });
    this.interactions = new BridgeInteractions({
      ctx, log, bridge: this, managed: this.managed, goalStore: this.goalStore, noteGoalEvent,
      execution: this.execution,
    });
    this.sessions = new BridgeSessions({
      ctx, cfg, log, bridge: this, adopt, goalFields, interactions: this.interactions, execution: this.execution,
    });
    this.goals = new BridgeGoals({
      ctx, bridge: this, adopt, goalStore: this.goalStore,
      sessions: this.sessions, interactions: this.interactions, execution: this.execution,
    });
    this.diagnostics = new BridgeDiagnostics({
      ctx, cfg, bridge: this, adopt, goalStore: this.goalStore,
      sessions: this.sessions, interactions: this.interactions,
    });
  }

  // Keep the interaction maps and proxy reachable for the host contract fixtures.
  private get approvals() { return this.interactions.approvals; }
  private get questions() { return this.interactions.questions; }
  private get apiProxy() { return this.interactions.apiProxy; }
  private set apiProxy(value: BridgeInteractions['apiProxy']) { this.interactions.apiProxy = value; }

  /** Register the approval answerer and the user-questions provider. */
  start(): void {
    this.interactions.start();
  }

  private adopt(sessionId: string): void {
    this.managed.add(sessionId);
  }

  /** Count of bridge-created sessions still live. */
  managedCount(): number {
    return this.managed.size;
  }

  private agentOptions(): AgentOptions {
    return this.sessions.agentOptions();
  }

  /** Compose the preset+selection setup used at agent creation/resume. */
  private composeSetupFor(presetId: string | undefined): Promise<{
    agentPreset?: string;
    setup: AgentSetup;
  }> {
    return this.sessions.composeSetupFor(presetId);
  }

  /** Resolve a live agent, resuming the persisted session when needed. */
  private ensureAgent(sessionId: string): Promise<Agent> {
    return this.sessions.ensureAgent(sessionId);
  }

  listWorkspaces(): Promise<WorkspaceView[]> {
    return this.sessions.listWorkspaces();
  }

  /**
   * Resolve a workspace reference (id, canonical path, or title) against the
   * REGISTERED workspace set only. Never auto-registers and never opens an
   * arbitrary path: an unregistered path is rejected.
   */
  resolveWorkspace(input: string): Promise<Workspace> {
    return this.sessions.resolveWorkspace(input);
  }

  health(): Promise<HealthReport> {
    return this.diagnostics.health();
  }

  createSession(
    workspaceInput: string,
    title?: string,
    initialMessage?: string,
  ): Promise<SessionView> {
    return this.sessions.createSession(workspaceInput, title, initialMessage);
  }

  sendMessage(sessionId: string, message: string): Promise<{ session_id: string; accepted: boolean }> {
    return this.sessions.sendMessage(sessionId, message);
  }

  cancelTask(sessionId: string): Promise<{ session_id: string; cancelled: boolean }> {
    return this.sessions.cancelTask(sessionId);
  }

  getSession(sessionId: string, maxItems?: number, maxChars?: number): Promise<SessionView> {
    return this.sessions.getSession(sessionId, maxItems, maxChars);
  }

  listSessions(options: { limit?: number; offset?: number; workspace?: string }): Promise<SessionSummary[]> {
    return this.sessions.listSessions(options);
  }

  getResult(sessionId: string, maxChars?: number): Promise<ResultView> {
    return this.sessions.getResult(sessionId, maxChars);
  }

  getTaskStatus(sessionId: string): Promise<{
    session_id: string;
    status: BridgeStatus;
    live: boolean;
    agent_status?: 'idle' | 'running';
    pending: { nextTurn: number; nextStep: number };
    waiting: WaitingState;
    last_turn?: { turn: number; reason?: string };
    updated_at?: string;
    todos?: { content: string; status: string }[];
    blocked?: BlockedInfo;
    deferred_steps?: string[];
    blocked_steps?: string[];
    remaining_runnable_steps?: string[];
    goal?: GoalSupervisionView;
    execution?: ExecutionSupervisionView;
    history?: GoalHistoryEvent[];
  }> {
    return this.sessions.getTaskStatus(sessionId);
  }

  createGoal(input: {
    workspace: string;
    goal: string;
    plan?: string;
    execution_mode?: ExecutionMode;
    constraints?: GoalConstraints;
    request_id?: string;
    workspace_lock_override?: boolean;
  }): Promise<GoalStartResult> {
    return this.goals.createGoal(input);
  }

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
  }): Promise<GoalStartResult> {
    return this.goals.reviseGoal(input);
  }

  pauseGoal(sessionId: string): Promise<{
    session_id: string;
    status: BridgeStatus;
    paused: boolean;
    checkpoint_revision: number;
  }> {
    return this.goals.pauseGoal(sessionId);
  }

  resumeGoal(
    sessionId: string,
    resumeSteps?: string[],
    requestId?: string,
    workspaceLockOverride?: boolean,
  ): Promise<GoalStartResult> {
    return this.goals.resumeGoal(sessionId, resumeSteps, requestId, workspaceLockOverride);
  }

  retryStep(
    sessionId: string,
    stepId: string,
    requestId?: string,
    workspaceLockOverride?: boolean,
  ): Promise<GoalStartResult> {
    return this.goals.retryStep(sessionId, stepId, requestId, workspaceLockOverride);
  }

  rerunStep(
    sessionId: string,
    stepId: string,
    requestId?: string,
    workspaceLockOverride?: boolean,
  ): Promise<GoalStartResult> {
    return this.goals.rerunStep(sessionId, stepId, requestId, workspaceLockOverride);
  }

  waitUntilActionRequired(sessionId: string, waitSeconds = 120): Promise<GoalWaitResult> {
    return this.goals.waitUntilActionRequired(sessionId, waitSeconds);
  }

  getStructuredResult(sessionId: string): Promise<ResultSchema> {
    return this.diagnostics.getStructuredResult(sessionId);
  }

  getCredentialStatus(): CredentialStatus[] {
    return this.diagnostics.getCredentialStatus();
  }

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
  }): Promise<GoalStartResult> {
    return this.goals.startGoal(input);
  }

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
  }): Promise<GoalStartResult> {
    return this.goals.updateGoal(input);
  }

  waitGoal(sessionId: string, waitSeconds?: number): Promise<GoalWaitResult> {
    return this.goals.waitGoal(sessionId, waitSeconds);
  }

  stopGoal(sessionId: string): Promise<{
    session_id: string;
    stopped: true;
    already_stopped: boolean;
    status: BridgeStatus;
    cleanup_warning?: string;
  }> {
    return this.goals.stopGoal(sessionId);
  }

  /**
   * Decide a DSH approval/request for a managed session.
   * Idempotent high-cost steps are skipped; L0/L1 may auto-approve;
   * deny/reject always remain reachable even if approve is blocked.
   */
  decideApproval(
    request: ApprovalRequestLike,
    next: () => Promise<ApprovalOutcome> | ApprovalOutcome = () => Promise.resolve('rejected' as ApprovalOutcome),
  ): Promise<ApprovalOutcome> {
    return this.interactions.decideApproval(request, next);
  }

  answerQuestion(questionId: string, sessionId: string | undefined, answer: {
    selected: string[];
    custom?: string;
  }): Promise<{ answered: true }> {
    return this.interactions.answerQuestion(questionId, sessionId, answer);
  }

  approve(sessionId: string, approvalId: string, decision: 'approve' | 'reject'): Promise<{
    approval_id: string;
    session_id: string;
    decision: 'approve' | 'reject';
    outcome: ApprovalOutcome;
    layer: ApprovalLayer;
    fail_closed?: boolean;
  }> {
    return this.interactions.approve(sessionId, approvalId, decision);
  }

  listManaged(): string[] {
    return [...this.managed];
  }
}
