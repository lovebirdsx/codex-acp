import type {ServerNotification} from "./app-server";
import type {ACPSessionConnection} from "./ACPSessionConnection";
import type {TerminalState} from "./async-tasks/CodexBackgroundTerminalTasks";
import {logger} from "./Logger";
import {isChildRunEndNotification} from "./subagents/ChildTranscript";

export const BACKGROUND_ACTIVITY_GRACE_MS = 5_000;
export const BACKGROUND_ACTIVITY_POLL_MS = 5_000;
const SEND_RETRY_INTERVAL_MS = 1_000;
const MAX_SEND_RETRIES = 3;

export type BackgroundActivityOptions = {
    enabled?: boolean;
    graceMs?: number;
    pollMs?: number;
};

type Snapshot = {
    backgroundTasks: number;
    autonomousTurn: boolean;
};

/*
 * Fork addition: the liveness snapshot the editor reads after its prompt RPC
 * returned. Codex keeps running background terminals, goal continuations and
 * sub-agents after `turn/completed`, but ACP has no session-level signal for
 * that, so the editor shows the session as stopped. This reporter owns the
 * state that cannot be derived from a single event:
 *
 * - a client prompt clears the autonomous latch; a turn that completes without
 *   one leaves it set until a bounded grace expires;
 * - a finished background task arms the latch, because Codex may start a
 *   follow-up turn to consume its output;
 * - a background terminal exits without an event, so the reporter reconciles
 *   the terminal list while one is alive.
 */
export class BackgroundActivity {
    private readonly enabled: boolean;
    private readonly graceMs: number;
    private readonly pollMs: number;
    private clientPrompts = 0;
    private autonomousPrompts = 0;
    private autonomousLatched = false;
    private autonomousTurnId: string | null = null;
    private liveRootTurnId: string | null = null;
    private readonly liveChildren = new Set<string>();
    // A finished run keeps streaming its tail after turn/completed, and no
    // second run end follows. Remember the thread so the tail is not counted.
    private readonly endedChildren = new Set<string>();
    private lastSent: Snapshot = {backgroundTasks: 0, autonomousTurn: false};
    private forceNext = false;
    private graceTimer: ReturnType<typeof setTimeout> | null = null;
    private pollTimer: ReturnType<typeof setInterval> | null = null;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private retries = 0;
    private flushChain: Promise<void> = Promise.resolve();
    private disposed = false;

    constructor(
        private readonly session: ACPSessionConnection,
        private readonly liveTerminalTasks: () => number,
        private readonly reconcileTerminals: () => Promise<void>,
        options: BackgroundActivityOptions = {},
    ) {
        this.enabled = options.enabled ?? true;
        this.graceMs = options.graceMs ?? BACKGROUND_ACTIVITY_GRACE_MS;
        this.pollMs = options.pollMs ?? BACKGROUND_ACTIVITY_POLL_MS;
    }

    promptStarted(autonomous: boolean): void {
        if (!this.enabled || this.disposed) return;
        if (autonomous) {
            this.autonomousPrompts += 1;
            this.autonomousLatched = true;
            this.cancelGrace();
        } else {
            this.clientPrompts += 1;
            // A new client prompt starts a new client-owned epoch. The old
            // autonomous turn, if any, is still tracked by liveRootTurnId.
            this.autonomousLatched = false;
            this.autonomousTurnId = null;
            this.cancelGrace();
        }
        void this.refresh();
    }

    promptFinished(autonomous: boolean, promptTurnId: string | null): void {
        if (!this.enabled || this.disposed) return;
        if (autonomous) {
            this.autonomousPrompts = Math.max(0, this.autonomousPrompts - 1);
            const liveTurnId = this.liveRootTurnId;
            if (liveTurnId !== null
                && (liveTurnId === promptTurnId || liveTurnId === this.autonomousTurnId)) {
                this.autonomousLatched = true;
                this.autonomousTurnId = liveTurnId;
                this.cancelGrace();
            } else if (this.clientPrompts === 0) {
                this.armGraceIfNoTurn();
            }
        } else {
            this.clientPrompts = Math.max(0, this.clientPrompts - 1);
            // The prompt RPC can return while its turn is still running (for
            // example while a plan is waiting for approval). Keep the session
            // alive until the matching turn/completed arrives.
            if (this.liveRootTurnId !== null && this.clientPrompts === 0) {
                this.autonomousLatched = true;
                this.autonomousTurnId = this.liveRootTurnId;
                this.cancelGrace();
            }
        }
        void this.refresh();
    }

    observeRootEvent(event: ServerNotification): void {
        if (!this.enabled || this.disposed) return;
        if (event.method !== "turn/started" && event.method !== "turn/completed") return;
        if (event.params.threadId !== this.session.sessionId) return;
        if (event.method === "turn/started") {
            this.noteRootTurnStarted(event.params.turn.id);
        } else {
            this.observeRootTurnCompleted(event.params.turn.id);
        }
    }

    observeChildEvent(event: ServerNotification): void {
        if (!this.enabled || this.disposed) return;
        const threadId = notificationThreadId(event);
        if (threadId === null || threadId === this.session.sessionId) return;
        if (isChildRunEndNotification(event)) {
            this.endedChildren.add(threadId);
            if (!this.liveChildren.delete(threadId)) return;
            this.wake();
        } else {
            if (this.endedChildren.has(threadId)) {
                // Only the start of a new item marks a resumed run. Every other
                // event of an ended thread is the tail of the run that just
                // finished.
                if (event.method !== "item/started") return;
                this.endedChildren.delete(threadId);
            }
            this.liveChildren.add(threadId);
            this.wake();
        }
        void this.refresh();
    }

