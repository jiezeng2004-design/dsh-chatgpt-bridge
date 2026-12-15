import type { Context } from '@deepseek-ai/cordis';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { BridgeStatus } from '../status.js';
import { assistantTextForTurn, changedFilesForTurn, lastEventTime, lastTurnSpan } from '../session-view.js';
import {
  DEFAULT_WAIT_SECONDS,
  RequestIdMap,
  WAIT_POLL_MS,
  buildSupervisedGoalContext,
  clampWaitSeconds,
  executionView,
  fingerprintStart,
  isActiveStatus,
  isTerminalStatus,
  isWaitingStatus,
  mapStartGoal,
  mapWaitGoal,
  titleFromGoal,
  type ExecutionSupervisionView,
  type GoalStartResult,
  type GoalWaitResult,
} from '../goal.js';
import { foldGoalFacts, successfulKinds, type ActionKind } from '../goal-facts.js';
import { reconcileTodos } from '../goal-reconcile.js';
import {
  buildGoalGraph,
  deferredKindsOf,
  describeBlocked,
  detectDeferredKinds,
  inferBlockedKind,
  resolveStepRefs,
  type BlockedInfo,
} from '../goal-graph.js';
import { PollCursorMap, computeProgressDelta, nextPollCursor } from '../goal-delta.js';
import { cleanupTempResources, discoverTempResources } from '../temp-resources.js';
import {
  appendGoalEvent,
  applyNativeGetGoalResult,
  applyRevision,
  createGoalRecord,
  sliceHistory,
  supervisionGoal,
  isGoalSemanticallyEqual,
  pruneBlockers,
  type GoalControlStore,
  type GoalHistoryEvent,
  type GoalRecord,
  type GoalSupervisionView,
} from '../goal-control.js';
import {
  findPostHocViolation,
  parseConstraints,
  parseExecutionMode,
  type ExecutionMode,
  type GoalConstraints,
} from '../goal-constraints.js';
import { validateGoalPreflight } from '../goal-preflight.js';
import { idempotencyKindFor } from '../execution-idempotency.js';
import { pathsEqual } from '../paths.js';
import type { Bridge } from '../bridge.js';
import { BridgeError } from './error.js';
import type { LoadedView } from './types.js';
import type { BridgeSessions } from './sessions.js';
import type { BridgeInteractions } from './interactions.js';
import type { BridgeExecution } from './execution.js';

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter((item) => item.trim() !== ''))];
}

interface BridgeGoalsDependencies {
  bridge: Pick<Bridge,
    'createSession' | 'idempotencyManager' | 'now' | 'resolveWorkspace' | 'sendMessage' | 'sleep' |
    'startGoal' | 'updateGoal' | 'workspaceGuard'
  >;
  adopt: (sessionId: string) => void;
  ctx: Context;
  goalStore: GoalControlStore;
  sessions: Pick<BridgeSessions, 'ensureAgent' | 'loadView' | 'statusOf'>;
  execution: Pick<BridgeExecution,
    'assertMutableWorkspaceAvailable' | 'recordObservedExecutions' | 'releaseWorkspaceIfTerminal' | 'takeWorkspaceLock'
  >;
  interactions: Pick<BridgeInteractions, 'failClosedWaiting' | 'waitingFor'>;
}

/** Goal commands, supervision state and progress snapshots. */
export class BridgeGoals {
  private readonly deps: BridgeGoalsDependencies;
  private readonly goalRequests = new RequestIdMap();
  private readonly pollCursors = new PollCursorMap();

  constructor(deps: BridgeGoalsDependencies) {
    this.deps = deps;
  }

  async createGoal(input: {
    workspace: string;
    goal: string;
    plan?: string;
    execution_mode?: ExecutionMode;
    constraints?: GoalConstraints;
    request_id?: string;
    workspace_lock_override?: boolean;
  }): Promise<GoalStartResult> {
    return this.deps.bridge.startGoal(input);
  }

