import {describe, expect, it, vi} from "vitest";
import type {ServerNotification} from "../../app-server";
import type {ThreadItem} from "../../app-server/v2";
import {ACPSessionConnection, BACKGROUND_ACTIVITY_METHOD} from "../../ACPSessionConnection";
import {BackgroundActivity} from "../../BackgroundActivity";
import {CodexBackgroundTerminalTasks} from "../../async-tasks/CodexBackgroundTerminalTasks";
import {GOAL_CONTROL_METHOD} from "../../GoalExtension";
import {
    createCodexMockTestFixture,
    createTestSessionState,
    deferred,
    setupPromptAndSendNotifications,
} from "../acp-test-utils";

type CommandExecutionItem = Extract<ThreadItem, {type: "commandExecution"}>;

type ActivityParams = {
    sessionId: string;
    backgroundTasks: number;
    autonomousTurn: boolean;
};

type Fixture = ReturnType<typeof createCodexMockTestFixture>;

function createActivitySession(fixture: Fixture, sessionId: string) {
    const sessionState = createTestSessionState({sessionId});
    const session = new ACPSessionConnection(fixture.getAcpConnection(), sessionId);
    const backgroundActivity = new BackgroundActivity(
        session,
        () => sessionState.asyncTasks.liveTaskCount,
        () => sessionState.asyncTasks.reconcile(),
        {graceMs: 60_000, pollMs: 60_000},
    );
    sessionState.backgroundActivity = backgroundActivity;
    sessionState.asyncTasks = new CodexBackgroundTerminalTasks(
        true,
        sessionId,
        fixture.getCodexAppServerClient(),
        session,
        false,
        (ended, wake) => backgroundActivity.onTasksChanged(ended, wake),
    );
    return {sessionState, backgroundActivity};
}

function activityParams(fixture: Fixture): ActivityParams[] {
    return fixture.getAcpConnectionEvents([])
        .filter(event => event.method === "notify" && event.args[0] === BACKGROUND_ACTIVITY_METHOD)
        .map(event => event.args[1] as ActivityParams);
}

function terminal() {
    return {
        itemId: "command-1",
        processId: "42",
        command: "python -m http.server",
    };
}

function command(overrides: Partial<CommandExecutionItem> = {}): CommandExecutionItem {
    return {
        type: "commandExecution",
        id: "command-1",
        pluginId: null,
        scriptPath: null,
        command: "python -m http.server",
        cwd: "/workspace",
        processId: "42",
        source: "unifiedExecStartup",
        status: "inProgress",
        commandActions: [],
        aggregatedOutput: null,
        exitCode: null,
        durationMs: null,
        ...overrides,
    };
}

function started(item: ThreadItem, threadId = "thread-1"): ServerNotification {
    return {
        method: "item/started",
        params: {
            threadId,
            turnId: "turn-id",
            startedAtMs: 0,
            item,
        },
    } as unknown as ServerNotification;
}

function reasoning(): ThreadItem {
    return {type: "reasoning", id: "reasoning-1", summary: [], content: []};
}

function spawnAgent(): ThreadItem {
    return {
        type: "collabAgentToolCall",
        id: "spawn-child",
        tool: "spawnAgent",
        status: "inProgress",
        senderThreadId: "thread-1",
        receiverThreadIds: ["child-1"],
        prompt: "Run a server",
        model: null,
        reasoningEffort: null,
        agentsStates: {"child-1": {status: "running", message: null}},
    };
}

function subAgentStarted(): ThreadItem {
    return {
        type: "subAgentActivity",
        id: "child-activity",
        kind: "started",
        agentThreadId: "child-1",
        agentPath: "/root/worker",
    };
}