    onTasksChanged(ended: TerminalState | undefined, wake: boolean): void {
        if (!this.enabled || this.disposed) return;
        if (ended !== undefined && wake) {
            this.wake();
        }
        void this.refresh();
    }

    noteAutonomousTurnStarted(turnId: string): void {
        if (!this.enabled || this.disposed || this.clientPrompts > 0) return;
        this.liveRootTurnId = turnId;
        this.autonomousLatched = true;
        this.autonomousTurnId = turnId;
        this.cancelGrace();
        void this.refresh();
    }

    observeRootTurnCompleted(turnId: string): void {
        if (!this.enabled || this.disposed) return;
        if (this.liveRootTurnId === turnId) {
            this.liveRootTurnId = null;
        }
        if (this.autonomousTurnId === turnId) {
            this.armGrace();
            return;
        }
        if (this.autonomousLatched && this.liveRootTurnId === null) {
            this.armGrace();
        }
    }

    refresh(options: {force?: boolean} = {}): Promise<void> {
        if (!this.enabled || this.disposed) return Promise.resolve();
        if (options.force === true) {
            this.forceNext = true;
        }
        this.syncPoll();
        const run = this.flushChain.then(() => this.send());
        this.flushChain = run.catch(() => undefined);
        return run;
    }

    reset(): void {
        this.cancelGrace();
        this.clearPoll();
        this.cancelRetry();
        this.clientPrompts = 0;
        this.autonomousPrompts = 0;
        this.autonomousLatched = false;
        this.autonomousTurnId = null;
        this.liveRootTurnId = null;
        this.liveChildren.clear();
        this.endedChildren.clear();
        this.forceNext = false;
        this.retries = 0;
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.cancelGrace();
        this.clearPoll();
        this.cancelRetry();
        this.liveChildren.clear();
        this.endedChildren.clear();
    }

    private noteRootTurnStarted(turnId: string): void {
        this.liveRootTurnId = turnId;
        this.cancelGrace();
        if (this.clientPrompts > 0) return;
        this.autonomousLatched = true;
        this.autonomousTurnId = turnId;
    }

    private wake(): void {
        if (this.clientPrompts > 0) return;
        this.autonomousLatched = true;
        this.autonomousTurnId = this.liveRootTurnId;
        if (this.liveRootTurnId !== null || this.liveChildren.size > 0) {
            // A live turn or child bounds the latch: its completion arms the
            // grace timer.
            this.cancelGrace();
        } else {
            // Nothing will complete: bound the latch so a wake that never gets
            // a follow-up (a background task the model ignores) returns to idle.
            this.armGrace();
        }
    }

    private armGraceIfNoTurn(): void {
        if (this.liveRootTurnId === null) {
            this.armGrace();
        }
    }

    private armGrace(): void {
        if (this.disposed) return;
        this.cancelGrace();
        this.graceTimer = setTimeout(() => {
            this.graceTimer = null;
            if (this.disposed) return;
            if (this.clientPrompts > 0
                || this.autonomousPrompts > 0
                || this.liveRootTurnId !== null
                || this.liveChildren.size > 0) {
                return;
            }
            this.autonomousLatched = false;
            this.autonomousTurnId = null;
            void this.refresh();
        }, this.graceMs);
        this.graceTimer.unref();
    }

    private cancelGrace(): void {
        if (this.graceTimer !== null) {
            clearTimeout(this.graceTimer);
            this.graceTimer = null;
        }
    }

    private syncPoll(): void {
        if (this.disposed || this.liveTerminalTasks() <= 0) {
            this.clearPoll();
            return;
        }
        if (this.pollTimer !== null) return;
        this.pollTimer = setInterval(() => {
            void Promise.resolve()
                .then(() => this.reconcileTerminals())
                .catch(error => logger.error("Failed to reconcile background terminals", error))
                .finally(() => {
                    if (!this.disposed) {
                        void this.refresh();
                    }
                });
        }, this.pollMs);
        this.pollTimer.unref();
    }

    private clearPoll(): void {
        if (this.pollTimer !== null) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    }

    private scheduleRetry(): void {
        if (this.disposed || this.retryTimer !== null || this.retries >= MAX_SEND_RETRIES) return;
        this.retries += 1;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            void this.refresh();
        }, SEND_RETRY_INTERVAL_MS);
        this.retryTimer.unref();
    }

    private cancelRetry(): void {
        if (this.retryTimer !== null) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
    }

    private snapshot(): Snapshot {
        const terminals = this.liveTerminalTasks();
        return {
            backgroundTasks: sanitizeCount(terminals) + this.liveChildren.size,
            autonomousTurn: this.autonomousLatched || this.autonomousPrompts > 0,
        };
    }

    private async send(): Promise<void> {
        if (!this.enabled || this.disposed) return;
        const snapshot = this.snapshot();
        const force = this.forceNext;
        if (!force && sameSnapshot(this.lastSent, snapshot)) {
            this.syncPoll();
            return;
        }
        try {
            await this.session.backgroundActivity(snapshot);
            this.lastSent = snapshot;
            this.forceNext = false;
            this.retries = 0;
            this.cancelRetry();
        } catch (error) {
            // The baseline stays at the last successful snapshot so the next
            // event, poll, or retry sends the current value again.
            logger.error("Failed to send background activity notification", error);
            this.scheduleRetry();
        }
        this.syncPoll();
    }
}

function notificationThreadId(event: ServerNotification): string | null {
    const threadId = (event.params as {threadId?: unknown}).threadId;
    return typeof threadId === "string" ? threadId : null;
}

function sanitizeCount(value: number): number {
    return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
    return a.backgroundTasks === b.backgroundTasks && a.autonomousTurn === b.autonomousTurn;
}