  async reviseGoal(input: {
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
    return this.deps.bridge.updateGoal({
      ...input,
      action: 'revise',
    });
  }

  async pauseGoal(sessionId: string): Promise<{
    session_id: string;
    status: BridgeStatus;
    paused: boolean;
    checkpoint_revision: number;
  }> {
    this.deps.adopt(sessionId);
    const agent = this.deps.ctx.agents.get(SessionId(sessionId));
    if (agent !== undefined && agent.status === 'running') {
      agent.cancel({ kind: 'user' });
    }
    const record = this.deps.goalStore.get(sessionId);
    const view = await this.deps.sessions.loadView(sessionId);
    const status = await this.deps.sessions.statusOf(sessionId, view);
    return {
      session_id: sessionId,
      status,
      paused: true,
      checkpoint_revision: record?.revision ?? 1,
    };
  }

  async resumeGoal(
    sessionId: string,
    resumeSteps?: string[],
    requestId?: string,
    workspaceLockOverride?: boolean,
  ): Promise<GoalStartResult> {
    return this.deps.bridge.updateGoal({
      session_id: sessionId,
      action: 'resume',
      resume_steps: resumeSteps,
      request_id: requestId,
      workspace_lock_override: workspaceLockOverride,
    });
  }

  async retryStep(
    sessionId: string,
    stepId: string,
    requestId?: string,
    workspaceLockOverride?: boolean,
  ): Promise<GoalStartResult> {
    this.deps.adopt(sessionId);
    const record = this.deps.goalStore.get(sessionId);
    if (record !== undefined && record.active_blockers) {
      record.active_blockers = record.active_blockers.filter((b) => b.step_id !== stepId);
      this.deps.goalStore.put(record);
    }
    return this.deps.bridge.updateGoal({
      session_id: sessionId,
      action: 'resume',
      resume_steps: [stepId],
      revision_reason: `retry_step_${stepId}`,
      request_id: requestId,
      workspace_lock_override: workspaceLockOverride,
    });
  }

  async rerunStep(
    sessionId: string,
    stepId: string,
    requestId?: string,
    workspaceLockOverride?: boolean,
  ): Promise<GoalStartResult> {
    this.deps.adopt(sessionId);
    const view = await this.deps.sessions.loadView(sessionId);
    const observed = this.observeGoal(sessionId, view, await this.deps.sessions.statusOf(sessionId, view));
    const resolved = resolveStepRefs([stepId], observed.graph.steps);
    const resolvedKinds = new Set(resolved.kinds);
    const cacheKinds = uniqueStrings([
      ...resolved.contents.map((content) => idempotencyKindFor('', content) ?? ''),
      ...resolved.kinds.map((kind) => idempotencyKindFor(kind) ?? kind),
      idempotencyKindFor('', stepId) ?? '',
    ]);
    const record = this.deps.goalStore.get(sessionId);
    if (record !== undefined) {
      record.completed_action_kinds = record.completed_action_kinds.filter((kind) => !resolvedKinds.has(kind));
      if (record.active_blockers) {
        const resolvedIds = new Set([stepId, ...resolved.ids, ...resolved.kinds]);
        record.active_blockers = record.active_blockers.filter((blocker) => !resolvedIds.has(blocker.step_id));
      }
      this.deps.goalStore.put(record);
    }
    for (const kind of cacheKinds) this.deps.bridge.idempotencyManager.invalidateKind(kind);
    return this.deps.bridge.updateGoal({
      session_id: sessionId,
      action: 'revise',
      revision_reason: `rerun_step_${stepId}`,
      request_id: requestId,
      workspace_lock_override: workspaceLockOverride,
    });
  }

  async waitUntilActionRequired(sessionId: string, waitSeconds: number): Promise<GoalWaitResult> {
    this.deps.adopt(sessionId);
    const seconds = Math.min(300, Math.max(1, waitSeconds));
    const started = this.deps.bridge.now();
    const deadline = started + seconds * 1000;
    let view = await this.deps.sessions.loadView(sessionId);
    let status = await this.deps.sessions.statusOf(sessionId, view);

    while (isActiveStatus(status) && this.deps.bridge.now() < deadline) {
      const remaining = deadline - this.deps.bridge.now();
      if (remaining <= 0) break;
      await this.deps.bridge.sleep(Math.min(WAIT_POLL_MS, remaining));
      view = await this.deps.sessions.loadView(sessionId);
      status = await this.deps.sessions.statusOf(sessionId, view);
      if (!isActiveStatus(status)) break;
    }
    return this.goalSnapshot(sessionId, view, status, this.deps.bridge.now() - started, seconds);
  }

  async startGoal(input: {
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
    if (input.goal.trim() === '') throw new BridgeError('EMPTY_GOAL', 'goal must not be empty');

    // 1. Static Preflight Validation
    const preflight = validateGoalPreflight({
      goal: input.goal,
      plan: input.plan,
      constraints: input.constraints,
      mode: input.execution_mode,
    });
    if (!preflight.valid) {
      throw new BridgeError(
        'GOAL_INVALID',
        `Goal contradicts constraints: ${preflight.conflicts.join('; ')}`,
      );
    }

    const fingerprint = fingerprintStart(input);
    if (input.request_id !== undefined && input.request_id !== '') {
      const existing = this.goalRequests.get(input.request_id);
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint) {
          throw new BridgeError(
            'REQUEST_ID_CONFLICT',
            `request_id "${input.request_id}" was already used with different start_goal arguments`,
          );
        }
        this.deps.adopt(existing.sessionId);
        const view = await this.deps.sessions.loadView(existing.sessionId);
        return {
          ...(await this.mapGoalStart(existing.sessionId, view)),
          existing_goal_reused: true,
          revision_unchanged: true,
        };
      }
    }

    let sessionId = input.session_id;
    const resolvedWorkspace = await this.deps.bridge.resolveWorkspace(input.workspace);
    const workspacePath = resolvedWorkspace.path;
    const isReadOnly = input.constraints?.read_only === true;
    const lockOverride = input.workspace_lock_override === true;

    if (sessionId === undefined || sessionId === '') {
      // Check if there is an active session on this workspace with identical Goal
      const activeSessions = this.deps.ctx.agents.list();
      let reusedSessionId: string | undefined;
      for (const agent of activeSessions) {
        const record = this.deps.goalStore.get(agent.id);
        if (record !== undefined && pathsEqual(agent.session.header?.cwd ?? '', workspacePath)) {
          const view = await this.deps.sessions.loadView(agent.id);
          const status = await this.deps.sessions.statusOf(agent.id, view);
          if (!isActiveStatus(status) && !isWaitingStatus(status)) continue;
          if (isGoalSemanticallyEqual(record, input.goal, input.plan, input.execution_mode, input.constraints)) {
            reusedSessionId = agent.id;
            break;
          }
        }
      }

      if (reusedSessionId !== undefined) {
        sessionId = reusedSessionId;
        this.deps.adopt(sessionId);
        const view = await this.deps.sessions.loadView(sessionId);
        return {
          ...(await this.mapGoalStart(sessionId, view)),
          existing_goal_reused: true,
          revision_unchanged: true,
        };
      }

      this.deps.execution.assertMutableWorkspaceAvailable(workspacePath, undefined, lockOverride, isReadOnly);
      const created = await this.deps.bridge.createSession(input.workspace, titleFromGoal(input.goal));
      sessionId = created.session_id;
    } else {
      this.deps.adopt(sessionId);
    }

    const existingRecord = this.deps.goalStore.get(sessionId);
    if (
      input.expected_revision !== undefined
      && existingRecord !== undefined
      && input.expected_revision !== existingRecord.revision
    ) {
      throw new BridgeError(
        'REVISION_CONFLICT',
        `expected_revision mismatch: expected ${input.expected_revision}, but current revision is ${existingRecord.revision}`,
      );
    }

    await this.deps.execution.takeWorkspaceLock(workspacePath, sessionId, lockOverride, isReadOnly);

    // 3. Goal Deduplication on existing session
    if (
      existingRecord !== undefined &&
      isGoalSemanticallyEqual(existingRecord, input.goal, input.plan, input.execution_mode, input.constraints)
    ) {
      if (input.request_id !== undefined && input.request_id !== '') {
        this.goalRequests.set(input.request_id, { sessionId, fingerprint });
      }
      const view = await this.deps.sessions.loadView(sessionId);
      return {
        ...(await this.mapGoalStart(sessionId, view)),
        existing_goal_reused: true,
        revision_unchanged: true,
      };
    }

    const record = this.applyStartOrRevise(sessionId, input);
    await this.deps.bridge.sendMessage(sessionId, this.controlMessage(record, input.goal, input.plan, record.revision === 1 ? 'start' : 'revise'));
    if (input.request_id !== undefined && input.request_id !== '') {
      this.goalRequests.set(input.request_id, { sessionId, fingerprint });
    }
    const view = await this.deps.sessions.loadView(sessionId);
    return this.mapGoalStart(sessionId, view);
  }

