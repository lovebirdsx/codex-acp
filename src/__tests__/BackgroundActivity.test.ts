import {afterEach, describe, expect, it, vi} from "vitest";
import type {ServerNotification} from "../app-server";
import {
    ACPSessionConnection,
    BACKGROUND_ACTIVITY_METHOD,
    type AcpClientConnection,
} from "../ACPSessionConnection";
import {BackgroundActivity} from "../BackgroundActivity";

type ActivityParams = {
    sessionId: string;
    backgroundTasks: number;
    autonomousTurn: boolean;
};

type Sent = {
    method: string;
    params: ActivityParams;
};

function harness(options: {enabled?: boolean; graceMs?: number; pollMs?: number} = {}) {
    const sent: Sent[] = [];
    let terminals = 0;
    let failNext = false;
    const notify = vi.fn(async (method: string, params: unknown) => {
        if (failNext) {
            failNext = false;
            throw new Error("client disconnected");
        }
        sent.push({method, params: params as ActivityParams});
    });
    const reconcile = vi.fn(async () => {});
    const session = new ACPSessionConnection(
        {notify, request: vi.fn()} as unknown as AcpClientConnection,
        "session-1",
    );
    const reporter = new BackgroundActivity(session, () => terminals, reconcile, {
        enabled: options.enabled ?? true,
        graceMs: options.graceMs ?? 60_000,
        pollMs: options.pollMs ?? 60_000,
    });
    return {
        reporter,
        sent,
        notify,
        reconcile,
        setTerminals(count: number): void {
            terminals = count;
        },
        failNextSend(): void {
            failNext = true;
        },
        activities(): ActivityParams[] {
            return sent
                .filter(event => event.method === BACKGROUND_ACTIVITY_METHOD)
                .map(event => event.params);
        },
    };
}

function turnStarted(turnId: string): ServerNotification {
    return {
        method: "turn/started",
        params: {
            threadId: "session-1",
            turn: {
                id: turnId,
                items: [],
                itemsView: "notLoaded",
                status: "inProgress",
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
            },
        },
    } as unknown as ServerNotification;
}

function turnCompleted(turnId: string): ServerNotification {
    return {
        method: "turn/completed",
        params: {
            threadId: "session-1",
            turn: {
                id: turnId,
                items: [],
                itemsView: "notLoaded",
                status: "completed",
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
            },
        },
    } as unknown as ServerNotification;
}

function childItemStarted(threadId = "child-1"): ServerNotification {
    return {
        method: "item/started",
        params: {
            threadId,
            turnId: "child-turn",
            startedAtMs: 0,
            item: {type: "reasoning", id: "child-reasoning", summary: [], content: []},
        },
    } as unknown as ServerNotification;
}

function childTurnCompleted(threadId = "child-1"): ServerNotification {
    return {
        method: "turn/completed",
        params: {
            threadId,
            turn: {
                id: "child-turn",
                items: [],
                itemsView: "notLoaded",
                status: "completed",
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
            },
        },
    } as unknown as ServerNotification;
}

function childOutputDelta(threadId = "child-1"): ServerNotification {
    return {
        method: "item/commandExecution/outputDelta",
        params: {threadId, itemId: "child-command", delta: "late output"},
    } as unknown as ServerNotification;
}

function childMessageDelta(threadId = "child-1"): ServerNotification {
    return {
        method: "item/agentMessage/delta",
        params: {threadId, itemId: "child-message", delta: "late text"},
    } as unknown as ServerNotification;
}

function childItemCompleted(threadId = "child-1"): ServerNotification {
    return {
        method: "item/completed",
        params: {
            threadId,
            turnId: "child-turn",
            startedAtMs: 0,
            completedAtMs: 1,
            item: {type: "reasoning", id: "child-reasoning", summary: [], content: []},
        },
    } as unknown as ServerNotification;
}

afterEach(() => {
    vi.useRealTimers();
});

