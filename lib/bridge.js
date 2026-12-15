import { GoalControlStore, fileStoreIo, goalControlDir, } from './goal-control.js';
import { DEFAULT_APPROVAL_POLICY } from './approval-policy.js';
import { WorkspaceConcurrencyGuard } from './workspace-guard.js';
import { ExecutionIdempotencyManager } from './execution-idempotency.js';
import { BridgeSessions } from './bridge/sessions.js';
import { BridgeGoals } from './bridge/goals.js';
import { BridgeInteractions } from './bridge/interactions.js';
import { BridgeExecution } from './bridge/execution.js';
import { BridgeDiagnostics } from './bridge/diagnostics.js';
export { normalizePath } from './paths.js';
export { BridgeError } from './bridge/error.js';
export { dshVersion } from './bridge/diagnostics.js';
/** The bridge service. One instance per plugin activation. */
export class Bridge {
    sessions;
    goals;
    interactions;
    execution;
    diagnostics;
    /** Sessions created through this bridge (approval answering scope). */
    managed = new Set();
    goalStore;
    workspaceGuard = new WorkspaceConcurrencyGuard();
    idempotencyManager = new ExecutionIdempotencyManager();
    approvalPolicy = DEFAULT_APPROVAL_POLICY;
    /** Test hooks for bounded wait loops. */
    now = () => Date.now();
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    constructor(ctx, cfg, log) {
        if (cfg.approvalPolicy) {
            this.approvalPolicy = { ...DEFAULT_APPROVAL_POLICY, ...cfg.approvalPolicy };
        }
        const home = typeof cfg.dshHome === 'string' && cfg.dshHome !== '' ? cfg.dshHome : undefined;
        this.goalStore = new GoalControlStore(home === undefined ? undefined : fileStoreIo(goalControlDir(home)));
        const adopt = (sessionId) => this.adopt(sessionId);
        // Goal observation uses session and interaction state, and both report
        // back into goal history. These callbacks run only after construction.
        const noteGoalEvent = (...args) => this.goals.noteGoalEvent(...args);
        const goalFields = (...args) => this.goals.goalFields(...args);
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
    get approvals() { return this.interactions.approvals; }
    get questions() { return this.interactions.questions; }
    get apiProxy() { return this.interactions.apiProxy; }
    set apiProxy(value) { this.interactions.apiProxy = value; }
    /** Register the approval answerer and the user-questions provider. */
    start() {
        this.interactions.start();
    }
    adopt(sessionId) {
        this.managed.add(sessionId);
    }
    /** Count of bridge-created sessions still live. */
    managedCount() {
        return this.managed.size;
    }
    agentOptions() {
        return this.sessions.agentOptions();
    }
    /** Compose the preset+selection setup used at agent creation/resume. */
    composeSetupFor(presetId) {
        return this.sessions.composeSetupFor(presetId);
    }
    /** Resolve a live agent, resuming the persisted session when needed. */
    ensureAgent(sessionId) {
        return this.sessions.ensureAgent(sessionId);
    }
    listWorkspaces() {
        return this.sessions.listWorkspaces();
    }
    /**
     * Resolve a workspace reference (id, canonical path, or title) against the
     * REGISTERED workspace set only. Never auto-registers and never opens an
     * arbitrary path: an unregistered path is rejected.
     */
    resolveWorkspace(input) {
        return this.sessions.resolveWorkspace(input);
    }
    health() {
        return this.diagnostics.health();
    }
    createSession(workspaceInput, title, initialMessage) {
        return this.sessions.createSession(workspaceInput, title, initialMessage);
    }
    sendMessage(sessionId, message) {
        return this.sessions.sendMessage(sessionId, message);
    }
    cancelTask(sessionId) {
        return this.sessions.cancelTask(sessionId);
    }
    getSession(sessionId, maxItems, maxChars) {
        return this.sessions.getSession(sessionId, maxItems, maxChars);
    }
    listSessions(options) {
        return this.sessions.listSessions(options);
    }
    getResult(sessionId, maxChars) {
        return this.sessions.getResult(sessionId, maxChars);
    }
    getTaskStatus(sessionId) {
        return this.sessions.getTaskStatus(sessionId);
    }
    createGoal(input) {
        return this.goals.createGoal(input);
    }
    reviseGoal(input) {
        return this.goals.reviseGoal(input);
    }
    pauseGoal(sessionId) {
        return this.goals.pauseGoal(sessionId);
    }
    resumeGoal(sessionId, resumeSteps, requestId, workspaceLockOverride) {
        return this.goals.resumeGoal(sessionId, resumeSteps, requestId, workspaceLockOverride);
    }
    retryStep(sessionId, stepId, requestId, workspaceLockOverride) {
        return this.goals.retryStep(sessionId, stepId, requestId, workspaceLockOverride);
    }
    rerunStep(sessionId, stepId, requestId, workspaceLockOverride) {
        return this.goals.rerunStep(sessionId, stepId, requestId, workspaceLockOverride);
    }
    waitUntilActionRequired(sessionId, waitSeconds = 120) {
        return this.goals.waitUntilActionRequired(sessionId, waitSeconds);
    }
    getStructuredResult(sessionId) {
        return this.diagnostics.getStructuredResult(sessionId);
    }
    getCredentialStatus() {
        return this.diagnostics.getCredentialStatus();
    }
    startGoal(input) {
        return this.goals.startGoal(input);
    }
    updateGoal(input) {
        return this.goals.updateGoal(input);
    }
    waitGoal(sessionId, waitSeconds) {
        return this.goals.waitGoal(sessionId, waitSeconds);
    }
    stopGoal(sessionId) {
        return this.goals.stopGoal(sessionId);
    }
    /**
     * Decide a DSH approval/request for a managed session.
     * Idempotent high-cost steps are skipped; L0/L1 may auto-approve;
     * deny/reject always remain reachable even if approve is blocked.
     */
    decideApproval(request, next = () => Promise.resolve('rejected')) {
        return this.interactions.decideApproval(request, next);
    }
    answerQuestion(questionId, sessionId, answer) {
        return this.interactions.answerQuestion(questionId, sessionId, answer);
    }
    approve(sessionId, approvalId, decision) {
        return this.interactions.approve(sessionId, approvalId, decision);
    }
    listManaged() {
        return [...this.managed];
    }
}