  async updateGoal(input: {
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
    const sessionId = input.session_id;
    if (sessionId.trim() === '') throw new BridgeError('SESSION_REQUIRED', 'dsh_update_goal requires session_id');
    const action = input.action ?? 'revise';
    const fingerprint = fingerprintStart({
      workspace: input.workspace ?? '',
      goal: input.goal ?? '',
      plan: input.plan,
      session_id: sessionId,
      execution_mode: input.execution_mode,
      constraints: input.constraints,
      action,
    });
    if (input.request_id !== undefined && input.request_id !== '') {
      const existing = this.goalRequests.get(input.request_id);
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint) {
          throw new BridgeError(
            'REQUEST_ID_CONFLICT',
            `request_id "${input.request_id}" was already used with different update_goal arguments`,
          );
        }
        this.deps.adopt(existing.sessionId);
        const view = await this.deps.sessions.loadView(existing.sessionId);
        return {
          ...(await this.mapGoalStart(existing.sessionId, view)),
          existing_goal_reused: true,
          revision_unchanged: true,
        };
      }
    }
    this.deps.adopt(sessionId);
    await this.deps.sessions.ensureAgent(sessionId);
    const current = this.deps.goalStore.get(sessionId);
    if (action === 'resume' && current === undefined) {
      throw new BridgeError('GOAL_NOT_FOUND', `no supervised goal on session ${sessionId}; resume will not create one`);
    }