describe("BackgroundActivity", () => {
    it("sends the snapshot as a fork extension notification", async () => {
        const harnessed = harness();
        harnessed.setTerminals(2);

        await harnessed.reporter.refresh({force: true});

        expect(harnessed.notify).toHaveBeenCalledWith(BACKGROUND_ACTIVITY_METHOD, {
            sessionId: "session-1",
            backgroundTasks: 2,
            autonomousTurn: false,
        });
    });

    it("skips a snapshot that has not changed since the last successful send", async () => {
        const harnessed = harness();
        await harnessed.reporter.refresh({force: true});
        expect(harnessed.activities()).toHaveLength(1);

        await harnessed.reporter.refresh();
        expect(harnessed.activities()).toHaveLength(1);

        harnessed.setTerminals(1);
        await harnessed.reporter.refresh();
        expect(harnessed.activities().at(-1)).toEqual({
            sessionId: "session-1",
            backgroundTasks: 1,
            autonomousTurn: false,
        });
    });

    it("re-sends the same snapshot when a force refresh is requested", async () => {
        const harnessed = harness();
        await harnessed.reporter.refresh({force: true});
        await harnessed.reporter.refresh({force: true});

        expect(harnessed.activities()).toHaveLength(2);
    });

    it("keeps the dedup baseline after a failed send and retries once", async () => {
        vi.useFakeTimers();
        const harnessed = harness();
        harnessed.setTerminals(1);
        harnessed.failNextSend();

        await harnessed.reporter.refresh();
        expect(harnessed.notify).toHaveBeenCalledTimes(1);
        expect(harnessed.activities()).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(1_000);

        expect(harnessed.notify).toHaveBeenCalledTimes(2);
        expect(harnessed.activities()).toEqual([{
            sessionId: "session-1",
            backgroundTasks: 1,
            autonomousTurn: false,
        }]);
    });

    it("does not report an autonomous turn while a client prompt is in flight", async () => {
        const harnessed = harness();
        harnessed.reporter.promptStarted(false);
        harnessed.reporter.onTasksChanged("completed", true);
        await harnessed.reporter.refresh();
        expect(harnessed.activities()).toHaveLength(0);

        harnessed.reporter.promptFinished(false, null);
        harnessed.reporter.onTasksChanged("completed", true);
        await harnessed.reporter.refresh();

        expect(harnessed.activities().at(-1)).toEqual({
            sessionId: "session-1",
            backgroundTasks: 0,
            autonomousTurn: true,
        });
        harnessed.reporter.dispose();
    });

    it("clears the autonomous latch after the grace period", async () => {
        vi.useFakeTimers();
        const harnessed = harness({graceMs: 5});
        harnessed.reporter.noteAutonomousTurnStarted("turn-1");
        await harnessed.reporter.refresh();
        expect(harnessed.activities().at(-1)).toMatchObject({autonomousTurn: true});

        harnessed.reporter.observeRootTurnCompleted("turn-1");
        await vi.advanceTimersByTimeAsync(4);
        expect(harnessed.activities().at(-1)).toMatchObject({autonomousTurn: true});

        await vi.advanceTimersByTimeAsync(1);
        expect(harnessed.activities().at(-1)).toMatchObject({autonomousTurn: false});
    });

    it("keeps the latch when a new turn starts during the grace period", async () => {
        vi.useFakeTimers();
        const harnessed = harness({graceMs: 5});
        harnessed.reporter.noteAutonomousTurnStarted("turn-1");
        harnessed.reporter.observeRootTurnCompleted("turn-1");
        harnessed.reporter.observeRootEvent(turnStarted("turn-2"));

        await vi.advanceTimersByTimeAsync(10);
        expect(harnessed.activities().every(activity => activity.autonomousTurn)).toBe(true);

        harnessed.reporter.observeRootEvent(turnCompleted("turn-2"));
        await vi.advanceTimersByTimeAsync(5);
        expect(harnessed.activities().at(-1)).toMatchObject({autonomousTurn: false});
    });

    it("does not clear a newer autonomous turn on a late completion", async () => {
        vi.useFakeTimers();
        const harnessed = harness({graceMs: 5});
        harnessed.reporter.noteAutonomousTurnStarted("turn-1");
        harnessed.reporter.observeRootTurnCompleted("turn-1");
        harnessed.reporter.observeRootEvent(turnStarted("turn-2"));
        harnessed.reporter.observeRootTurnCompleted("turn-1");

        await vi.advanceTimersByTimeAsync(10);
        expect(harnessed.activities().every(activity => activity.autonomousTurn)).toBe(true);
    });

    it("counts live child threads until their run ends", async () => {
        vi.useFakeTimers();
        const harnessed = harness({graceMs: 5});
        harnessed.reporter.observeChildEvent(childItemStarted());
        await harnessed.reporter.refresh();
        expect(harnessed.activities().at(-1)).toEqual({
            sessionId: "session-1",
            backgroundTasks: 1,
            autonomousTurn: true,
        });

        harnessed.reporter.observeChildEvent(childTurnCompleted());
        await harnessed.reporter.refresh();
        expect(harnessed.activities().at(-1)).toMatchObject({
            backgroundTasks: 0,
            autonomousTurn: true,
        });

        await vi.advanceTimersByTimeAsync(5);
        expect(harnessed.activities().at(-1)).toMatchObject({
            backgroundTasks: 0,
            autonomousTurn: false,
        });
    });

    it("ignores the late output of a child run that already ended", async () => {
        vi.useFakeTimers();
        const harnessed = harness({graceMs: 5});
        harnessed.reporter.observeChildEvent(childItemStarted());
        harnessed.reporter.observeChildEvent(childTurnCompleted());
        await harnessed.reporter.refresh();
        expect(harnessed.activities().at(-1)).toMatchObject({
            backgroundTasks: 0,
            autonomousTurn: true,
        });

        harnessed.reporter.observeChildEvent(childOutputDelta());
        harnessed.reporter.observeChildEvent(childItemCompleted());
        harnessed.reporter.observeChildEvent(childMessageDelta());
        await harnessed.reporter.refresh();
        expect(harnessed.activities().at(-1)).toMatchObject({
            backgroundTasks: 0,
            autonomousTurn: true,
        });

        await vi.advanceTimersByTimeAsync(5);
        expect(harnessed.activities().at(-1)).toMatchObject({
            backgroundTasks: 0,
            autonomousTurn: false,
        });
        harnessed.reporter.dispose();
    });

    it("counts a child thread again when Codex resumes its run", async () => {
        vi.useFakeTimers();
        const harnessed = harness({graceMs: 5});
        harnessed.reporter.observeChildEvent(childItemStarted());
        harnessed.reporter.observeChildEvent(childTurnCompleted());
        harnessed.reporter.observeChildEvent(childMessageDelta());
        await harnessed.reporter.refresh();

        harnessed.reporter.observeChildEvent(childItemStarted());
        await harnessed.reporter.refresh();
        expect(harnessed.activities().at(-1)).toMatchObject({
            backgroundTasks: 1,
            autonomousTurn: true,
        });
        harnessed.reporter.dispose();
    });

    it("reconciles live terminals on a poll and stops when none remain", async () => {
        vi.useFakeTimers();
        const harnessed = harness({pollMs: 5});
        harnessed.setTerminals(1);
        await harnessed.reporter.refresh();

        await vi.advanceTimersByTimeAsync(5);
        expect(harnessed.reconcile).toHaveBeenCalled();

        harnessed.setTerminals(0);
        await harnessed.reporter.refresh();
        harnessed.reconcile.mockClear();
        await vi.advanceTimersByTimeAsync(20);
        expect(harnessed.reconcile).not.toHaveBeenCalled();
    });

    it("stops sending and clears its timers after dispose", async () => {
        vi.useFakeTimers();
        const harnessed = harness({graceMs: 5});
        harnessed.reporter.noteAutonomousTurnStarted("turn-1");
        await harnessed.reporter.refresh();
        expect(harnessed.activities()).toHaveLength(1);

        harnessed.reporter.observeRootTurnCompleted("turn-1");
        harnessed.reporter.dispose();
        await vi.advanceTimersByTimeAsync(10);
        expect(harnessed.activities()).toHaveLength(1);

        await harnessed.reporter.refresh({force: true});
        expect(harnessed.activities()).toHaveLength(1);
    });

    it("reset clears the reported state without losing the dedup baseline", async () => {
        const harnessed = harness();
        harnessed.setTerminals(1);
        await harnessed.reporter.refresh({force: true});
        expect(harnessed.activities()).toHaveLength(1);

        harnessed.reporter.reset();
        expect(harnessed.activities()).toHaveLength(1);

        harnessed.setTerminals(0);
        await harnessed.reporter.refresh();
        expect(harnessed.activities().at(-1)).toEqual({
            sessionId: "session-1",
            backgroundTasks: 0,
            autonomousTurn: false,
        });
    });

    it("does nothing for an AIR client", async () => {
        const harnessed = harness({enabled: false});
        harnessed.setTerminals(1);
        harnessed.reporter.promptStarted(false);
        harnessed.reporter.onTasksChanged("completed", true);

        await harnessed.reporter.refresh({force: true});

        expect(harnessed.notify).not.toHaveBeenCalled();
        expect(harnessed.reconcile).not.toHaveBeenCalled();
    });
});
