import { randomUUID } from 'node:crypto';
import { redactText } from '../redact.js';
import { openAskUserQuestions, undecidedApprovals } from '../status.js';
import { changedFileCountOf, commandForCall, filePathsForCall, foldGoalFacts, } from '../goal-facts.js';
import { appendGoalEvent } from '../goal-control.js';
import { evaluateConstraint, classesForTool } from '../goal-constraints.js';
import { evaluateApproval } from '../approval-policy.js';
import { idempotencyKindFor } from '../execution-idempotency.js';
import { isPathInsideWorkspace } from '../paths.js';
import { asApiProxy, cancelQuestion, compositionHasWebGateway, respondApproval, respondQuestion, startMuxMirror, } from '../web-gateway.js';
import { BridgeError } from './error.js';
import { isMutatingTool } from './execution.js';
function approvalEvents(session) {
    return session?.snapshotEvents?.() ?? session?.events ?? [];
}
/** Scoped approval and question lifecycle, including the DSH Web mux. */
export class BridgeInteractions {
    deps;
    approvals = new Map();
    questions = new Map();
    questionSeq = 0;
    approvalsEnabled = false;
    questionsEnabled = false;
    started = false;
    apiProxy;
    muxAbort;
    webOwnsApprovals = false;
    constructor(deps) {
        this.deps = deps;
    }
    /** Register the approval answerer and the user-questions provider. */
    start() {
        if (this.started)
            return;
        this.started = true;
        this.apiProxy = asApiProxy(this.deps.ctx.get('apiProxy'));
        // api-proxy starts later than this plugin (more inject deps). If the
        // loader already lists it, do not steal the userQuestions slot.
        const webGatewayPending = this.apiProxy === undefined && compositionHasWebGateway(this.deps.ctx);
        if (this.apiProxy !== undefined || webGatewayPending) {
            // Same process as DSH Web: observe mux, settle through respond(). Do not
            // steal the single userQuestions slot or the approval waterfall.
            this.webOwnsApprovals = true;
            this.approvalsEnabled = true;
            this.questionsEnabled = true;
            const attachMux = (api) => {
                this.apiProxy = api;
                this.muxAbort?.abort();
                this.muxAbort = new AbortController();
                startMuxMirror(api, {
                    onApprovalRequested: (pending) => {
                        this.approvals.set(pending.approvalId, {
                            id: pending.approvalId,
                            sessionId: pending.sessionId,
                            toolName: pending.toolName,
                            callId: pending.callId,
                            reason: pending.reason,
                            muxRpcId: pending.rpcId,
                            resolve: () => { },
                        });
                        this.deps.log.info(`approval ${pending.approvalId} mirrored from Web mux for session ${pending.sessionId}`);
                    },
                    onApprovalResolved: (_sessionId, approvalId) => {
                        this.approvals.delete(approvalId);
                    },
                    onQuestionRequested: (pending) => {
                        this.questions.set(pending.rpcId, {
                            id: pending.rpcId,
                            sessionId: pending.sessionId,
                            questions: pending.questions,
                            muxRpcId: pending.rpcId,
                            resolve: () => { },
                        });
                        this.deps.log.info(`question ${pending.rpcId} mirrored from Web mux for session ${pending.sessionId}`);
                    },
                    onQuestionResolved: (_sessionId, questionRpcId) => {
                        this.questions.delete(questionRpcId);
                    },
                }, this.muxAbort.signal, (message) => this.deps.log.warn(`apiProxy mux mirror ended: ${redactText(message)}`));
            };
            if (this.apiProxy !== undefined) {
                attachMux(this.apiProxy);
            }
            else {
                this.deps.ctx.inject(['apiProxy'], () => {
                    const api = asApiProxy(this.deps.ctx.get('apiProxy'));
                    if (api !== undefined)
                        attachMux(api);
                });
            }
        }
        else {
            // Current hosts expose scoped waterfalls in both Web and headless mode.
            this.webOwnsApprovals = false;
            this.approvalsEnabled = true;
            const userQuestions = this.deps.ctx.get('userQuestions');
            if (userQuestions !== undefined) {
                try {
                    this.deps.ctx.on('user-questions/request', async (request, next) => {
                        if (request.agent !== undefined && !this.deps.managed.has(request.agent.id))
                            return next();
                        if (request.signal?.aborted)
                            return { answers: [] };
                        const id = `question-${++this.questionSeq}`;
                        const sessionId = request.agent?.id;
                        return new Promise((resolve) => {
                            const settle = (answer) => {
                                request.signal?.removeEventListener('abort', abort);
                                this.questions.delete(id);
                                resolve(answer);
                            };
                            const abort = () => settle({ answers: [] });
                            this.questions.set(id, { id, sessionId, questions: request.questions, resolve: settle });
                            request.signal?.addEventListener('abort', abort, { once: true });
                            this.deps.log.info(`question ${id} pending for session ${sessionId ?? '(no agent)'}`);
                        });
                    }, { prepend: true });
                    this.questionsEnabled = true;
                }
                catch (error) {
                    this.deps.log.warn(`userQuestions provider slot already taken by another plugin; questions will flow through it: ${redactText(String(error))}`);
                    this.questionsEnabled = false;
                }
            }
        }
        this.deps.ctx.on('approval/request', (request, next) => this.deps.bridge.decideApproval(request, next), { prepend: true });
        this.deps.ctx.effect(() => () => {
            this.muxAbort?.abort();
            for (const pending of [...this.approvals.values()]) {
                this.approvals.delete(pending.id);
                pending.resolve('cancelled');
            }
            for (const pending of [...this.questions.values()]) {
                this.questions.delete(pending.id);
                pending.resolve({ answers: [] });
            }
        });
    }
    waitingFor(sessionId, events) {
        const seenApprovals = new Set();
        const approvals = [];
        for (const pending of this.approvals.values()) {
            if (pending.sessionId !== sessionId)
                continue;
            seenApprovals.add(pending.id);
            approvals.push({
                approval_id: pending.id,
                session_id: pending.sessionId,
                tool_name: pending.toolName,
                ...(pending.callId === undefined ? {} : { call_id: pending.callId }),
                ...(pending.reason === undefined ? {} : { reason: pending.reason }),
            });
        }
        if (events !== undefined) {
            for (const item of undecidedApprovals(events)) {
                if (seenApprovals.has(item.id))
                    continue;
                approvals.push({
                    approval_id: item.id,
                    session_id: sessionId,
                    tool_name: item.toolName,
                    ...(item.callId === undefined ? {} : { call_id: item.callId }),
                    ...(item.reason === undefined ? {} : { reason: item.reason }),
                });
            }
        }
        const seenQuestions = new Set();
        const questions = [];
        for (const pending of this.questions.values()) {
            if (pending.sessionId !== sessionId)
                continue;
            seenQuestions.add(pending.id);
            questions.push({
                question_id: pending.id,
                ...(pending.sessionId === undefined ? {} : { session_id: pending.sessionId }),
                questions: pending.questions,
            });
        }
        if (events !== undefined) {
            for (const item of openAskUserQuestions(events)) {
                if (seenQuestions.has(item.callId))
                    continue;
                let parsed;
                try {
                    parsed = JSON.parse(item.arguments);
                }
                catch {
                    parsed = undefined;
                }
                questions.push({
                    question_id: item.callId,
                    session_id: sessionId,
                    questions: parsed?.questions ?? [],
                });
            }
        }
        return { approvals, questions };
    }
    async failClosedWaiting(sessionId) {
        for (const pending of [...this.approvals.values()]) {
            if (pending.sessionId !== sessionId)
                continue;
            this.approvals.delete(pending.id);
            let settled = false;
            if (pending.muxRpcId !== undefined && this.apiProxy !== undefined) {
                try {
                    const receipt = await respondApproval(this.apiProxy, pending.muxRpcId, sessionId, pending.id, 'rejected');
                    settled = receipt.accepted;
                }
                catch {
                    settled = false;
                }
            }
            if (!settled)
                pending.resolve('cancelled');
            else
                pending.resolve('rejected');
        }
        for (const pending of [...this.questions.values()]) {
            if (pending.sessionId !== sessionId)
                continue;
            this.questions.delete(pending.id);
            if (pending.muxRpcId !== undefined && this.apiProxy !== undefined) {
                try {
                    await cancelQuestion(this.apiProxy, pending.muxRpcId);
                }
                catch {
                    // local fail-closed below
                }
            }
            pending.resolve({ answers: [] });
        }
    }
    /**
     * Decide a DSH approval/request for a managed session.
     * Idempotent high-cost steps are skipped; L0/L1 may auto-approve;
     * deny/reject always remain reachable even if approve is blocked.
     */
    async decideApproval(request, next) {
        if (!this.deps.managed.has(request.agent.id))
            return next();
        const events = approvalEvents(request.agent.session);
        const command = commandForCall(events, request.callId);
        const workspacePath = request.agent.session?.header?.cwd
            ?? this.deps.execution.workspaceBaselines.get(request.agent.id)?.workspacePath;
        const writeOperation = classesForTool(request.toolName, command).includes('filesystem.write');
        const targetPaths = filePathsForCall(events, request.callId);
        const externalWrite = writeOperation && (workspacePath === undefined
            || targetPaths.length === 0
            || targetPaths.some((path) => !isPathInsideWorkspace(path, workspacePath)));
        const evalDecision = evaluateApproval(request.toolName, command, this.deps.bridge.approvalPolicy, { externalWrite });
        if (workspacePath !== undefined && workspacePath !== '') {
            this.deps.execution.recordObservedExecutionFacts(request.agent.id, workspacePath, foldGoalFacts(events));
            await this.deps.execution.refreshWorkspaceBaselineIfNeeded(request.agent.id, workspacePath);
        }
        const baseline = this.deps.execution.workspaceBaselines.get(request.agent.id);
        const mutatingOperation = isMutatingTool(request.toolName, command);
        const needsCurrentSnapshot = mutatingOperation
            || idempotencyKindFor(request.toolName, command) !== undefined;
        const currentSnapshot = workspacePath !== undefined && workspacePath !== '' && needsCurrentSnapshot
            ? await this.deps.bridge.workspaceGuard.captureBaseline(workspacePath)
            : undefined;
        if (workspacePath && baseline && mutatingOperation) {
            const drift = await this.deps.bridge.workspaceGuard.detectDrift(workspacePath, baseline, request.agent.id, currentSnapshot);
            if (drift.drifted) {
                this.deps.log.warn(`Workspace drift detected on ${request.agent.id}: ${drift.details}`);
                this.deps.noteGoalEvent(request.agent.id, 'constraint_rejected', {
                    metadata: {
                        reason: 'WORKSPACE_DRIFT',
                        details: drift.details,
                        originating_session_id: drift.originatingSessionId,
                    },
                });
                return 'rejected';
            }
        }
        if (workspacePath !== undefined && workspacePath !== '') {
            const skip = this.deps.execution.skipIdempotentStep(request.agent.id, request.toolName, command, workspacePath, currentSnapshot ?? baseline, request.callId);
            if (skip !== undefined)
                return 'rejected';
        }
        // A proven no-op replay is safe to fold before the normal constraint
        // rejection path. New work still goes through constraints and approval.
        if (this.rejectConstraint(request))
            return 'rejected';
        if (evalDecision.decision === 'auto_approve') {
            if (workspacePath && mutatingOperation) {
                this.deps.execution.noteMutation(workspacePath, request.agent.id, request.toolName, command, request.callId);
            }
            this.deps.log.info(`auto-approving L0/L1 tool ${request.toolName} (capability ${evalDecision.capability}) for session ${request.agent.id}`);
            return 'allowed-once';
        }
        if (evalDecision.decision === 'deny') {
            this.deps.log.info(`policy denied tool ${request.toolName} (capability ${evalDecision.capability}) for session ${request.agent.id}: ${evalDecision.reason}`);
            this.deps.noteGoalEvent(request.agent.id, 'constraint_rejected', {
                metadata: {
                    reason: evalDecision.reason,
                    tool: request.toolName,
                    layer: 'bridge_policy',
                    capability: evalDecision.capability,
                },
            });
            return 'rejected';
        }
        if (this.webOwnsApprovals)
            return next();
        const id = `approval-${randomUUID()}`;
        const pending = {
            id,
            sessionId: request.agent.id,
            toolName: request.toolName,
            callId: request.callId,
            reason: request.reason,
            command,
            capability: evalDecision.capability,
            level: evalDecision.level,
            resolve: () => { },
        };
        const decision = new Promise((resolve) => {
            pending.resolve = resolve;
        });
        this.approvals.set(id, pending);
        this.deps.noteGoalEvent(request.agent.id, 'approval_requested', {
            metadata: {
                tool: request.toolName,
                approval_id: id,
                capability: evalDecision.capability,
                level: evalDecision.level,
                command,
                layer: 'user',
            },
        });
        this.deps.log.info(`approval ${id} pending for session ${request.agent.id} (tool ${request.toolName}, level ${evalDecision.level})`);
        request.signal?.addEventListener('abort', () => {
            if (this.approvals.delete(id)) {
                this.deps.log.info(`approval ${id} withdrawn (turn aborted)`);
                pending.resolve('cancelled');
            }
        }, { once: true });
        return decision;
    }
    rejectConstraint(request) {
        const record = this.deps.goalStore.get(request.agent.id);
        if (record === undefined)
            return false;
        const hasRules = Object.keys(record.constraints).length > 0 || record.completed_action_kinds.length > 0;
        if (!hasRules)
            return false;
        const events = approvalEvents(request.agent.session);
        const command = commandForCall(events, request.callId);
        const changed = changedFileCountOf(events);
        const decision = evaluateConstraint({
            constraints: record.constraints,
            completedKinds: record.completed_action_kinds,
            changedFileCount: changed,
            toolName: request.toolName,
            command,
        });
        if (decision.allow)
            return false;
        this.deps.goalStore.put(appendGoalEvent(record, 'constraint_rejected', {
            now: this.deps.bridge.now(),
            ...(decision.kind === undefined ? {} : { step_id: decision.kind }),
            metadata: {
                reason: decision.reason,
                tool: request.toolName,
                ...(decision.action_class === undefined ? {} : { action_class: decision.action_class }),
            },
        }));
        this.deps.log.info(`constraint rejected ${request.toolName} on ${request.agent.id}: ${decision.reason}`);
        return true;
    }
    async answerQuestion(questionId, sessionId, answer) {
        const pending = [...this.questions.values()].find((item) => item.id === questionId && (sessionId === undefined || item.sessionId === sessionId));
        if (pending === undefined) {
            throw new BridgeError('QUESTION_NOT_FOUND', `no pending question ${questionId}`);
        }
        const question = pending.questions[0];
        const labels = new Set(question?.options?.map((option) => option.label) ?? []);
        if (answer.selected.some((label) => !labels.has(label))) {
            throw new BridgeError('INVALID_ANSWER', `selected option(s) are not offered by question ${questionId}`);
        }
        if (question?.multiSelect !== true && answer.selected.length > 1) {
            throw new BridgeError('INVALID_ANSWER', `question ${questionId} is single-select`);
        }
        this.questions.delete(questionId);
        const resolved = {
            answers: [
                {
                    id: pending.questions[0]?.id ?? questionId,
                    selected: answer.selected,
                    ...(answer.custom === undefined ? {} : { custom: answer.custom }),
                },
            ],
        };
        if (pending.muxRpcId !== undefined && this.apiProxy !== undefined && pending.sessionId !== undefined) {
            const receipt = await respondQuestion(this.apiProxy, pending.muxRpcId, pending.sessionId, resolved);
            if (!receipt.accepted) {
                throw new BridgeError('QUESTION_NOT_FOUND', `Web gateway rejected answer for ${questionId}: ${receipt.reason ?? 'not-pending'}`);
            }
        }
        else {
            pending.resolve(resolved);
        }
        this.deps.log.info(`question ${questionId} answered`);
        if (pending.sessionId !== undefined) {
            this.deps.noteGoalEvent(pending.sessionId, 'question_answered', { metadata: { question_id: questionId } });
        }
        return { answered: true };
    }
    async approve(sessionId, approvalId, decision) {
        const pending = this.approvals.get(approvalId);
        if (pending === undefined) {
            throw new BridgeError('APPROVAL_NOT_FOUND', `no pending approval ${approvalId}`);
        }
        if (pending.sessionId !== sessionId) {
            throw new BridgeError('APPROVAL_SESSION_MISMATCH', `approval ${approvalId} belongs to session ${pending.sessionId}`);
        }
        const outcome = decision === 'approve' ? 'allowed-once' : 'rejected';
        if (pending.muxRpcId !== undefined && this.apiProxy !== undefined) {
            const receipt = await respondApproval(this.apiProxy, pending.muxRpcId, sessionId, approvalId, outcome);
            if (!receipt.accepted) {
                if (decision === 'approve') {
                    throw new BridgeError('APPROVAL_UNREACHABLE', `approve is blocked by the platform security layer for ${approvalId}: ${receipt.reason ?? 'not-pending'}. reject or dsh_stop_goal remains reachable.`, {
                        layer: 'platform',
                        reject_reachable: true,
                        cancel_reachable: true,
                        approval_id: approvalId,
                    });
                }
                this.approvals.delete(approvalId);
                pending.resolve('rejected');
                this.deps.noteGoalEvent(sessionId, 'approval_resolved', {
                    metadata: { approval_id: approvalId, decision: 'reject', layer: 'platform', fail_closed: true },
                });
                this.deps.log.info(`approval ${approvalId} fail-closed rejected after platform blocked mux respond`);
                return {
                    approval_id: approvalId,
                    session_id: sessionId,
                    decision: 'reject',
                    outcome: 'rejected',
                    layer: 'platform',
                    fail_closed: true,
                };
            }
        }
        else {
            pending.resolve(outcome);
        }
        this.approvals.delete(approvalId);
        if (decision === 'approve') {
            const workspacePath = this.deps.execution.workspaceBaselines.get(sessionId)?.workspacePath;
            if (workspacePath && isMutatingTool(pending.toolName, pending.command)) {
                this.deps.execution.noteMutation(workspacePath, sessionId, pending.toolName, pending.command, pending.callId);
            }
        }
        this.deps.log.info(`approval ${approvalId} decided: ${decision}`);
        this.deps.noteGoalEvent(sessionId, 'approval_resolved', {
            metadata: { approval_id: approvalId, decision, layer: 'user' },
        });
        return { approval_id: approvalId, session_id: sessionId, decision, outcome, layer: 'user' };
    }
}