describe("background activity during prompt handoff", () => {
    it("reports a background terminal that outlives the prompt", async () => {
        const fixture = createCodexMockTestFixture();
        await fixture.getCodexAcpAgent().initialize({protocolVersion: 1, clientCapabilities: {}});
        const {sessionState, backgroundActivity} = createActivitySession(fixture, "thread-1");
        vi.spyOn(fixture.getCodexAppServerClient(), "threadBackgroundTerminalsList")
            .mockResolvedValue({data: [terminal()], nextCursor: null});

        await setupPromptAndSendNotifications(fixture, sessionState.sessionId, sessionState, [
            started(command()),
            started(reasoning()),
        ]);

        await vi.waitFor(() => {
            expect(activityParams(fixture).at(-1)).toEqual({
                sessionId: "thread-1",
                backgroundTasks: 1,
                autonomousTurn: false,
            });
        });
        backgroundActivity.dispose();
    });

    it("reports a goal continuation that runs after the goal request returns", async () => {
        const fixture = createCodexMockTestFixture();
        await fixture.getCodexAcpAgent().initialize({protocolVersion: 1, clientCapabilities: {}});
        const {sessionState, backgroundActivity} = createActivitySession(fixture, "thread-1");
        // @ts-expect-error - register the local session for the goal request path
        fixture.getCodexAcpAgent().sessions.set(sessionState.sessionId, sessionState);
        const client = fixture.getCodexAcpClient();
        const goal = {
            threadId: "thread-1",
            objective: "Keep going",
            status: "active" as const,
            tokenBudget: null,
            tokensUsed: 0,
            timeUsedSeconds: 0,
            createdAt: 1,
            updatedAt: 1,
        };
        vi.spyOn(client, "setGoal").mockImplementation(async (_sessionId, _objective, onTurnStarted, onGoalSet) => {
            onGoalSet?.(goal);
            onTurnStarted?.("goal-turn");
            return null;
        });
        vi.spyOn(client, "getGoal").mockResolvedValue(goal);
        const completed = deferred<void>();
        vi.spyOn(fixture.getCodexAppServerClient(), "turnStart").mockResolvedValue({
            turn: {
                id: "goal-turn",
                items: [],
                itemsView: "notLoaded",
                status: "inProgress",
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
            },
        });
        vi.spyOn(fixture.getCodexAppServerClient(), "awaitTurnCompleted").mockImplementation(async () => {
            await completed.promise;
            return {
                threadId: "thread-1",
                turn: {
                    id: "goal-turn",
                    items: [],
                    itemsView: "notLoaded",
                    status: "completed",
                    error: null,
                    startedAt: null,
                    completedAt: null,
                    durationMs: null,
                },
            };
        });

        await expect(fixture.getCodexAcpAgent().extMethod(GOAL_CONTROL_METHOD, {
            sessionId: "thread-1",
            action: "set",
            objective: "Keep going",
        })).resolves.toEqual({});

        await vi.waitFor(() => {
            expect(activityParams(fixture).at(-1)).toEqual({
                sessionId: "thread-1",
                backgroundTasks: 0,
                autonomousTurn: true,
            });
        });
        completed.resolve();
        fixture.sendServerNotification({
            method: "turn/completed",
            params: {
                threadId: "thread-1",
                turn: {
                    id: "goal-turn",
                    items: [],
                    itemsView: "notLoaded",
                    status: "completed",
                    error: null,
                    startedAt: null,
                    completedAt: null,
                    durationMs: null,
                },
            },
        });
        await fixture.getCodexAcpClient().waitForSessionNotifications("thread-1");
        backgroundActivity.dispose();
    });

    it("reports a sub-agent that is still working after the prompt returns", async () => {
        const fixture = createCodexMockTestFixture();
        await fixture.getCodexAcpAgent().initialize({
            protocolVersion: 1,
            clientCapabilities: {_meta: {"subagent-transcript": true}},
        });
        const {sessionState, backgroundActivity} = createActivitySession(fixture, "thread-1");

        await setupPromptAndSendNotifications(fixture, sessionState.sessionId, sessionState, [
            started(spawnAgent()),
            started(subAgentStarted()),
            started(command(), "child-1"),
        ]);

        await vi.waitFor(() => {
            expect(activityParams(fixture).at(-1)).toEqual({
                sessionId: "thread-1",
                backgroundTasks: 1,
                autonomousTurn: true,
            });
        });
        backgroundActivity.dispose();
    });
});
