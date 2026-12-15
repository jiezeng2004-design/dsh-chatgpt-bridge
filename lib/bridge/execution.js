import { SessionId } from '@deepseek-ai/dsh-session';
import { isTerminalStatus } from '../goal.js';
import { classesForTool } from '../goal-constraints.js';
import { idempotencyKindFor, isVerifiedKind } from '../execution-idempotency.js';
import { BridgeError } from './error.js';
function rememberCappedSet(target, value, cap = 2048) {
    if (target.has(value))
        target.delete(value);
    target.add(value);
    while (target.size > cap) {
        const oldest = target.values().next().value;
        if (oldest === undefined)
            break;
        target.delete(oldest);
    }
}
export function isMutatingTool(toolName, command) {
    const classes = classesForTool(toolName, command);
    return classes.includes('filesystem.write')
        || classes.includes('git.mutate')
        || classes.includes('npm.publish')
        || classes.includes('github.release')
        || classes.includes('external_path.write');
}
/** Workspace ownership, mutation tracking and execution evidence. */
export class BridgeExecution {
    deps;
    workspaceBaselines = new Map();
    recordedMutationCalls = new Set();
    recordedExecutionEvidenceCalls = new Set();
    observedSuccessfulMutationCalls = new Set();
    pendingBaselineRefresh = new Set();
    pendingExecutionFingerprints = new Map();
    constructor(deps) {
        this.deps = deps;
    }
    isLockHolderActive(sessionId) {
        const holderAgent = this.deps.ctx.agents.get(SessionId(sessionId));
        if (holderAgent === undefined)
            return false;
        if (holderAgent.status === 'running')
            return true;
        return holderAgent.inbox.nextTurn.length > 0 || holderAgent.inbox.nextStep.length > 0;
    }
    workspaceLockedError(holder) {
        return new BridgeError('WORKSPACE_LOCKED', `workspace is locked by session ${holder.sessionId} (goal ${holder.goalId}); waiting_for_workspace_lock. Pass workspace_lock_override=true to take over.`, {
            status: 'waiting_for_workspace_lock',
            holder_session_id: holder.sessionId,
            holder_goal_id: holder.goalId,
        });
    }
    assertMutableWorkspaceAvailable(workspacePath, sessionId, override, isReadOnly) {
        if (isReadOnly || override)
            return;
        const existing = this.deps.bridge.workspaceGuard.getLock(workspacePath);
        if (existing === undefined)
            return;
        if (sessionId !== undefined && existing.sessionId === sessionId)
            return;
        if (this.isLockHolderActive(existing.sessionId)) {
            throw this.workspaceLockedError(existing);
        }
    }
    async takeWorkspaceLock(workspacePath, sessionId, override, isReadOnly) {
        if (isReadOnly)
            return;
        const existing = this.deps.bridge.workspaceGuard.getLock(workspacePath);
        const holderActive = existing !== undefined && existing.sessionId !== sessionId
            ? this.isLockHolderActive(existing.sessionId)
            : false;
        const lockRes = this.deps.bridge.workspaceGuard.acquireMutableLock(workspacePath, sessionId, `goal-${sessionId}`, holderActive, override);
        if (!lockRes.success && lockRes.holder !== undefined) {
            throw this.workspaceLockedError(lockRes.holder);
        }
        if (lockRes.warning)
            this.deps.log.warn(lockRes.warning);
        if (!this.workspaceBaselines.has(sessionId)) {
            const baseline = await this.deps.bridge.workspaceGuard.captureBaseline(workspacePath);
            this.workspaceBaselines.set(sessionId, baseline);
        }
    }
    releaseWorkspaceIfTerminal(sessionId, status) {
        if (isTerminalStatus(status))
            this.deps.bridge.workspaceGuard.releaseLock(sessionId);
    }
    skipIdempotentStep(sessionId, toolName, command, workspacePath, snapshot, callId) {
        const kind = idempotencyKindFor(toolName, command);
        if (kind === undefined)
            return undefined;
        const fingerprint = this.deps.bridge.idempotencyManager.computeFingerprint({
            kind,
            command,
            workspacePath,
            headSha: snapshot?.headSha,
            extra: this.executionFingerprintExtra(snapshot),
        });
        const hit = this.deps.bridge.idempotencyManager.check(fingerprint, { sessionId, workspacePath });
        if (hit === null) {
            if (callId !== undefined) {
                this.rememberPendingExecutionFingerprint(`${sessionId}:${callId}`, { kind, fingerprint });
            }
            return undefined;
        }
        this.deps.noteGoalEvent(sessionId, 'step_skipped', {
            step_id: kind,
            metadata: {
                code: hit.code,
                evidence_id: hit.evidenceId,
                command,
                message: hit.message,
            },
        });
        this.deps.log.info(`skipping ${kind} on ${sessionId}: ${hit.code} (${hit.evidenceId})`);
        return { code: hit.code, evidenceId: hit.evidenceId };
    }
    recordObservedExecutions(sessionId, view, facts) {
        const workspacePath = view.header?.cwd ?? this.workspaceBaselines.get(sessionId)?.workspacePath;
        if (workspacePath === undefined || workspacePath === '')
            return;
        this.recordObservedExecutionFacts(sessionId, workspacePath, facts);
    }
    recordObservedExecutionFacts(sessionId, workspacePath, facts) {
        const baseline = this.workspaceBaselines.get(sessionId);
        const goalId = this.deps.goalStore.get(sessionId)?.goal_id ?? `goal-${sessionId}`;
        for (const tool of facts.tools) {
            if (!tool.ok)
                continue;
            const key = `${sessionId}:${tool.callId}`;
            if (isMutatingTool(tool.name, tool.command) && !this.observedSuccessfulMutationCalls.has(key)) {
                this.rememberObservedSuccessfulMutationCall(key);
                this.pendingBaselineRefresh.add(sessionId);
                if (!this.recordedMutationCalls.has(key)) {
                    this.rememberMutationCall(key);
                    this.deps.bridge.workspaceGuard.recordMutation(workspacePath, {
                        sessionId,
                        goalId,
                        stepId: tool.callId,
                        type: idempotencyKindFor(tool.name, tool.command) ?? tool.name,
                        details: tool.command,
                    });
                }
            }
            const kind = idempotencyKindFor(tool.name, tool.command);
            if (kind === undefined)
                continue;
            if (this.recordedExecutionEvidenceCalls.has(key))
                continue;
            this.rememberExecutionEvidenceCall(key);
            const pending = this.pendingExecutionFingerprints.get(key);
            this.pendingExecutionFingerprints.delete(key);
            const fingerprint = pending?.kind === kind
                ? pending.fingerprint
                : this.deps.bridge.idempotencyManager.computeFingerprint({
                    kind,
                    command: tool.command,
                    workspacePath,
                    headSha: baseline?.headSha,
                    extra: this.executionFingerprintExtra(baseline),
                });
            if (this.deps.bridge.idempotencyManager.check(fingerprint, { sessionId, workspacePath }) !== null)
                continue;
            this.deps.bridge.idempotencyManager.recordSuccess(fingerprint, {
                kind,
                status: isVerifiedKind(kind) ? 'passed' : 'applied',
                summary: tool.resultText,
                sessionId,
                workspacePath,
            });
        }
    }
    executionFingerprintExtra(snapshot) {
        return {
            workspace_fingerprint: snapshot?.workspaceFingerprint ?? '',
            node: process.versions.node,
            platform: process.platform,
            arch: process.arch,
        };
    }
    async refreshWorkspaceBaselineIfNeeded(sessionId, workspacePath) {
        if (!this.pendingBaselineRefresh.delete(sessionId))
            return;
        this.workspaceBaselines.set(sessionId, await this.deps.bridge.workspaceGuard.captureBaseline(workspacePath));
    }
    noteMutation(workspacePath, sessionId, toolName, command, callId) {
        const key = `${sessionId}:${callId ?? toolName}:${command ?? ''}`;
        if (this.recordedMutationCalls.has(key))
            return;
        this.rememberMutationCall(key);
        this.deps.bridge.workspaceGuard.recordMutation(workspacePath, {
            sessionId,
            goalId: this.deps.goalStore.get(sessionId)?.goal_id ?? `goal-${sessionId}`,
            stepId: callId,
            type: idempotencyKindFor(toolName, command) ?? toolName,
            details: command,
        });
    }
    rememberMutationCall(key) {
        this.recordedMutationCalls.add(key);
        while (this.recordedMutationCalls.size > 2048) {
            const oldest = this.recordedMutationCalls.values().next().value;
            if (oldest === undefined)
                break;
            this.recordedMutationCalls.delete(oldest);
        }
    }
    rememberExecutionEvidenceCall(key) {
        rememberCappedSet(this.recordedExecutionEvidenceCalls, key);
    }
    rememberObservedSuccessfulMutationCall(key) {
        rememberCappedSet(this.observedSuccessfulMutationCalls, key);
    }
    rememberPendingExecutionFingerprint(key, value) {
        if (this.pendingExecutionFingerprints.has(key))
            this.pendingExecutionFingerprints.delete(key);
        this.pendingExecutionFingerprints.set(key, value);
        while (this.pendingExecutionFingerprints.size > 2048) {
            const oldest = this.pendingExecutionFingerprints.keys().next().value;
            if (oldest === undefined)
                break;
            this.pendingExecutionFingerprints.delete(oldest);
        }
    }
}