    if (input.expected_revision !== undefined && current !== undefined && input.expected_revision !== current.revision) {
      throw new BridgeError(
        'REVISION_CONFLICT',
        `expected_revision mismatch: expected ${input.expected_revision}, but current revision is ${current.revision}`,
      );
    }

    const viewBefore = await this.deps.sessions.loadView(sessionId);
    const workspacePath = viewBefore.header?.cwd ?? '';
    const isReadOnly = (input.constraints?.read_only ?? current?.constraints?.read_only) === true;
    const lockOverride = input.workspace_lock_override === true;
    if (workspacePath !== '') {
      this.deps.execution.assertMutableWorkspaceAvailable(workspacePath, sessionId, lockOverride, isReadOnly);
      await this.deps.execution.takeWorkspaceLock(workspacePath, sessionId, lockOverride, isReadOnly);
    }
    const observed = this.observeGoal(sessionId, viewBefore, await this.deps.sessions.statusOf(sessionId, viewBefore));
    const resolvedDefer = input.defer_steps === undefined
      ? { ids: [] as string[], kinds: [] as ActionKind[] }
      : resolveStepRefs(input.defer_steps, observed.graph.steps);
    const resolvedResume = input.resume_steps === undefined
      ? { ids: action === 'resume' ? [...(current?.deferred_step_ids ?? [])] : [], kinds: [] as ActionKind[] }
      : resolveStepRefs(input.resume_steps, observed.graph.steps);
    const detected = detectDeferredKinds(input.goal ?? current?.goal ?? '', input.plan ?? current?.plan);
    const deferIds = uniqueStrings([
      ...resolvedDefer.ids,
      ...resolvedDefer.kinds,
      ...detected,
      ...(action === 'defer' ? (input.defer_steps ?? []) : []),
    ]);
    const resumeIds = uniqueStrings([...resolvedResume.ids, ...resolvedResume.kinds]);
    let record = current ?? createGoalRecord({
      sessionId,
      goal: input.goal ?? 'continued goal',
      plan: input.plan,
      mode: parseExecutionMode(input.execution_mode),
      constraints: parseConstraints(input.constraints),
      now: this.deps.bridge.now(),
    });
    if (current === undefined) this.deps.goalStore.put(record);
    record = applyRevision(record, {
      ...(input.goal === undefined ? {} : { goal: input.goal }),
      ...(input.plan === undefined ? {} : { plan: input.plan }),
      ...(input.execution_mode === undefined ? {} : { mode: parseExecutionMode(input.execution_mode) }),
      ...(input.constraints === undefined ? {} : { constraints: parseConstraints(input.constraints) }),
      ...(input.expected_revision === undefined ? {} : { expectedRevision: input.expected_revision }),
      ...(deferIds.length === 0 ? {} : { deferredStepIds: deferIds }),
      ...(action === 'resume' ? { resumeStepIds: resumeIds } : {}),
      completedActionKinds: [...successfulKinds(observed.facts)],
      revisionReason: input.revision_reason ?? (
        action === 'resume' ? 'user_resumed_goal' : action === 'defer' ? 'user_deferred_step' : 'user_modified_goal'
      ),
      now: this.deps.bridge.now(),
    }, action === 'resume' ? 'goal_resumed' : 'goal_revised');
    pruneBlockers(record, successfulKinds(observed.facts));
    this.deps.goalStore.put(record);
    const intent = action === 'resume' ? 'resume' : action === 'defer' ? 'defer' : 'revise';
    await this.deps.bridge.sendMessage(sessionId, this.controlMessage(
      record,
      input.goal ?? record.goal,
      input.plan ?? record.plan,
      intent,
      resumeIds,
    ));
    if (input.request_id !== undefined && input.request_id !== '') {
      this.goalRequests.set(input.request_id, { sessionId, fingerprint });
    }
    const view = await this.deps.sessions.loadView(sessionId);
    return this.mapGoalStart(sessionId, view);
  }

  async waitGoal(sessionId: string, waitSeconds?: number): Promise<GoalWaitResult> {
    this.deps.adopt(sessionId);
    const seconds = clampWaitSeconds(waitSeconds);
    const started = this.deps.bridge.now();
    const deadline = started + seconds * 1000;
    let view = await this.deps.sessions.loadView(sessionId);
    let status = await this.deps.sessions.statusOf(sessionId, view);
    while (isActiveStatus(status) && this.deps.bridge.now() < deadline) {
      const remaining = deadline - this.deps.bridge.now();
      if (remaining <= 0) break;
      await this.deps.bridge.sleep(Math.min(WAIT_POLL_MS, remaining));
      view = await this.deps.sessions.loadView(sessionId);
      status = await this.deps.sessions.statusOf(sessionId, view);
    }
    return this.goalSnapshot(sessionId, view, status, this.deps.bridge.now() - started, seconds);
  }

  async stopGoal(sessionId: string): Promise<{
    session_id: string;
    stopped: true;
    already_stopped: boolean;
    status: BridgeStatus;
    cleanup_warning?: string;
  }> {
    this.deps.adopt(sessionId);
    this.deps.bridge.workspaceGuard.releaseLock(sessionId);
    const view = await this.deps.sessions.loadView(sessionId);
    const status = await this.deps.sessions.statusOf(sessionId, view);
    if (isTerminalStatus(status) || status === 'unknown' || (status === 'idle' && view.agent === undefined)) {
      const warning = this.cleanupGoalTemps(sessionId, view);
      return {
        session_id: sessionId,
        stopped: true,
        already_stopped: true,
        status,
        ...(warning === undefined ? {} : { cleanup_warning: warning }),
      };
    }
    if (status === 'idle' && view.agent !== undefined && !isActiveStatus(status)) {
      const warning = this.cleanupGoalTemps(sessionId, view);
      return {
        session_id: sessionId,
        stopped: true,
        already_stopped: true,
        status,
        ...(warning === undefined ? {} : { cleanup_warning: warning }),
      };
    }
    await this.deps.interactions.failClosedWaiting(sessionId);
    const agent = this.deps.ctx.agents.get(SessionId(sessionId));
    if (agent !== undefined) agent.cancel({ kind: 'user' });
    const warning = this.cleanupGoalTemps(sessionId, view);
    this.noteGoalEvent(sessionId, 'goal_cancelled');
    return {
      session_id: sessionId,
      stopped: true,
      already_stopped: false,
      status: 'cancelled',
      ...(warning === undefined ? {} : { cleanup_warning: warning }),
    };
  }

  private applyStartOrRevise(sessionId: string, input: {
    goal: string;
    plan?: string;
    execution_mode?: ExecutionMode;
    constraints?: GoalConstraints;
    expected_revision?: number;
  }): GoalRecord {
    const existing = this.deps.goalStore.get(sessionId);
    const mode = parseExecutionMode(input.execution_mode);
    const constraints = parseConstraints(input.constraints);
    const detected = detectDeferredKinds(input.goal, input.plan);
    if (existing === undefined) {
      const created = createGoalRecord({
        sessionId,
        goal: input.goal,
        plan: input.plan,
        mode,
        constraints,
        now: this.deps.bridge.now(),
        revisionReason: 'goal_created',
      });
      if (detected.length > 0) created.deferred_step_ids = [...new Set(detected)];
      return this.deps.goalStore.put(created);
    }
    return this.deps.goalStore.put(applyRevision(existing, {
      goal: input.goal,
      plan: input.plan,
      mode,
      constraints,
      ...(input.expected_revision === undefined ? {} : { expectedRevision: input.expected_revision }),
      deferredStepIds: detected,
      revisionReason: 'user_modified_goal',
      now: this.deps.bridge.now(),
    }, 'goal_revised'));
  }

  private controlMessage(
    record: GoalRecord,
    goal: string,
    plan: string | undefined,
    intent: 'start' | 'revise' | 'resume' | 'defer',
    resumeSteps?: string[],
  ): string {
    return buildSupervisedGoalContext(record, goal, plan, intent, resumeSteps);
  }

  private async mapGoalStart(sessionId: string, view: LoadedView): Promise<GoalStartResult> {
    const status = await this.deps.sessions.statusOf(sessionId, view);
    this.deps.execution.releaseWorkspaceIfTerminal(sessionId, status);
    const observed = this.observeGoal(sessionId, view, status);
    const record = applyNativeGetGoalResult(this.deps.goalStore.get(sessionId), undefined);
    const currentStep = observed.blocked?.step
      ?? observed.graph.steps.find((step) => step.status === 'in_progress' || step.status === 'ready')?.content
      ?? observed.graph.remaining_runnable_steps[0];
    return mapStartGoal(sessionId, status, DEFAULT_WAIT_SECONDS, {
      ...(record === undefined ? {} : { goal: supervisionGoal(record) }),
      execution: executionView(observed.graph, currentStep),
      ...(record === undefined ? {} : { history: sliceHistory(record.history) }),
    });
  }

  noteGoalEvent(
    sessionId: string,
    type: GoalHistoryEvent['type'],
    extra?: { step_id?: string; metadata?: Record<string, unknown> },
  ): void {
    const record = this.deps.goalStore.get(sessionId);
    if (record === undefined) return;
    this.deps.goalStore.put(appendGoalEvent(record, type, { ...extra, now: this.deps.bridge.now() }));
  }

  private observeGoal(sessionId: string, view: LoadedView, status: BridgeStatus) {
    const facts = foldGoalFacts(view.events);
    this.deps.execution.recordObservedExecutions(sessionId, view, facts);
    let record = this.deps.goalStore.get(sessionId);
    const succeeded = [...successfulKinds(facts)];
    if (record !== undefined && succeeded.some((kind) => !record!.completed_action_kinds.includes(kind))) {
      record = {
        ...record,
        completed_action_kinds: [...new Set([...record.completed_action_kinds, ...succeeded])],
      };
      this.deps.goalStore.put(record);
    }
    const isHeld = status === 'waiting_for_approval' || status === 'waiting_for_user' || status === 'blocked';
    const waitingKinds = isHeld
      ? (() => {
          const kind = inferBlockedKind(facts, status);
          return kind === undefined ? [] : [kind];
        })()
      : [];
    const todos = reconcileTodos({
      ...(facts.todos === undefined ? {} : { todos: facts.todos }),
      facts,
      waitingKinds,
      holdInProgress: isHeld,
    });
    const blockedKind = inferBlockedKind(facts, status);
    const deferredKinds = deferredKindsOf(record?.deferred_step_ids);
    const graph = buildGoalGraph({
      ...(todos === undefined ? {} : { todos }),
      ...(record?.plan === undefined ? {} : { plan: record.plan }),
      facts,
      deferredKinds,
      ...(record === undefined ? {} : { deferredStepIds: record.deferred_step_ids }),
      ...(blockedKind === undefined ? {} : { blockedKind }),
      ...(status === 'waiting_for_user' || status === 'waiting_for_approval' ? { waitingStatus: status } : {}),
    });
    const waiting = this.deps.interactions.waitingFor(sessionId, view.events);
    let blocked = describeBlocked({
      status,
      facts,
      graph,
      approval: waiting.approvals[0],
      question: waiting.questions[0],
    });
    if (record !== undefined) {
      const violation = findPostHocViolation(facts, record.constraints);
      if (violation !== undefined) {
        blocked = {
          step: violation.step,
          reason: 'constraint_rejected',
          resume_condition: `Constraint ${violation.reason} rejected this action. Revise constraints or the goal, then resume.`,
          scope: graph.remaining_runnable_steps.length > 0 ? 'step' : 'goal',
          independent_steps_available: graph.remaining_runnable_steps.length > 0,
        };
      }
    }
    return { facts, todos, graph, blocked, waiting, record };
  }

  goalFields(sessionId: string, view: LoadedView, status: BridgeStatus): {
    todos?: { content: string; status: string }[];
    blocked?: BlockedInfo;
    deferred_steps?: string[];
    blocked_steps?: string[];
    remaining_runnable_steps?: string[];
    goal?: GoalSupervisionView;
    execution?: ExecutionSupervisionView;
    history?: GoalHistoryEvent[];
  } {
    const { todos, graph, blocked, record: observedRecord } = this.observeGoal(sessionId, view, status);
    const record = applyNativeGetGoalResult(observedRecord, undefined);
    const currentStep = blocked?.step
      ?? graph.steps.find((step) => step.status === 'in_progress' || step.status === 'ready')?.content
      ?? graph.remaining_runnable_steps[0];
    return {
      ...(todos === undefined ? {} : { todos }),
      ...(blocked === undefined ? {} : { blocked }),
      ...(graph.deferred_steps.length === 0 ? {} : { deferred_steps: graph.deferred_steps }),
      ...(graph.blocked_steps.length === 0 ? {} : { blocked_steps: graph.blocked_steps }),
      ...(graph.remaining_runnable_steps.length === 0 ? {} : { remaining_runnable_steps: graph.remaining_runnable_steps }),
      ...(record === undefined ? {} : { goal: supervisionGoal(record) }),
      execution: executionView(graph, currentStep),
      ...(record === undefined ? {} : { history: sliceHistory(record.history) }),
    };
  }

  private cleanupGoalTemps(sessionId: string, view: LoadedView): string | undefined {
    const workspace = view.header.cwd;
    if (typeof workspace !== 'string' || workspace === '') return undefined;
    const facts = foldGoalFacts(view.events);
    const record = this.deps.goalStore.get(sessionId);
    const resources = discoverTempResources({
      facts,
      sessionId,
      goalId: record?.goal_id ?? sessionId,
      workspacePath: workspace,
    });
    if (resources.length === 0) return undefined;
    const cleaned = cleanupTempResources(resources, workspace);
    if (cleaned.warnings.length === 0) return undefined;
    return cleaned.warnings.join('; ');
  }

  private async goalSnapshot(
    sessionId: string,
    view: LoadedView,
    status: BridgeStatus,
    waitedMs: number,
    waitSeconds: number,
  ): Promise<GoalWaitResult> {
    const { facts, todos, graph, blocked, waiting, record: observedRecord } = this.observeGoal(sessionId, view, status);
    const record = applyNativeGetGoalResult(observedRecord, undefined);
    const span = lastTurnSpan(view.events);
    const changedFiles = span === undefined ? [] : changedFilesForTurn(view.events, span.turn);
    const errorSummary = span?.reason !== undefined && span.reason.kind === 'error'
      ? `${span.reason.error.code}: ${span.reason.error.message}`
      : undefined;
    const currentStep = blocked?.step
      ?? graph.steps.find((step) => step.status === 'in_progress')?.content
      ?? graph.remaining_runnable_steps[0];
    const approvalIds = waiting.approvals.map((item) => item.approval_id);
    const questionIds = waiting.questions.map((item) => item.question_id);
    const deltaInput = {
      events: view.events,
      facts,
      ...(todos === undefined ? {} : { todos }),
      status,
      changedFiles,
      ...(view.agent === undefined ? {} : { agentStatus: view.agent.status }),
      approvalIds,
      questionIds,
      previous: this.pollCursors.get(sessionId),
      ...(currentStep === undefined ? {} : { currentStep }),
    };
    const progressDelta = computeProgressDelta(deltaInput);
    this.pollCursors.set(sessionId, nextPollCursor(deltaInput));
    const mapped = mapWaitGoal({
      sessionId,
      status,
      waitedMs,
      waitSeconds,
      ...(todos === undefined ? {} : { todos }),
      lastActivity: lastEventTime(view.events),
      ...(span === undefined ? {} : { lastTurn: { turn: span.turn, ...(span.reason === undefined ? {} : { reason: span.reason.kind }) } }),
      changedFiles,
      assistantSummary: span === undefined ? '' : assistantTextForTurn(view.events, span.turn),
      ...(errorSummary === undefined ? {} : { errorSummary }),
      ...(view.agent === undefined ? {} : { agentStatus: view.agent.status }),
      approval: waiting.approvals[0],
      question: waiting.questions[0],
      progressDelta,
      ...(blocked === undefined ? {} : { blocked }),
      deferredSteps: graph.deferred_steps,
      blockedSteps: graph.blocked_steps,
      remainingRunnableSteps: graph.remaining_runnable_steps,
      ...(record === undefined ? {} : { goal: supervisionGoal(record) }),
      execution: executionView(graph, currentStep),
      ...(record === undefined ? {} : { history: sliceHistory(record.history) }),
    });
    if (mapped.terminal && record !== undefined && (status === 'completed' || status === 'cancelled' || status === 'failed')) {
      const already = record.history.some((event) => event.type === 'goal_completed' || event.type === 'goal_cancelled');
      if (!already) {
        this.deps.goalStore.put(appendGoalEvent(record, status === 'cancelled' ? 'goal_cancelled' : 'goal_completed', { now: this.deps.bridge.now() }));
      }
    }
    this.deps.execution.releaseWorkspaceIfTerminal(sessionId, status);
    if (!mapped.terminal) return mapped;
    const warning = this.cleanupGoalTemps(sessionId, view);
    return warning === undefined ? mapped : { ...mapped, cleanup_warning: warning };
  }
}
