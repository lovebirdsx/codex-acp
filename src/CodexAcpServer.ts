import * as acp from "@agentclientprotocol/sdk";
import {RequestError, type SessionId, type SessionModeState} from "@agentclientprotocol/sdk";
import {CodexEventHandler, type CompletedPlan} from "./CodexEventHandler";
import {attachmentFileUri, desktopAttachmentHistory} from "./DesktopAttachmentHistory";
import {CodexApprovalHandler} from "./permissions/CodexApprovalHandler";
import {PermissionLifecycleContext} from "./permissions/lifecycle";
import {CodexElicitationHandler} from "./CodexElicitationHandler";
import {type CodexAuthRequest, getCodexAuthMethods, isCodexAuthRequest} from "./CodexAuthMethod";
import {clientSupportsUrlElicitation} from "./ElicitationCapabilities";
import {createMcpServerSignIn, type McpServerSignIn} from "./mcp/McpServerSignIn";
import {getRequestedMcpServerNames, McpSessionStartup, parseMcpStartupAwaitTimeoutMs} from "./mcp/McpSessionStartup";
import {
    CodexAcpClient,
    type JsonObject,
    OPENAI_PROVIDER_ID,
    type SessionMetadata,
    type SessionMetadataWithThread,
    type UrlElicitationRequester
} from "./CodexAcpClient";
import {CodexAppServerClient} from "./CodexAppServerClient";
import {
    isAccountReadAccountChangedError,
    isAccountReadAuthFailureError,
    isAccountReadUnavailableError,
    isNoActiveTurnError,
} from "./CodexThreadErrors";
import {type CodexConnection, startCodexConnection} from "./CodexJsonRpcConnection";
import {type AcpClientConnection, ACPSessionConnection, type UpdateSessionEvent} from "./ACPSessionConnection";
import {BackgroundActivity} from "./BackgroundActivity";
import type {InputModality, ReasoningEffort, ServerNotification} from "./app-server";
import type {
    Account,
    AccountUpdatedNotification,
    GetAccountResponse,
    Model,
    ReasoningEffortOption,
    Thread,
    ThreadGoal,
    ThreadItem,
    ThreadTokenUsageUpdatedNotification,
    Turn,
    UserInput
} from "./app-server/v2";
import type {RateLimitsMap} from "./RateLimitsMap";
import {ModelId} from "./ModelId";
import {normalizeSessionTitle} from "./SessionTitle";
import {appendExtraModels, readExtraModelEffortMeta, readExtraModelsMeta} from "./ExtraModels";
import {AgentMode, MODE_CONFIG_ID} from "./AgentMode";
import {
    COLLABORATION_MODE_CONFIG_ID,
    createCollaborationModeConfigOption,
    DEFAULT_COLLABORATION_MODE,
    parseCollaborationMode,
    PLAN_COLLABORATION_MODE,
} from "./CollaborationModeConfig";
import type {ModeKind} from "./app-server/ModeKind";
import {
    createModelConfigOption,
    createReasoningEffortConfigOption,
    findSupportedEffort,
    formatModelDisplayName,
    MODEL_CONFIG_ID,
    REASONING_EFFORT_CONFIG_ID,
} from "./ModelConfigOption";
import type {TokenCount} from "./TokenCount";
import {aggregateTokenCounts, toPromptUsage} from "./TokenCount";
import {CodexCommands, GOAL_CONTINUATION_PROMPT} from "./CodexCommands";
import {SteeringQueue} from "./SteeringQueue";
import type {QuotaMeta} from "./QuotaMeta";
import {logger} from "./Logger";
import {settledWithin} from "./StdUtils";
import type {ToolCallReports} from "./ToolCallReports";
import {ToolCallReportingConnection} from "./ToolCallReportingConnection";
import {capReplayUpdate, REPLAY_TOTAL_CAP_BYTES} from "./ReplayBudget";
import {
    createReplayedUserInputUpdates,
    historyAnchorKey,
    readRequestUserInputReplay,
    type ReplayedUserInputCard,
    RequestUserInputReplay,
} from "./RequestUserInputReplay";
import {
    AUTH_STATUS_META_KEY,
    AUTH_STATUS_UPDATE_METHOD,
    authStatusCapability,
    type AuthStatus,
    type AuthenticationStatusResponse,
    GOAL_CONTROL_ACTIONS,
    GOAL_CONTROL_METHOD,
    GOAL_EXTENSION_VERSION,
    isExtMethodRequest,
    LEGACY_GOAL_CONTROL_METHOD,
    LEGACY_SET_SESSION_MODEL_METHOD,
    type LegacyLoadSessionResponse,
    type LegacyNewSessionResponse,
    type LegacyResumeSessionResponse,
    type LegacySessionModelState,
    type LegacySetSessionModelRequest,
    type LegacySetSessionModelResponse,
    SESSION_STEERING_METHOD,
    type SessionSteeringResponse,
    type SessionSteerRequest,
    SET_SESSION_TITLE_METHOD,
    type SetSessionTitleRequest,
    type SetSessionTitleResponse,
    type RewindSessionRequest,
    type RewindSessionResponse,
    type ConsumeResetCreditRequest,
    type ConsumeResetCreditResponse,
    type SubscriptionUsageResponse,
    REWIND_SESSION_METHOD,
    SUBSCRIPTION_USAGE_METHOD,
    CONSUME_RESET_CREDIT_METHOD,
} from "./AcpExtensions";
import {AcpToolCallRenderer} from "./tool-calls/AcpToolCallRenderer";
import {ClientCapabilities} from "./tool-calls/ClientCapabilities";
import {CollabAgentReporter} from "./tool-calls/reporters/CollabAgentReporter";
import {CommandReporter} from "./tool-calls/reporters/CommandReporter";
import {CompactionReporter} from "./tool-calls/reporters/CompactionReporter";
import {DynamicToolReporter} from "./tool-calls/reporters/DynamicToolReporter";
import {FileChangeReporter} from "./tool-calls/reporters/FileChangeReporter";
import {ImageGenerationReporter} from "./tool-calls/reporters/ImageGenerationReporter";
import {ImageViewReporter} from "./tool-calls/reporters/ImageViewReporter";
import {McpToolReporter} from "./tool-calls/reporters/McpToolReporter";
import {PlanReviewReporter} from "./tool-calls/reporters/PlanReviewReporter";
import {SubagentActivityReporter} from "./tool-calls/reporters/SubagentActivityReporter";
import {WebSearchReporter} from "./tool-calls/reporters/WebSearchReporter";
import {
    clientSupportsBooleanConfigOptions,
    createFastModeConfigOption,
    FAST_MODE_CONFIG_ID,
    FAST_MODE_OFF,
    FAST_MODE_ON,
    modelSupportsFast,
    resolveFastServiceTier,
} from "./FastModeConfig";
import packageJson from "../package.json";
import {isJetBrains2026_1Client} from "./JBUtils";
import {clientSupportsNotices} from "./SessionNotice";
import {
    createAgentTextMessageChunk,
    createAgentTextThoughtChunk,
    createMessagePhaseMeta,
    createUserMessageChunk,
} from "./ContentChunks";
import {
    goalSessionInfoUpdate,
    sameThreadGoalSnapshot,
    type ThreadGoalSnapshot,
    toThreadGoalSnapshot,
} from "./ThreadGoalSnapshot";
import {
    clientSupportsSubagents,
    type SubagentAwareSessionCapabilities,
} from "./subagents/AcpSubagents";
import {CodexSubagentEventRouter} from "./subagents/CodexSubagentEventRouter";
import {isChildTranscriptItem, stampChildParentToolCallId} from "./subagents/ChildTranscript";
import {isRootAgentPath, nameFromAgentPath} from "./subagents/CodexAgentPath";
import {
    accountFromUpdated,
    fromAccount,
    fromAccountUpdated,
    gatewayStatus,
    sameAuthStatus,
} from "./AuthStatusMeta";
import {randomUUID} from "node:crypto";
import {TitleGenerator} from "./TitleGenerator";
import {once} from "node:events";
import {
    AIR_AGENT_FILE_CHANGE_REPORT_KEY,
    AIR_ASYNC_TASKS_KEY,
    AIR_DIFF_PATCH_KEY,
    AIR_NATIVE_SUBAGENT_SESSIONS_KEY,
    AIR_PLAN_CONTENT_DELTA_KEY,
    AIR_RAW_INPUT_RENDERING_KEY,
    AIR_RECOMMENDED_CONFIG_VALUE_KEY,
    AIR_EXTENSION_CAPABILITIES_KEY,
    AIR_EXTENSION_VERSION,
    AIR_GOAL_KEY,
    AIR_EXTENSION_VERSION_KEY,
    AIR_META_KEY,
    AIR_SESSION_FAILURE_KEY,
    clientSupportsAirCapability,
    JETBRAINS_META_KEY,
} from "./AirExtension";
import {ASYNC_TASK_STOP_METHOD} from "./async-tasks/AsyncTaskExtension";
import {CodexBackgroundTerminalTasks} from "./async-tasks/CodexBackgroundTerminalTasks";
import {clientSupportsCompaction, CodexSessionCompactions, createCompactionUpdate} from "./CodexSessionCompactions";
import {
    type AgentFileChangeReport,
    type AgentFileChangeReportRequest,
    type AgentFileChangeReportUnavailableReason,
    type AgentFileChangeWorkspace,
    AgentFileChangeReportError,
    captureAgentFileChangeWorkspace,
    createReportedAgentFileChangeReport,
    createUnavailableAgentFileChangeReport,
    parseAgentFileChangeReportRequest,
} from "./AgentFileChangeReport";


/*
 * Fork addition: what the editor needs to show on a sub-agent card's header. The anchor is the
 * moment Codex named the thread, because the spawning item itself completes in milliseconds while
 * the sub-agent runs for minutes. `model` is null when the spawn inherited the session model.
 */
export interface SubagentRun {
    model: string | null;
    startedAtMs: number;
}

export interface SessionState {
    sessionId: string,
    currentModelId: string,
    availableModels: Array<Model>,
    supportedReasoningEfforts: Array<ReasoningEffortOption>,
    supportedInputModalities: Array<InputModality>,
    agentMode: AgentMode,
    collaborationMode: ModeKind,
    currentTurnId: string | null;
    lastTokenUsage: TokenCount | null;
    totalTokenUsage: TokenCount | null;
    subagentTokenUsage: Map<string, TokenCount>;
    /*
     * Fork addition: the `subAgentActivity` card of each sub-agent thread, keyed by app-server thread
     * id. The state lives in the session, not in the prompt handler, so a sub-agent stays attributed
     * across prompts. `CodexEventHandler.recordSubagentThread` writes it.
     */
    subagentParentItemByThreadId: Map<string, string>;
    /*
     * Fork addition: the run of each sub-agent thread, keyed by app-server thread id. Lives in the
     * session for the same reason as `subagentParentItemByThreadId`: it must survive the prompt
     * handler that started the sub-agent. `CodexEventHandler` writes it; the model is reported
     * with the token stats and the anchor is reported as `_universe/subagentTiming`.
     */
    subagentRunByThreadId: Map<string, SubagentRun>;
    modelContextWindow: number | null;
    modelKnownInCatalog: boolean;
    rateLimits: RateLimitsMap | null;
    account: Account | null;
    authConfigured: boolean;
    authProvider: string | null;
    cwd: string;
    additionalDirectories: string[];
    mcpServers?: Array<acp.McpServer>;
    fastModeEnabled: boolean;
    currentModelSupportsFast: boolean;
    sessionMcpServers?: Array<string>;
    /** The capability choices of the client for tool call and plan reports. */
    clientCapabilities: ClientCapabilities;
    currentGoal?: ThreadGoalSnapshot | null;
    goalRevision: number;
    sessionTitle: string | null;
    sessionTitleSource: "unset" | "fallback" | "explicit" | "unknown";
    sessionFailure?: SessionFailure;
    titleGen?: TitleGenerator;
    subagents: CodexSubagentEventRouter;
    asyncTasks: CodexBackgroundTerminalTasks;
    backgroundActivity: BackgroundActivity;
    compactions: CodexSessionCompactions;
    toolCallReports: ToolCallReports;
}

export type SessionFailureCategory =
    | "connection" | "access" | "limit" | "request" | "service" | "unknown";

export type SessionFailureAction = "retry" | "login" | "new_session";

/**
 * How loudly the client should render the record. Absent on the wire means `error`, so an AIR build
 * that predates warning support keeps treating every record it receives as a failure.
 */
export type SessionFailureSeverity = "error" | "warning";

export interface SessionFailure {
    id: string;
    revision: number;
    category: SessionFailureCategory;
    severity: SessionFailureSeverity;
    title: string;
    details?: string;
    actions: SessionFailureAction[];
}

const CODEX_PROCESS_EXITED_ERROR_CODE = 1001;

/**
 * How long `session/load` waits for an in-flight title generation to settle
 * before answering anyway. Generous enough for a title model round-trip, short
 * enough that a wedged generation cannot hold a load open.
 */
const TITLE_GENERATION_SETTLE_TIMEOUT_MS = 10_000;

/**
 * Backoff for re-sending `turn/interrupt` when Codex reports the turn is not
 * interruptible yet. Covers the sub-second window between a turn's first
 * streamed event -- which is what prompts a client to cancel in the first
 * place -- and Codex registering the turn as interruptible.
 */
const NO_ACTIVE_TURN_RETRY_DELAYS_MS = [25, 50, 100, 200, 400];

/**
 * How long after its start `session/load` waits for the account read when `thread/resume` is done or failed.
 * A missing login needs no network call, so the read answers fast and the load fails with `auth_required`.
 * A ChatGPT login waits for the ChatGPT backend, which the app-server waits for up to 15 s.
 * Such a read can still find a login that does not work, for example a revoked token (401).
 * The load then answers without the read, and `applyLateAccountRead` reports the answer later.
 */
const ACCOUNT_READ_LOAD_GRACE_MS = 1_000;

function clientSupportsTypedSessionFailures(capabilities: acp.ClientCapabilities | null): boolean {
    return clientSupportsAirCapability(capabilities, AIR_SESSION_FAILURE_KEY);
}

function clientSupportsAgentFileChangeReports(capabilities: acp.ClientCapabilities | null): boolean {
    return clientSupportsAirCapability(capabilities, AIR_AGENT_FILE_CHANGE_REPORT_KEY);
}

interface ActiveAuthState {
    account: Account | null;
    authConfigured: boolean;
}

/**
 * An account read that a session open already has. `null` means no read.
 * `"unavailable"` means a read that failed without an answer about the login, see {@link isAccountReadUnavailableError}.
 */
type KnownAccount = GetAccountResponse | "unavailable" | null;

/*
 * Fork addition: the running state of one history replay's byte budget. The
 * replay stops (with a notice) once `sentBytes` would exceed
 * `REPLAY_TOTAL_CAP_BYTES`; `truncated` keeps every later update suppressed.
 */
interface ReplayBudgetState {
    sentBytes: number;
    sentCount: number;
    truncated: boolean;
}

/** True for the `auth_required` error that {@link CodexAcpServer.checkAuthorization} throws. */
function isAuthRequiredError(error: unknown): boolean {
    return error instanceof RequestError && error.code === RequestError.authRequired().code;
}

interface PendingTurnStart {
    promise: Promise<string | null>;
    resolve: (turnId: string | null) => void;
}

interface ActivePrompt {
    completion: Promise<void>;
    closeSignal: Promise<null>;
    cancelSignal: Promise<null>;
    signal: AbortSignal;
    currentTurn: { threadId: string, turnId: string } | null;
    requestCancel: () => void;
    requestClose: () => void;
    complete: () => void;
}

export interface CodexProcessState {
    connection: CodexConnection;
    codexPath: string | undefined;
    config: JsonObject | undefined;
    modelProvider: string | undefined;
    stderr: string;
    stderrProcess?: CodexConnection["process"];
}

export class CodexAcpServer {
    private codexAcpClient: CodexAcpClient;
    private readonly connection: AcpClientConnection;
    private readonly mcpServerSignIn: McpServerSignIn;
    private readonly reportingConnection: ToolCallReportingConnection;
    private readonly defaultAuthRequest: CodexAuthRequest | null;
    private readonly getExitCode: () => number | null;
    private readonly getRecentStderr: () => string;
    private readonly sessionFailureEpoch: string;
    private availableCommands: CodexCommands;
    private clientInfo: acp.Implementation | null;
    private clientCapabilities: acp.ClientCapabilities | null;
    /** The capability choices of the client for tool call and plan reports. */
    private capabilities: ClientCapabilities;
    private booleanConfigOptionsSupported: boolean;
    /** Last `authStatus` pushed to the client; used to suppress duplicates. */
    private currentAuthStatus: AuthStatus | null;
    /**
     * The last known account of the agent. Every successful account read and every `account/updated` sets it,
     * and a logout clears it. A session open takes it when the account read is unavailable.
     */
    private lastReadAccount: Account | null = null;
    /**
     * Counts the calls of {@link setAuthStatus}, also the calls that push nothing. A late account read
     * compares it with the value at the start of the read: a change means a newer status.
     */
    private authStatusVersion = 0;

    private readonly sessions: Map<string, SessionState>;
    private readonly mcpSessionStartup: McpSessionStartup;
    private readonly pendingTurnStarts: Map<string, PendingTurnStart>;
    private readonly activePrompts: Map<string, ActivePrompt>;
    private readonly steeringQueues: Map<string, SteeringQueue>;
    private readonly closingSessions: Map<string, number>;
    private readonly sessionGenerations: Map<string, number>;
    private readonly sessionOpenGenerations: Map<string, number>;
    private readonly goalControlGenerations: Map<string, number>;
    private readonly permissionLifecycleContexts: WeakMap<SessionState, PermissionLifecycleContext>;
    private readonly codexProcessState: CodexProcessState | null;
    private codexProcessGeneration = 0;
    private initializeRequest: acp.InitializeRequest | null = null;
    private providerUpdate: Promise<void> | null = null;

    constructor(
        connection: AcpClientConnection,
        codexAcpClient: CodexAcpClient,
        defaultAuthRequest?: CodexAuthRequest,
        getExitCode?: () => number | null,
        getRecentStderr?: () => string,
        codexProcessState?: CodexProcessState,
    ) {
        this.sessions = new Map();
        this.pendingTurnStarts = new Map();
        this.activePrompts = new Map();
        this.steeringQueues = new Map();
        this.closingSessions = new Map();
        this.sessionGenerations = new Map();
        this.sessionOpenGenerations = new Map();
        this.goalControlGenerations = new Map();
        this.permissionLifecycleContexts = new WeakMap();
        this.reportingConnection = new ToolCallReportingConnection(connection);
        this.connection = this.reportingConnection.asClientConnection();
        this.codexAcpClient = codexAcpClient;
        this.mcpServerSignIn = createMcpServerSignIn(
            this.connection,
            () => this.codexAcpClient,
            () => this.clientCapabilities,
        );
        this.mcpSessionStartup = new McpSessionStartup(
            this.connection,
            () => this.codexAcpClient,
            (operation) => this.runWithProcessCheck(operation),
            this.mcpServerSignIn,
            () => this.capabilities,
            (sessionId) => this.sessions.has(sessionId) && !this.sessionIsClosing(sessionId),
        );
        this.defaultAuthRequest = defaultAuthRequest ?? null;
        this.codexProcessState = codexProcessState ?? null;
        this.captureStderr();
        this.getExitCode = getExitCode ?? (() => this.codexProcessState?.connection.process.exitCode ?? null);
        this.getRecentStderr = getRecentStderr ?? (() => this.codexProcessState?.stderr ?? "");
        this.sessionFailureEpoch = randomUUID();
        this.clientInfo = null;
        this.clientCapabilities = null;
        this.capabilities = ClientCapabilities.DEFAULT;
        this.booleanConfigOptionsSupported = false;
        this.currentAuthStatus = null;
        this.availableCommands = this.createAvailableCommands(codexAcpClient);
        this.observeCodexProcess();
    }

    private createAvailableCommands(client: CodexAcpClient): CodexCommands {
        return new CodexCommands(
            this.connection,
            client,
            (operation) => this.runWithProcessCheck(operation),
            () => this.refreshAuthState(null),
            this.mcpServerSignIn,
        );
    }

    async initialize(
        _params: acp.InitializeRequest,
    ): Promise<acp.InitializeResponse> {
        logger.log("Initialize request received");
        this.clientInfo = _params.clientInfo ?? null;
        this.clientCapabilities = _params.clientCapabilities ?? null;
        this.initializeRequest = _params;
        this.capabilities = ClientCapabilities.from(_params.clientCapabilities);
        this.reportingConnection.reports.compareMeta = this.capabilities.airClient;
        this.booleanConfigOptionsSupported = clientSupportsBooleanConfigOptions(_params.clientCapabilities);
        await this.runWithProcessCheck(() => this.codexAcpClient.initialize(_params));
        this.publishFirstAuthStatusAfterResponse();
        const goalCapability = {
            version: GOAL_EXTENSION_VERSION,
            controlMethod: GOAL_CONTROL_METHOD,
            actions: [...GOAL_CONTROL_ACTIONS],
        };
        const sessionCapabilities: SubagentAwareSessionCapabilities = {
            resume: { },
            list: { },
            close: { },
            delete: { },
            fork: { },
            additionalDirectories: {},
            subagents: {},
        };
        return {
            protocolVersion: acp.PROTOCOL_VERSION,
            agentInfo: {
                name: packageJson.name,
                title: "Codex",
                version: packageJson.version,
            },
            agentCapabilities: {
                _meta: {
                    // universe-editor/* ext-capability advertisement. The editor reads
                    // this instead of a hardcoded agentId white-list to decide whether
                    // to show the rewind (回退) affordance. codex's thread/revert only
                    // truncates history — the editor rolls files back client-side via its
                    // change tracker — so filesRolledBackByAgent: false.
                    "universe-editor/capabilities": {
                        rewind: {
                            filesRolledBackByAgent: false,
                        },
                    },
                    // Presence means "this agent pushes `_auth/status_update`". It
                    // never carries a payload, and the client never asks for one.
                    [AUTH_STATUS_META_KEY]: authStatusCapability(),
                },
                auth: {
                    logout: {},
                },
                providers: {},
                loadSession: true,
                promptCapabilities: {
                    embeddedContext: true,
                    image: true
                },
                sessionCapabilities,
                mcpCapabilities: {
                    acp: false,
                    http: true,
                    sse: false
                },
            },
            authMethods: getCodexAuthMethods(_params.clientCapabilities),
            _meta: {
                steering: {
                    supported: true,
                },
                // Only AIR gets the AIR extension, see `docs/air-extensions.md`.
                ...(this.capabilities.airClient ? {
                    [JETBRAINS_META_KEY]: {
                        [AIR_META_KEY]: {
                            [AIR_EXTENSION_VERSION_KEY]: AIR_EXTENSION_VERSION,
                            [AIR_GOAL_KEY]: goalCapability,
                            [AIR_EXTENSION_CAPABILITIES_KEY]: [
                                AIR_SESSION_FAILURE_KEY,
                                AIR_DIFF_PATCH_KEY,
                                AIR_AGENT_FILE_CHANGE_REPORT_KEY,
                                AIR_NATIVE_SUBAGENT_SESSIONS_KEY,
                                AIR_ASYNC_TASKS_KEY,
                                AIR_RECOMMENDED_CONFIG_VALUE_KEY,
                                AIR_RAW_INPUT_RENDERING_KEY,
                                AIR_PLAN_CONTENT_DELTA_KEY,
                            ],
                        },
                    },
                } : {}),
            },
        };
    }

    async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const methodRequest = { method: method, params: params };
        if (!isExtMethodRequest(methodRequest)) {
            return {};
        }
        switch (methodRequest.method) {
            case "authentication/status":
                return await this.readAuthenticationStatus();
            case "authentication/logout": {
                await this.logout({});
                return {};
            }
            case LEGACY_SET_SESSION_MODEL_METHOD:
                return await this.unstable_setSessionModel(this.parseLegacySetSessionModelParams(methodRequest.params));
            case SESSION_STEERING_METHOD:
                return await this.executeOrQueueSteeringRequest(this.parseSessionSteerParams(methodRequest.params));
            case ASYNC_TASK_STOP_METHOD: {
                if (this.providerUpdate !== null) {
                    await this.providerUpdate;
                }
                const sessionState = this.sessions.get(methodRequest.params.sessionId);
                if (!sessionState) return {stopped: false};
                return {
                    stopped: await this.runWithProcessCheck(
                        () => sessionState.asyncTasks.stop(methodRequest.params.asyncTaskId),
                    ),
                };
            }
            case GOAL_CONTROL_METHOD:
            case LEGACY_GOAL_CONTROL_METHOD: {
                const sessionState = this.sessions.get(methodRequest.params.sessionId);
                if (!sessionState) {
                    throw RequestError.invalidParams(undefined, `Unknown session: ${methodRequest.params.sessionId}`);
                }
                const sessionGeneration = this.getSessionGeneration(sessionState.sessionId);
                const goalControlGeneration = this.bumpGoalControlGeneration(sessionState.sessionId);
                if (methodRequest.params.action === "set") {
                    const objective = methodRequest.params.objective;
                    let updatedGoal: ThreadGoal | null = null;
                    const turnCompleted = await this.runWithProcessCheck(() => this.codexAcpClient.setGoal(
                        sessionState.sessionId,
                        objective,
                        (turnId) => sessionState.backgroundActivity.noteAutonomousTurnStarted(turnId),
                        (goal) => {
                            updatedGoal = goal;
                        },
                    ));
                    if (turnCompleted !== null) {
                        sessionState.backgroundActivity.observeRootTurnCompleted(turnCompleted.turn.id);
                    }
                    if (turnCompleted === null && updatedGoal !== null) {
                        await this.startGoalContinuationIfCurrent(
                            sessionState,
                            sessionGeneration,
                            goalControlGeneration,
                            updatedGoal,
                        );
                    }
                } else if (methodRequest.params.action === "pause") {
                    const goal = await this.runWithProcessCheck(() => this.codexAcpClient.setGoalStatus(sessionState.sessionId, "paused"));
                    if (this.sessionPublishIsCurrent(sessionState, sessionGeneration)) {
                        await this.publishGoalSnapshot(sessionState, toThreadGoalSnapshot(goal), false);
                    }
                } else if (methodRequest.params.action === "resume") {
                    let updatedGoal: ThreadGoal | null = null;
                    const turnCompleted = await this.runWithProcessCheck(() => this.codexAcpClient.resumeGoal(
                        sessionState.sessionId,
                        (turnId) => sessionState.backgroundActivity.noteAutonomousTurnStarted(turnId),
                        (goal) => {
                            updatedGoal = goal;
                        },
                    ));
                    if (turnCompleted !== null) {
                        sessionState.backgroundActivity.observeRootTurnCompleted(turnCompleted.turn.id);
                    }
                    if (updatedGoal !== null && this.sessionPublishIsCurrent(sessionState, sessionGeneration)) {
                        await this.publishGoalSnapshot(sessionState, toThreadGoalSnapshot(updatedGoal), false);
                    }
                    if (turnCompleted === null && updatedGoal !== null) {
                        await this.startGoalContinuationIfCurrent(
                            sessionState,
                            sessionGeneration,
                            goalControlGeneration,
                            updatedGoal,
                        );
                    }
                } else if (methodRequest.params.action === "clear") {
                    await this.runWithProcessCheck(() => this.codexAcpClient.clearGoal(sessionState.sessionId));
                    if (this.sessionPublishIsCurrent(sessionState, sessionGeneration)) {
                        await this.publishGoalSnapshot(sessionState, null, false);
                    }
                }
                return {};
            }
            case SET_SESSION_TITLE_METHOD:
                return await this.setSessionTitle(this.parseSetSessionTitleParams(methodRequest.params));
            case REWIND_SESSION_METHOD:
                return await this.rewindSession(methodRequest.params);
            case SUBSCRIPTION_USAGE_METHOD:
                return await this.readSubscriptionUsage();
            case CONSUME_RESET_CREDIT_METHOD:
                return await this.consumeRateLimitResetCredit(methodRequest.params);
        }
    }

    /**
     * Answers `authentication/status`.
     *
     * An unavailable account read still tells that the agent has a ChatGPT login, because only such a login
     * runs the routing discovery, see {@link isAccountReadUnavailableError}. The answer is then `chat-gpt` with
     * the email of the last known account, or an empty email. A read that failed because the login does not
     * work answers `unauthenticated`, see {@link isAccountReadAuthFailureError}. Another error rejects.
     */
    private async readAuthenticationStatus(): Promise<AuthenticationStatusResponse> {
        try {
            return await this.runWithProcessCheck(() => this.codexAcpClient.getAuthenticationStatus());
        } catch (error) {
            if (isAccountReadUnavailableError(error)) {
                logger.log("Account read unavailable, so the authentication status uses the last known account", {error: String(error)});
                const account = this.lastReadAccount;
                return {type: "chat-gpt", email: account?.type === "chatgpt" ? account.email ?? "" : ""};
            }
            if (isAccountReadAuthFailureError(error)) {
                logger.log("The account read found that the agent needs a login", {error: String(error)});
                return {type: "unauthenticated"};
            }
            throw error;
        }
    }

    /**
     * Logs in with the default auth request, or throws `auth_required`, when the agent needs a login.
     * Returns the account read that found no login needed, or `null` when there was no read or a login ran.
     * Returns `"unavailable"` when the read failed without an answer about the login, see
     * {@link isAccountReadUnavailableError}. The session open then continues: a missing login fails the
     * resume or the first turn with the real error.
     */
    async checkAuthorization(): Promise<KnownAccount> {
        const requirement = await this.readAccountOrUnavailable(() => this.codexAcpClient.readAuthRequirement());
        if (requirement === "unavailable") return "unavailable";
        logger.log("Auth requirement checked", {authRequired: requirement.required});
        if (requirement.required) {
            if (this.defaultAuthRequest) {
                logger.log("Authenticating with default auth request...", {
                    authRequest: this.defaultAuthRequest
                });
                await this.authenticate(this.defaultAuthRequest)
                logger.log("Authentication completed");
            } else {
                logger.log("Authentication required but no default auth request provided, return to IDE");
                throw RequestError.authRequired();
            }
            return null;
        }
        return requirement.account;
    }

    async getOrCreateSession(request: acp.NewSessionRequest | acp.ResumeSessionRequest): Promise<[SessionId, LegacySessionModelState, SessionModeState]> {
        try {
            return await this.tryCreateSession(request);
        } catch (e) {
            const error = e instanceof Error ? e : new Error(String(e));
            await this.handleError(error);
            throw e;
        }
    }

    async handleError(e: Error){
        if (e.message.includes("log out") || e.message.includes("cloud requirements")) {
            await this.runWithProcessCheck(() => this.codexAcpClient.logout());
            await this.refreshAuthState(null);
            throw RequestError.internalError(`${(e.message)}\n\nYou have been logged out. Please try again.`);
        }
        const configPath = this.codexAcpClient.getHomePath() ?? "global";
        if (e.message.includes("load config")) {
            throw RequestError.internalError(`${e.message}\n\nCheck ${configPath} and project .codex directories, especially their config.toml files, or any CODEX_CONFIG override.`);
        }
    }

    private beginSessionOpen(sessionId: string): number {
        const generation = this.getSessionGeneration(sessionId);
        if (this.sessionIsClosing(sessionId)) {
            throw RequestError.invalidRequest(`Session ${sessionId} is closing`);
        }
        this.sessionOpenGenerations.set(sessionId, generation);
        return generation;
    }

    private sessionOpenCanInstall(sessionId: string, generation: number): boolean {
        return !this.sessionIsClosing(sessionId) && this.getSessionGeneration(sessionId) === generation;
    }

    private async cleanupStaleSessionOpen(sessionId: string, generation: number): Promise<boolean> {
        if (this.sessionOpenGenerations.get(sessionId) === generation) {
            if (!this.sessionIsClosing(sessionId)) {
                this.bumpSessionGeneration(sessionId);
            }
            this.beginSessionCloseFence(sessionId);
            try {
                await this.runWithProcessCheck(() => this.codexAcpClient.closeSession(sessionId));
            } catch (err) {
                logger.error(`Failed to close stale session open for ${sessionId}`, err);
            } finally {
                this.endSessionCloseFence(sessionId);
            }
            return true;
        }
        return false;
    }

    private async closeStaleSessionOpen(sessionId: string, generation: number): Promise<void> {
        await this.cleanupStaleSessionOpen(sessionId, generation);
        throw RequestError.invalidRequest(`Session ${sessionId} is closing`);
    }

    private sessionIsClosing(sessionId: string): boolean {
        return (this.closingSessions.get(sessionId) ?? 0) > 0;
    }

    private beginSessionCloseFence(sessionId: string): void {
        this.closingSessions.set(sessionId, (this.closingSessions.get(sessionId) ?? 0) + 1);
    }

    private endSessionCloseFence(sessionId: string): void {
        const count = this.closingSessions.get(sessionId) ?? 0;
        if (count <= 1) {
            this.closingSessions.delete(sessionId);
            return;
        }
        this.closingSessions.set(sessionId, count - 1);
    }

    private getSessionGeneration(sessionId: string): number {
        return this.sessionGenerations.get(sessionId) ?? 0;
    }

    private bumpGoalControlGeneration(sessionId: string): number {
        const generation = (this.goalControlGenerations.get(sessionId) ?? 0) + 1;
        this.goalControlGenerations.set(sessionId, generation);
        return generation;
    }

    private bumpSessionGeneration(sessionId: string): number {
        const generation = this.getSessionGeneration(sessionId) + 1;
        this.sessionGenerations.set(sessionId, generation);
        return generation;
    }

    async tryCreateSession(
        request: acp.NewSessionRequest | acp.ResumeSessionRequest | acp.ForkSessionRequest,
        operation: "new" | "resume" | "fork" = "sessionId" in request ? "resume" : "new",
    ): Promise<[SessionId, LegacySessionModelState, SessionModeState]> {
        const existingSessionRequest = request as acp.ResumeSessionRequest | acp.ForkSessionRequest;
        const requestedSessionGeneration = operation === "resume"
            ? this.beginSessionOpen(existingSessionRequest.sessionId)
            : null;
        const knownAccount = await this.checkAuthorization();
        const requestedMcpServers = request.mcpServers ?? [];
        const mcpServerStartupVersion = requestedMcpServers.length > 0
            ? this.codexAcpClient.getMcpServerStartupVersion()
            : null;

        let sessionMetadata: SessionMetadata;
        let resumeSubscribed = false;
        if (operation === "resume") {
            const resumeRequest = request as acp.ResumeSessionRequest;
            logger.log(`Resume existing session: ${resumeRequest.sessionId}...`);
            try {
                sessionMetadata = await this.runWithProcessCheck(() =>
                    this.codexAcpClient.resumeSession(resumeRequest, () => {
                        resumeSubscribed = true;
                    })
                );
            } catch (err) {
                if (resumeSubscribed && requestedSessionGeneration !== null) {
                    await this.cleanupStaleSessionOpen(resumeRequest.sessionId, requestedSessionGeneration);
                }
                throw err;
            }
        } else if (operation === "fork") {
            const forkRequest = request as acp.ForkSessionRequest;
            logger.log(`Fork existing session: ${forkRequest.sessionId}...`);
            sessionMetadata = await this.runWithProcessCheck(() => this.codexAcpClient.forkSession(forkRequest));
        } else {
            logger.log(`Create new session...`);
            sessionMetadata = await this.runWithProcessCheck(() => this.codexAcpClient.newSession(request as acp.NewSessionRequest));
        }

        const {sessionId, currentModelId, models: catalogueModels} = sessionMetadata;
        const models = this.withExtraModels(catalogueModels, currentModelId, request._meta);
        const authProvider = sessionMetadata.modelProvider ?? this.codexAcpClient.getModelProvider();
        let authState: ActiveAuthState;
        try {
            authState = await this.getAuthStateForProvider(authProvider, knownAccount);
        } catch (err) {
            if (resumeSubscribed && requestedSessionGeneration !== null) {
                await this.cleanupStaleSessionOpen(sessionId, requestedSessionGeneration);
            }
            throw err;
        }
        const sessionGeneration = requestedSessionGeneration ?? this.beginSessionOpen(sessionId);
        if (!this.sessionOpenCanInstall(sessionId, sessionGeneration)) {
            resumeSubscribed = false;
            await this.closeStaleSessionOpen(sessionId, sessionGeneration);
        }
        const sessionMcpServers = this.resolveSessionMcpServers(requestedMcpServers, operation === "resume");
        const currentModel = this.findCurrentModel(models, currentModelId);
        const currentModelSupportsFast = modelSupportsFast(currentModel);
        const activity = this.createSessionActivity(sessionId);
        const sessionState: SessionState = {
            sessionId: sessionId,
            currentModelId: currentModelId,
            availableModels: models,
            supportedReasoningEfforts: currentModel?.supportedReasoningEfforts ?? [],
            supportedInputModalities: currentModel?.inputModalities ?? ["text", "image"],
            agentMode: AgentMode.getInitialAgentMode(),
            collaborationMode: sessionMetadata.collaborationMode,
            currentTurnId: null,
            lastTokenUsage: null,
            totalTokenUsage: null,
            subagentTokenUsage: new Map(),
            subagentParentItemByThreadId: new Map(),
            subagentRunByThreadId: new Map(),
            modelContextWindow: null,
            modelKnownInCatalog: this.isModelInCatalogue(catalogueModels, currentModelId),
            rateLimits: null,
            account: authState.account,
            authConfigured: authState.authConfigured,
            authProvider: authProvider,
            cwd: request.cwd,
            additionalDirectories: sessionMetadata.additionalDirectories,
            mcpServers: requestedMcpServers,
            fastModeEnabled: sessionMetadata.currentServiceTier === "fast",
            currentModelSupportsFast: currentModelSupportsFast,
            sessionMcpServers: sessionMcpServers,
            clientCapabilities: this.capabilities,
            goalRevision: 0,
            sessionTitle: null,
            sessionTitleSource: operation === "resume" ? "unknown" : "unset",
            subagents: new CodexSubagentEventRouter(
                sessionId,
                clientSupportsSubagents(this.clientCapabilities),
                new ACPSessionConnection(this.connection, sessionId),
                childSessionId => this.reportingConnection.reports.releaseOpen(childSessionId),
            ),
            asyncTasks: activity.asyncTasks,
            backgroundActivity: activity.backgroundActivity,
            compactions: new CodexSessionCompactions(),
            toolCallReports: this.reportingConnection.reports,
        };
        sessionState.titleGen = new TitleGenerator(
            this.codexAcpClient.appServerClient,
            sessionId,
            sessionState.cwd,
            () => sessionState.sessionTitleSource,
        );
        this.installSessionState(sessionState);
        resumeSubscribed = false;

        const canPublishSessionUpdates = operation !== "fork";
        if (requestedMcpServers.length > 0 && mcpServerStartupVersion !== null) {
            // A fork publishes no startup report, so nothing waits for the rest of the startup.
            const startupWait = this.mcpSessionStartup.begin(sessionId, requestedMcpServers, mcpServerStartupVersion, {
                publish: canPublishSessionUpdates,
                awaitTimeoutMs: parseMcpStartupAwaitTimeoutMs(request._meta),
            });
            if (startupWait !== null) {
                try {
                    await startupWait;
                } catch (err) {
                    // The session is installed already. A failed wait closes it, so the client never gets a half-open session.
                    await this.closeSession({sessionId}).catch(closeError => {
                        logger.error(`Failed to close session ${sessionId} after a failed MCP startup wait`, closeError);
                    });
                    throw err;
                }
            }
        }

        if (canPublishSessionUpdates) {
            this.publishAvailableCommandsAsync(sessionState, sessionGeneration);
        }
        if (operation === "resume") {
            this.publishCurrentGoalAsync(sessionState, sessionGeneration);
            this.publishAsyncTasksAsync(sessionState, sessionGeneration);
        }
        const sessionModelState: LegacySessionModelState = this.createModelState(models, currentModelId);
        const sessionModeState: SessionModeState =
            sessionState.agentMode.toSessionModeState(sessionState.clientCapabilities.airClient);

        return [sessionId, sessionModelState, sessionModeState];
    }

    /**
     * Reads the account of `authProvider` and pushes the auth status. `knownAccount` is an account read that
     * the caller already has.
     *
     * When the read is unavailable, the adapter pushes no status, so the client keeps the last status.
     * A `none` status would be false here: AIR shows a login request for it. The session keeps the
     * account of the last read.
     */
    private async getAuthStateForProvider(
        authProvider: string | null,
        knownAccount: KnownAccount = null,
    ): Promise<ActiveAuthState> {
        if (!this.authProviderUsesOpenAiAccount(authProvider)) {
            await this.publishAuthStatus(authProvider, null);
            return {
                account: null,
                authConfigured: true,
            };
        }
        const accountResponse = knownAccount === "unavailable"
            ? null
            : knownAccount ?? await this.readAccountIfAvailable();
        if (accountResponse === null) {
            logger.log("No account read, so the auth status stays as it was");
            return {
                account: this.lastReadAccount,
                authConfigured: true,
            };
        }
        this.lastReadAccount = accountResponse.account;
        await this.publishAuthStatus(authProvider, accountResponse.account);
        return {
            account: accountResponse.account,
            authConfigured: accountResponse.account !== null || !accountResponse.requiresOpenaiAuth,
        };
    }

    /** Reads the account, or returns `null` when the read failed without an answer about the login. */
    private async readAccountIfAvailable(): Promise<GetAccountResponse | null> {
        const response = await this.readAccountOrUnavailable(() => this.codexAcpClient.getAccount());
        return response === "unavailable" ? null : response;
    }

    /**
     * Runs an account read, or returns `"unavailable"` when it failed without an answer about the login,
     * see {@link isAccountReadUnavailableError}. Another error rejects.
     */
    private async readAccountOrUnavailable<T>(read: () => Promise<T>): Promise<T | "unavailable"> {
        try {
            return await this.runWithProcessCheck(read);
        } catch (error) {
            if (!isAccountReadUnavailableError(error)) throw error;
            logger.log("Account read unavailable, the login state is unknown", {error: String(error)});
            return "unavailable";
        }
    }

    /**
     * Applies the account read of a load that answered before the read ended.
     *
     * The answer applies only while the load is the current open of the session, and while no auth status
     * was set after the read started. A close or a new load of the session makes the answer old.
     * A newer status, from any source, also makes it old. An old answer changes nothing.
     *
     * - A read that found no login needed sets the account of the session and pushes the auth status.
     * - A read that found that the agent needs a login (`auth_required`), or that failed because the login
     *   does not work ({@link isAccountReadAuthFailureError}, for example a revoked token), clears the account
     *   and pushes the `none` status at once, with no second read. The client then shows a login request,
     *   as it does for an `auth_required` error of the load.
     * - A read that failed because another client logged in or out reads the account again and pushes it.
     * - An unavailable read changes nothing.
     * - Any other failure is logged as an error and pushes nothing. It tells nothing sure about the login,
     *   so the client keeps the last status.
     */
    private applyLateAccountRead(
        sessionState: SessionState,
        authorization: Promise<KnownAccount>,
        authStatusVersionAtStart: number,
    ): void {
        const sessionIsCurrent = () => this.sessions.get(sessionState.sessionId) === sessionState;
        const answerIsCurrent = () => {
            if (!sessionIsCurrent()) {
                logger.log("A late account read ended after the load closed, so it changes nothing", {sessionId: sessionState.sessionId});
                return false;
            }
            if (this.authStatusVersion !== authStatusVersionAtStart) {
                logger.log("A late account read ended after a newer auth status, so it changes nothing", {sessionId: sessionState.sessionId});
                return false;
            }
            return true;
        };
        void authorization.then(
            async knownAccount => {
                if (knownAccount === "unavailable" || !answerIsCurrent()) return;
                const authState = await this.getAuthStateForProvider(sessionState.authProvider, knownAccount);
                if (!sessionIsCurrent()) return;
                sessionState.account = authState.account;
                sessionState.authConfigured = authState.authConfigured;
            },
            async error => {
                if (!answerIsCurrent()) return;
                if (isAuthRequiredError(error) || isAccountReadAuthFailureError(error)) {
                    logger.log("A late account read found that the agent needs a login", {error: String(error)});
                    this.lastReadAccount = null;
                    sessionState.account = null;
                    sessionState.authConfigured = false;
                    await this.publishAuthStatus(sessionState.authProvider, null);
                    return;
                }
                if (isAccountReadAccountChangedError(error)) {
                    logger.log("The account changed while a late account read ran, so the adapter reads it again");
                    await this.publishAuthStatusRead();
                    return;
                }
                logger.error("A late account read failed, so the auth status stays as it was", error);
            },
        ).catch(error => logger.error("Failed to apply a late account read", error));
    }

    private authProviderUsesOpenAiAccount(authProvider: string | null): boolean {
        return authProvider === null || authProvider === "openai";
    }

    private authProvidersMatch(a: string | null, b: string | null): boolean {
        if (this.authProviderUsesOpenAiAccount(a) && this.authProviderUsesOpenAiAccount(b)) {
            return true;
        }
        return a === b;
    }

    private createSessionActivity(sessionId: string): {
        asyncTasks: CodexBackgroundTerminalTasks;
        backgroundActivity: BackgroundActivity;
    } {
        const session = new ACPSessionConnection(this.connection, sessionId);
        const airAsyncTasks = clientSupportsAirCapability(this.clientCapabilities, AIR_ASYNC_TASKS_KEY);
        // Non-AIR clients (the editor) receive the background activity snapshot.
        // AIR clients keep their async task cards and their previous tracking.
        const trackTerminals = !this.capabilities.airClient || airAsyncTasks;
        let backgroundActivity: BackgroundActivity | null = null;
        const asyncTasks = new CodexBackgroundTerminalTasks(
            trackTerminals,
            sessionId,
            this.codexAcpClient.appServerClient,
            session,
            airAsyncTasks,
            (ended, wake) => backgroundActivity?.onTasksChanged(ended, wake),
        );
        backgroundActivity = new BackgroundActivity(
            session,
            () => asyncTasks.liveTaskCount,
            () => asyncTasks.reconcile(),
            {enabled: !this.capabilities.airClient},
        );
        return {asyncTasks, backgroundActivity};
    }

    private installSessionState(sessionState: SessionState): void {
        const previous = this.sessions.get(sessionState.sessionId);
        previous?.backgroundActivity.dispose();
        previous?.asyncTasks.clear();
        this.sessions.set(sessionState.sessionId, sessionState);
    }

    private getAuthProviderForAuthenticateRequest(request: acp.AuthenticateRequest): string | null {
        if (isCodexAuthRequest(request) && request.methodId === "gateway") {
            return "custom-gateway";
        }
        return null;
    }

    async loadSession(params: acp.LoadSessionRequest): Promise<LegacyLoadSessionResponse> {
        if (this.providerUpdate !== null) {
            await this.providerUpdate;
        }
        logger.log("Loading session...", {sessionId: params.sessionId});
        // Captured before the load installs a fresh SessionState: a title
        // generation started by an earlier turn on this session belongs to the
        // state being replaced, and has to settle before we answer.
        const previousTitleGen = this.sessions.get(params.sessionId)?.titleGen;
        const {
            sessionId,
            modelState,
            modeState,
            thread,
            history,
            materialized,
        } = await this.getOrCreateSessionWithHistory(params);

        try {
            await this.streamThreadHistory(sessionId, thread, history, materialized);
        } catch (err) {
            // A close during the load already closed the session.
            if (err instanceof SessionClosedDuringLoadError) {
                throw RequestError.invalidRequest(`Session ${sessionId} is closing`);
            }
            // The history pages are read after the session is installed, so a failed read closes the
            // session again. The client never gets a half-open session.
            await this.closeSession({sessionId}).catch(closeError => {
                logger.error(`Failed to close session ${sessionId} after a failed history read`, closeError);
            });
            throw err;
        }
        const loadedSession = this.getSessionState(sessionId);
        await loadedSession.asyncTasks.reconcile();
        await loadedSession.backgroundActivity.refresh({force: true});
        // A load response means "the replay is complete"; a late rename echo
        // from a still-running title generation would arrive after it.
        await previousTitleGen?.waitForIdle(TITLE_GENERATION_SETTLE_TIMEOUT_MS);

        logger.log("Session loaded", {
            sessionId: sessionId,
            modelId: modelState.currentModelId,
            availableModelCount: modelState.availableModels.length
        });
        return {
            models: modelState,
            modes: modeState,
            ...this.createSessionConfigOptionsResponse(this.getSessionState(sessionId)),
            ...this.createSessionModelMeta(this.getSessionState(sessionId)),
        };
    }

    async resumeSession(params: acp.ResumeSessionRequest): Promise<LegacyResumeSessionResponse> {
        if (this.providerUpdate !== null) {
            await this.providerUpdate;
        }
        logger.log("Resuming session...", {sessionId: params.sessionId});
        const [sessionId, modelState, modeState] = await this.getOrCreateSession(params);
        const resumedSession = this.getSessionState(sessionId);
        await resumedSession.asyncTasks.reconcile();
        await resumedSession.backgroundActivity.refresh({force: true});

        logger.log("Session resumed", {
            sessionId: sessionId,
            modelId: modelState.currentModelId,
            availableModelCount: modelState.availableModels.length
        });
        return {
            models: modelState,
            modes: modeState,
            ...this.createSessionConfigOptionsResponse(this.getSessionState(sessionId)),
            ...this.createSessionModelMeta(this.getSessionState(sessionId)),
        };
    }

    async forkSession(params: acp.ForkSessionRequest): Promise<acp.ForkSessionResponse> {
        if (this.providerUpdate !== null) {
            await this.providerUpdate;
        }
        logger.log("Forking session...", {sessionId: params.sessionId});
        try {
            const [sessionId, , modeState] = await this.tryCreateSession(params, "fork");
            logger.log("Session forked", {sourceSessionId: params.sessionId, sessionId});
            return {
                sessionId,
                modes: modeState,
                ...this.createSessionConfigOptionsResponse(this.getSessionState(sessionId)),
            };
        } catch (e) {
            const error = e instanceof Error ? e : new Error(String(e));
            await this.handleError(error);
            throw e;
        }
    }

    async listSessions(params: acp.ListSessionsRequest): Promise<acp.ListSessionsResponse> {
        logger.log("Listing sessions...", {cwd: params.cwd, cursor: params.cursor});
        await this.checkAuthorization();
        const response = await this.runWithProcessCheck(() => this.codexAcpClient.listSessions(params));
        return {
            ...response,
            sessions: response.sessions.map((session) => {
                const activeSession = this.sessions.get(session.sessionId);
                if (!activeSession || activeSession.additionalDirectories.length === 0) {
                    return session;
                }
                return {
                    ...session,
                    additionalDirectories: activeSession.additionalDirectories,
                };
            }),
        };
    }

    async closeSession(params: acp.CloseSessionRequest): Promise<acp.CloseSessionResponse> {
        logger.log("Closing session...", {sessionId: params.sessionId});
        const closeGeneration = this.bumpSessionGeneration(params.sessionId);
        const sessionState = this.sessions.get(params.sessionId);
        this.beginSessionCloseFence(params.sessionId);

        try {
            if (sessionState) {
                // Stop the reporter before the await. The session leaves the map
                // in the finally below, so a failed interrupt must not leave its
                // poll timer running against a closed session.
                sessionState.backgroundActivity.dispose();
                try {
                    await this.interruptSessionTurn(sessionState, "Close", true);
                } finally {
                    sessionState.asyncTasks.clear();
                }
            } else {
                logger.log("Close request received for unknown local session", {sessionId: params.sessionId});
            }

            const activePrompt = this.activePrompts.get(params.sessionId);
            if (activePrompt) {
                activePrompt.requestClose();
                await activePrompt.completion;
            }

            await this.runWithProcessCheck(() => this.codexAcpClient.closeSession(params.sessionId));
            logger.log("Session closed", {sessionId: params.sessionId});
        } finally {
            if (this.getSessionGeneration(params.sessionId) === closeGeneration) {
                this.sessions.delete(params.sessionId);
                this.mcpSessionStartup.close(params.sessionId);
                this.codexAcpClient.appServerClient.mcpStartup.forgetThread(params.sessionId);
                this.pendingTurnStarts.delete(params.sessionId);
                this.activePrompts.delete(params.sessionId);
                this.steeringQueues.delete(params.sessionId);
                this.goalControlGenerations.delete(params.sessionId);
            }
            this.endSessionCloseFence(params.sessionId);
        }

        return {};
    }

    async deleteSession(params: acp.DeleteSessionRequest): Promise<acp.DeleteSessionResponse> {
        logger.log("Deleting session...", {sessionId: params.sessionId});
        const sessionId = params.sessionId;
        const shouldCloseLocalSession = this.hasLocalSession(sessionId);

        this.beginSessionCloseFence(sessionId);
        try {
            if (shouldCloseLocalSession) {
                await this.closeSession({sessionId});
            } else {
                this.bumpSessionGeneration(sessionId);
            }

            await this.runWithProcessCheck(() => this.codexAcpClient.deleteSession(sessionId));
            logger.log("Session deleted", {sessionId});
        } finally {
            this.endSessionCloseFence(sessionId);
        }

        return {};
    }

    private hasLocalSession(sessionId: string): boolean {
        return this.sessions.has(sessionId)
            || this.mcpSessionStartup.isPending(sessionId)
            || this.pendingTurnStarts.has(sessionId)
            || this.activePrompts.has(sessionId)
            || this.hasPendingSessionOpen(sessionId)
            || this.sessionIsClosing(sessionId);
    }

    private hasPendingSessionOpen(sessionId: string): boolean {
        return this.sessionOpenGenerations.get(sessionId) === this.getSessionGeneration(sessionId);
    }

    async newSession(
        params: acp.NewSessionRequest,
    ): Promise<LegacyNewSessionResponse> {
        if (this.providerUpdate !== null) {
            await this.providerUpdate;
        }
        logger.log("Starting new session...");
        const [sessionId, modelState, modeState] = await this.getOrCreateSession(params);

        logger.log("New session created", {
            sessionId: sessionId,
            modelId: modelState.currentModelId,
            availableModelCount: modelState.availableModels.length
        });

        return {
            sessionId: sessionId,
            models: modelState,
            modes: modeState,
            ...this.createSessionConfigOptionsResponse(this.getSessionState(sessionId)),
            ...this.createSessionModelMeta(this.getSessionState(sessionId)),
        };
    }

    async authenticate(
        _params: acp.AuthenticateRequest,
        requestId?: acp.JsonRpcId,
    ): Promise<acp.AuthenticateResponse> {
        logger.log("Authenticate request received");
        const elicitationRequester = this.createUrlElicitationRequester(requestId);
        const isAuthenticated = await this.runWithProcessCheck(() => this.codexAcpClient.authenticate(_params, elicitationRequester));
        if (!isAuthenticated) {
            logger.log("Authenticate request failed");
            throw RequestError.invalidParams();
        }
        await this.refreshAuthState(this.getAuthProviderForAuthenticateRequest(_params));
        logger.log("Authenticate request completed");
        return { };
    }

    private createUrlElicitationRequester(requestId?: acp.JsonRpcId): UrlElicitationRequester | undefined {
        if (requestId == null || !clientSupportsUrlElicitation(this.clientCapabilities)) {
            return undefined;
        }
        let elicitationId: string | null = null;
        return {
            elicitUrl: (request) => {
                elicitationId = request.elicitationId;
                return this.connection.request(acp.methods.client.elicitation.create, {
                    mode: "url",
                    requestId,
                    ...request,
                });
            },
            completeElicitation: async () => {
                if (elicitationId === null) {
                    return;
                }
                await this.connection.notify(acp.methods.client.elicitation.complete, {
                    elicitationId,
                });
            },
        };
    }

    async logout(_params: acp.LogoutRequest): Promise<void> {
        logger.log("Logout request received");
        await this.runWithProcessCheck(() => this.codexAcpClient.logout());
        await this.refreshAuthState(null);
        logger.log("Logout request completed");
    }

    listProviders(_params: acp.ListProvidersRequest): acp.ListProvidersResponse {
        return { providers: this.codexAcpClient.listProviders() };
    }

    async setProvider(params: acp.SetProviderRequest): Promise<acp.SetProviderResponse> {
        this.codexAcpClient.setProvider(params);
        await this.enqueueProviderUpdate((client) => client.setProvider(params));
        return { };
    }

    async disableProvider(params: acp.DisableProviderRequest): Promise<acp.DisableProviderResponse> {
        this.codexAcpClient.disableProvider(params);
        if (params.providerId !== OPENAI_PROVIDER_ID) {
            return { };
        }
        await this.enqueueProviderUpdate((client) => client.disableProvider(params));
        return { };
    }

    private async enqueueProviderUpdate(apply: (client: CodexAcpClient) => void): Promise<void> {
        const previous = this.providerUpdate?.catch(() => undefined) ?? Promise.resolve();
        const update = previous.then(async () => {
            if (this.sessions.size === 0) {
                return;
            }

            const activePrompts = [...this.activePrompts.values()].map(prompt => prompt.completion);
            if (activePrompts.length > 0) {
                logger.log("Waiting for active prompts before provider restart", {count: activePrompts.length});
                await Promise.all(activePrompts);
            }

            logger.log("Restarting Codex app-server for provider update", {sessionCount: this.sessions.size});
            for (const session of this.sessions.values()) {
                session.asyncTasks.prepareForAppServerReplacement();
            }
            await this.finishAllAsyncTasks("stopped", "before the provider restart");
            const replacement = await this.restartCodexClient();
            apply(replacement);
            if (this.initializeRequest === null) {
                throw new Error("Cannot restart Codex app-server before ACP initialization");
            }
            await replacement.initialize(this.initializeRequest);
            this.codexAcpClient = replacement;
            this.availableCommands = this.createAvailableCommands(replacement);

            const resumeErrors: unknown[] = [];
            for (const session of this.sessions.values()) {
                session.asyncTasks.setAppServer(replacement.appServerClient);
                try {
                    await replacement.resumeSession({
                        sessionId: session.sessionId,
                        cwd: session.cwd,
                        additionalDirectories: session.additionalDirectories,
                        mcpServers: session.mcpServers ?? [],
                    });
                    session.authProvider = replacement.getModelProvider();
                    session.asyncTasks.refresh();
                    await session.backgroundActivity.refresh({force: true});
                    logger.log("Resumed session after provider restart", {sessionId: session.sessionId});
                } catch (error) {
                    resumeErrors.push(error);
                    logger.error(`Failed to resume session ${session.sessionId} after provider restart`, error);
                }
            }
            if (resumeErrors.length > 0) {
                throw new AggregateError(resumeErrors, `Failed to resume ${resumeErrors.length} session(s) after provider restart`);
            }
        });
        this.providerUpdate = update;
        try {
            await update;
        } finally {
            if (this.providerUpdate === update) {
                this.providerUpdate = null;
            }
        }
    }

    private captureStderr(): void {
        const state = this.codexProcessState;
        if (state === null || state.stderrProcess === state.connection.process) {
            return;
        }
        state.stderrProcess = state.connection.process;
        state.connection.process.stderr.addListener("data", (data: Buffer) => {
            state.stderr = (state.stderr + data.toString()).slice(-2 * 1024);
        });
    }

    private observeCodexProcess(): void {
        const process = this.codexProcessState?.connection.process;
        if (!process) return;
        const generation = ++this.codexProcessGeneration;
        process.once("exit", () => {
            if (generation !== this.codexProcessGeneration) return;
            void this.finishAllAsyncTasks("failed", "after the Codex process exited");
        });
    }

    private async restartCodexClient(): Promise<CodexAcpClient> {
        const state = this.codexProcessState;
        if (state === null) {
            throw new Error("Codex process state is unavailable");
        }

        const previous = state.connection;
        this.codexProcessGeneration += 1;
        const exited = previous.process.exitCode === null
            ? once(previous.process, "exit")
            : Promise.resolve();
        previous.process.stdin.end();
        const forceKill = setTimeout(() => {
            if (previous.process.exitCode === null) {
                logger.log("Codex still running 2s after provider restart; terminating process");
                previous.process.kill();
            }
        }, 2000);
        await exited;
        clearTimeout(forceKill);

        state.stderr = "";
        state.connection = startCodexConnection(state.codexPath);
        this.captureStderr();
        this.observeCodexProcess();
        return new CodexAcpClient(
            new CodexAppServerClient(state.connection.connection),
            state.config,
            state.modelProvider,
        );
    }

    /** Returns whether the auth state was read (and thus the auth status pushed). */
    private async refreshSessionsAuthState(authProvider: string | null): Promise<boolean> {
        if (this.sessions.size === 0) return false;

        const sessionsToRefresh = [...this.sessions.values()]
            .filter(sessionState => this.authProvidersMatch(sessionState.authProvider, authProvider));
        if (sessionsToRefresh.length === 0) return false;

        const authState = await this.getAuthStateForProvider(authProvider);
        for (const sessionState of sessionsToRefresh) {
            sessionState.account = authState.account;
            sessionState.authConfigured = authState.authConfigured;
        }
        return true;
    }

    /**
     * Refreshes the sessions of a provider and makes sure the connection-level
     * `authStatus` is pushed even when no session matched (the empty-screen
     * login case). Reuses the session refresh read; never adds a second one.
     */
    private async refreshAuthState(authProvider: string | null): Promise<void> {
        const refreshed = await this.refreshSessionsAuthState(authProvider);
        if (refreshed) return;
        try {
            // Only the push matters here: there is no session for the auth state to land in.
            await this.getAuthStateForProvider(authProvider ?? this.codexAcpClient.getModelProvider());
        } catch (error) {
            logger.log("Failed to refresh auth status", {error: String(error)});
        }
    }

    /**
     * Schedules the connection's first `_auth/status_update`: one account read,
     * pushed whatever it says, including `none`.
     *
     * The push must not overtake the `initialize` response. The JSON-RPC layer
     * writes that response in the microtask that resolves {@link initialize}, so
     * the read starts from a check-phase callback, which always runs after it.
     * `initialize` itself never waits for the read.
     *
     * "Unconditional" costs nothing extra here: nothing has been pushed yet on
     * this connection, so {@link setAuthStatus} cannot suppress this one.
     */
    private publishFirstAuthStatusAfterResponse(): void {
        setImmediate(() => void this.publishAuthStatusRead());
    }

    /**
     * Reads the agent-owned identity and pushes it.
     *
     * Never rejects: an unreadable source means "nothing to report", not an
     * error. The client then keeps showing the last pushed value, or "not
     * reported" when there was none.
     *
     * A read that failed because the login does not work, for example a revoked
     * token, is an answer: it pushes the `none` status, see
     * {@link isAccountReadAuthFailureError}.
     */
    private async publishAuthStatusRead(): Promise<void> {
        let authStatus: AuthStatus;
        try {
            authStatus = await this.readAgentAuthIdentity();
        } catch (error) {
            if (isAccountReadAuthFailureError(error)) {
                logger.log("The account read found that the agent needs a login", {error: String(error)});
                this.lastReadAccount = null;
                await this.setAuthStatus(fromAccount(null));
                return;
            }
            logger.log("Cannot determine auth status", {error: String(error)});
            return;
        }
        await this.setAuthStatus(authStatus);
    }

    /**
     * Builds the agent-owned auth identity. Routing the client configured
     * through the ACP `providers/*` API is invisible here: the reported state
     * is what the agent itself is logged in with. `gateway` stays reserved for
     * agent-owned gateway state — the `gateway` auth method, or a provider the
     * user configured in Codex's own config.
     */
    private async readAgentAuthIdentity(): Promise<AuthStatus> {
        const authGatewayName = this.codexAcpClient.getAuthGatewayProviderName();
        if (authGatewayName !== null) {
            return gatewayStatus(authGatewayName);
        }
        const modelProvider = await this.runWithProcessCheck(() => this.codexAcpClient.getAgentConfiguredModelProvider());
        if (!this.authProviderUsesOpenAiAccount(modelProvider)) {
            return gatewayStatus(modelProvider);
        }
        const accountResponse = await this.runWithProcessCheck(() => this.codexAcpClient.getAccount());
        this.lastReadAccount = accountResponse.account;
        return fromAccount(accountResponse.account);
    }

    /**
     * Pushes `_auth/status_update` for the freshly read account of a provider.
     * Agent-owned gateway authentication wins; a client-driven provider
     * override is ignored and the agent-owned login is reported instead.
     */
    private async publishAuthStatus(
        authProvider: string | null,
        account: Account | null,
    ): Promise<void> {
        const authGatewayName = this.codexAcpClient.getAuthGatewayProviderName();
        if (authGatewayName !== null) {
            await this.setAuthStatus(gatewayStatus(authGatewayName));
            return;
        }
        if (this.authProviderUsesOpenAiAccount(authProvider)) {
            await this.setAuthStatus(fromAccount(account));
            return;
        }
        if (this.codexAcpClient.isClientConfiguredProvider(authProvider)) {
            // The session routes through client-configured providers; the agent-owned
            // login is a separate question, so read it instead of reporting the
            // override. A failed read means "nothing to report" — it must never
            // take the session create down with it.
            await this.publishAuthStatusRead();
            return;
        }
        await this.setAuthStatus(gatewayStatus(authProvider));
    }

    /**
     * Handles the app-server `account/updated` push: the free freshness channel
     * for logins and logouts happening outside this connection.
     */
    handleAccountUpdated(notification: AccountUpdatedNotification): void {
        void this.applyAccountUpdated(notification);
    }

    /**
     * `account/updated` describes the Codex account only. It must never
     * overwrite an agent-owned gateway status, which no account event can
     * invalidate; only a gateway logout or a provider change does.
     */
    private async applyAccountUpdated(notification: AccountUpdatedNotification): Promise<void> {
        this.lastReadAccount = accountFromUpdated(notification, this.lastReadAccount);
        try {
            if (this.codexAcpClient.getAuthGatewayProviderName() !== null) {
                return;
            }
            if (this.currentAuthStatus === null) {
                // Nothing pushed yet, so the account event alone cannot tell whether
                // the agent routes through its own gateway config: read the full state.
                await this.publishAuthStatusRead();
                return;
            }
            if (this.currentAuthStatus.kind === "gateway") {
                return;
            }
            await this.setAuthStatus(fromAccountUpdated(notification, this.currentAuthStatus));
        } catch (error) {
            logger.log("Failed to apply account update to auth status", {error: String(error)});
        }
    }

    /**
     * Stores `next` and pushes `_auth/status_update`.
     *
     * A push goes out only when the payload changed. The identity is read on
     * many occasions — `initialize`, each session create, each `account/updated`
     * — and almost all of them see the login already reported.
     * Clients replace their whole state on each update and tolerate duplicates,
     * so a repeat is harmless, but it is pure noise all the same.
     *
     * The first push of a connection always goes out: nothing was reported yet,
     * so no payload can equal it.
     */
    private async setAuthStatus(next: AuthStatus): Promise<void> {
        this.authStatusVersion += 1;
        if (sameAuthStatus(this.currentAuthStatus, next)) {
            return;
        }
        this.currentAuthStatus = next;
        try {
            await this.connection.notify(AUTH_STATUS_UPDATE_METHOD, {authStatus: next});
        } catch (error) {
            logger.log("Failed to send auth status update", {error: String(error)});
        }
    }

    async setSessionMode(
        _params: acp.SetSessionModeRequest,
    ): Promise<acp.SetSessionModeResponse> {
        logger.log("Set session mode requested", {
            sessionId: _params.sessionId,
            modeId: _params.modeId
        });
        const sessionState = this.sessions.get(_params.sessionId);
        if (!sessionState) throw new Error(`Session ${_params.sessionId} not found`);

        this.applyModeChange(sessionState, _params.modeId);
        return {};
    }

    async setSessionConfigOption(params: acp.SetSessionConfigOptionRequest): Promise<acp.SetSessionConfigOptionResponse> {
        logger.log("Set session config option requested", {
            sessionId: params.sessionId,
            configId: params.configId,
        });
        const sessionState = this.sessions.get(params.sessionId);
        if (!sessionState) throw new Error(`Session ${params.sessionId} not found`);

        await this.applySessionConfigOption(sessionState, params);

        return {
            configOptions: this.createSessionConfigOptions(sessionState),
        };
    }

    private async applySessionConfigOption(sessionState: SessionState, params: acp.SetSessionConfigOptionRequest): Promise<void> {
        switch (params.configId) {
            case FAST_MODE_CONFIG_ID:
                this.applyFastModeChange(sessionState, params);
                break;
            case MODE_CONFIG_ID:
                this.applyModeChange(sessionState, this.stringConfigValue(params));
                break;
            case COLLABORATION_MODE_CONFIG_ID:
                await this.applyCollaborationModeChange(sessionState, this.stringConfigValue(params));
                break;
            case MODEL_CONFIG_ID:
                this.applyModelChange(sessionState, this.stringConfigValue(params));
                break;
            case REASONING_EFFORT_CONFIG_ID:
                this.applyReasoningEffortChange(sessionState, this.stringConfigValue(params));
                break;
            default:
                throw RequestError.invalidParams();
        }
    }

    private applyFastModeChange(sessionState: SessionState, params: acp.SetSessionConfigOptionRequest): void {
        const value = params.value;
        if (typeof value === "boolean") {
            sessionState.fastModeEnabled = value;
            return;
        }
        if (value !== FAST_MODE_ON && value !== FAST_MODE_OFF) {
            throw RequestError.invalidParams();
        }
        sessionState.fastModeEnabled = value === FAST_MODE_ON;
    }

    private stringConfigValue(params: acp.SetSessionConfigOptionRequest): string {
        if (typeof params.value !== "string") {
            throw RequestError.invalidParams();
        }
        return params.value;
    }

    private applyModeChange(sessionState: SessionState, value: string): void {
        const newMode = AgentMode.find(value);
        if (!newMode) {
            throw RequestError.invalidParams();
        }
        sessionState.agentMode = newMode;
    }

    private async applyCollaborationModeChange(sessionState: SessionState, value: string): Promise<void> {
        const mode = parseCollaborationMode(value);
        if (mode === null) {
            throw RequestError.invalidParams();
        }
        await this.codexAcpClient.setCollaborationMode(sessionState.sessionId, mode, sessionState.currentModelId);
        sessionState.collaborationMode = mode;
    }

    private applyModelChange(sessionState: SessionState, value: string): void {
        const model = sessionState.availableModels.find(m => m.id === value);
        if (!model) {
            const currentModel = ModelId.fromString(sessionState.currentModelId).model;
            if (value === currentModel) {
                return;
            }
            throw RequestError.invalidParams();
        }
        const currentEffort = ModelId.fromString(sessionState.currentModelId).effort;
        const effort = findSupportedEffort(model.supportedReasoningEfforts, currentEffort)
            ?? model.defaultReasoningEffort;
        this.applyModelAndEffort(sessionState, model, effort);
    }

    private applyReasoningEffortChange(sessionState: SessionState, value: string): void {
        const effort = findSupportedEffort(sessionState.supportedReasoningEfforts, value);
        if (!effort) {
            throw RequestError.invalidParams();
        }
        const {model} = ModelId.fromString(sessionState.currentModelId);
        sessionState.currentModelId = ModelId.create(model, effort).toString();
    }

    private applyModelAndEffort(sessionState: SessionState, model: Model, effort: ReasoningEffort): void {
        sessionState.currentModelId = ModelId.fromComponents(model, effort).toString();
        sessionState.supportedReasoningEfforts = model.supportedReasoningEfforts;
        sessionState.supportedInputModalities = model.inputModalities;
        sessionState.currentModelSupportsFast = modelSupportsFast(model);
    }

    async unstable_setSessionModel(params: LegacySetSessionModelRequest): Promise<LegacySetSessionModelResponse> {
        logger.log("Set session model requested", {
            sessionId: params.sessionId,
            modelId: params.modelId
        });
        const sessionState = this.sessions.get(params.sessionId);
        if (!sessionState) throw new Error(`Session ${params.sessionId} not found`);

        const {model: requestedModelName, effort: requestedEffort} = ModelId.fromString(params.modelId);

        const models = await this.codexAcpClient.fetchAvailableModels();
        const model = models.find(m => m.id === requestedModelName);
        if (!model) throw new Error(`Unknown model ${params.modelId}`);

        let reasoningEffort: ReasoningEffort;
        if (requestedEffort) {
            const matchedEffort = findSupportedEffort(model.supportedReasoningEfforts, requestedEffort);
            if (!matchedEffort) {
                throw new Error(`Unsupported reasoning effort ${requestedEffort} for model ${requestedModelName}`);
            }
            reasoningEffort = matchedEffort;
        } else {
            reasoningEffort = model.defaultReasoningEffort;
        }

        sessionState.availableModels = models;
        this.applyModelAndEffort(sessionState, model, reasoningEffort);

        return {};
    }

    private parseLegacySetSessionModelParams(params: Record<string, unknown>): LegacySetSessionModelRequest {
        const sessionId = params["sessionId"];
        const modelId = params["modelId"];
        if (typeof sessionId !== "string" || typeof modelId !== "string") {
            throw RequestError.invalidParams();
        }
        return {
            sessionId: sessionId,
            modelId: modelId,
        };
    }

    /**
     * Handles one incoming steering request, serialising it against any other
     * steer already in flight for the same session.
     *
     * Every session gets its own {@link SteeringQueue}: the request is enqueued
     * and awaited, so concurrent steers for one session run strictly one at a
     * time, in arrival order, and can never race to inject into — or start —
     * rival turns. Steers for different sessions use different queues and run
     * concurrently. Once the queue drains to idle it is removed from the map,
     * so no per-session entry leaks after the session goes quiet (the identity
     * check guards against deleting a queue a later request has since reused).
     *
     * @param params The target session id and the prompt to steer with.
     * @returns Whether the prompt joined the active turn ("injected"), started a
     *     new one ("startedNewTurn"), or could not be applied ("failed"); see
     *     {@link performSteeringRequest}.
     */
    async executeOrQueueSteeringRequest(params: SessionSteerRequest): Promise<SessionSteeringResponse> {
        const queue = this.getSteeringQueue(params.sessionId);
        try {
            return await queue.enqueue(params);
        } catch (error) {
            if (error instanceof RequestError) {
                throw error;
            }
            logger.error(`Steering request for session ${params.sessionId} failed`, error);
            return {outcome: "failed"};
        } finally {
            if (queue.isIdle && this.steeringQueues.get(params.sessionId) === queue) {
                this.steeringQueues.delete(params.sessionId);
            }
        }
    }

    /**
     * Returns the steering queue for a session, creating and registering it on
     * first use.
     *
     * @param sessionId The session whose steering queue is required.
     * @returns The session's existing queue, or a freshly created one.
     */
    private getSteeringQueue(sessionId: string): SteeringQueue {
        let queue = this.steeringQueues.get(sessionId);
        if (!queue) {
            queue = new SteeringQueue((params) => this.performSteeringRequest(params));
            this.steeringQueues.set(sessionId, queue);
        }
        return queue;
    }

    /**
     * Delivers a steering prompt to the session: injects it into the live turn
     * when there is one, otherwise starts a new turn.
     *
     * @param params The target session id and the prompt to steer with.
     * @returns "injected" when the prompt joined an existing turn, otherwise the
     *     outcome of starting a new turn.
     */
    private async performSteeringRequest(params: SessionSteerRequest): Promise<SessionSteeringResponse> {
        logger.log("Steering session requested", {
            sessionId: params.sessionId,
            prompt: params.prompt,
        });
        const sessionState = this.getSessionState(params.sessionId);
        this.assertSteerInputSupported(params, sessionState);

        const turnId = await this.getSteerableTurnId(sessionState);
        if (turnId) {
            const injected = await this.injectSteerIntoActiveTurn(params, turnId, sessionState);
            if (injected) {
                logger.log("Steering session injected", {sessionId: params.sessionId, turnId});
                return {outcome: "injected"};
            }
        }
        return await this.startNewTurnFromSteering(params);
    }

    /**
     * Rejects a steering prompt whose content the active model cannot accept
     * (currently: image blocks on a text-only model).
     */
    private assertSteerInputSupported(params: SessionSteerRequest, sessionState: SessionState): void {
        const hasImage = params.prompt.some(block => block.type === "image");
        if (hasImage && !sessionState.supportedInputModalities.includes("image")) {
            throw RequestError.invalidRequest("The current model does not support image input");
        }
    }

    /**
     * Attempts to inject the prompt into the given running turn.
     *
     * A failed injection is fatal only when the turn is still the session's
     * current turn and Codex reported something other than "no active turn to
     * steer". Otherwise the turn has already ended underneath us and the caller
     * should start a new turn instead.
     *
     * @returns true when the prompt was injected; false when the caller should
     *     fall back to starting a new turn.
     */
    private async injectSteerIntoActiveTurn(
        params: SessionSteerRequest,
        turnId: string,
        sessionState: SessionState,
    ): Promise<boolean> {
        try {
            await this.runWithProcessCheck(() => this.codexAcpClient.steerTurn({
                threadId: params.sessionId,
                turnId,
                prompt: params.prompt,
            }));
            return true;
        } catch (err) {
            await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
            const turnStillActive = sessionState.currentTurnId === turnId;
            if (turnStillActive && !this.isNoActiveTurnToSteerError(err)) {
                throw err;
            }
            return false;
        }
    }

    /**
     * Starts a new turn from a steering prompt when there is no live turn to
     * inject into, and returns as soon as that turn is running.
     *
     * Waits for any previous prompt to drain first, then re-checks that the
     * session is not closing — the await above is a window during which a close
     * request can arrive.
     *
     * @param params The target session id and the prompt to steer with.
     * @returns "startedNewTurn" once the turn is running; throws if the prompt
     *     fails or is cancelled before the turn starts.
     */
    private async startNewTurnFromSteering(params: SessionSteerRequest): Promise<SessionSteeringResponse> {
        await this.startNewTurnFromExternalPrompt(params, "Steering");
        return {outcome: "startedNewTurn"};
    }

    private async startGoalContinuationIfCurrent(
        sessionState: SessionState,
        sessionGeneration: number,
        goalControlGeneration: number,
        expectedGoal: ThreadGoal,
    ): Promise<void> {
        await this.startNewTurnFromExternalPrompt({
            sessionId: sessionState.sessionId,
            prompt: GOAL_CONTINUATION_PROMPT,
        }, "Goal continuation", async () => {
            if (!this.sessionPublishIsCurrent(sessionState, sessionGeneration)
                || this.goalControlGenerations.get(sessionState.sessionId) !== goalControlGeneration) {
                return false;
            }
            const currentGoal = await this.runWithProcessCheck(() => this.codexAcpClient.getGoal(sessionState.sessionId));
            return currentGoal?.status === "active"
                && currentGoal.objective === expectedGoal.objective
                && currentGoal.createdAt === expectedGoal.createdAt
                && this.goalControlGenerations.get(sessionState.sessionId) === goalControlGeneration;
        }, true);
    }

    private async startNewTurnFromExternalPrompt(
        params: acp.PromptRequest,
        source: string,
        canStart: () => Promise<boolean> = async () => true,
        autonomous = false,
    ): Promise<boolean> {
        // A prompt can outlive its turn while post-turn cleanup runs. Starting a
        // control-triggered turn during that window would run two prompts on the
        // same session, so wait for the current prompt to drain first.
        const previousPrompt = this.activePrompts.get(params.sessionId);
        await previousPrompt?.completion;
        if (this.sessionIsClosing(params.sessionId)) {
            throw RequestError.invalidRequest(`Session ${params.sessionId} is closing`);
        }
        if (!await canStart()) {
            return false;
        }

        return await new Promise<boolean>((resolve, reject) => {
            let turnStarted = false;
            const promptDone = this.prompt(params, undefined, () => {
                turnStarted = true;
                logger.log(`${source} started a new turn`, {sessionId: params.sessionId});
                // The new turn is now running. This is the success path: answer the
                // steer immediately ("a turn was started") and let prompt() finish the
                // turn in the background.
                resolve(true);
            }, autonomous);
            promptDone.then(
                (response) => {
                    if (!turnStarted && response.stopReason === "cancelled") {
                        // The prompt ended without the turn ever starting, because it
                        // was cancelled. The steer never took, so fail the request.
                        reject(RequestError.invalidRequest(`Session ${params.sessionId} was cancelled before the steering turn started`));
                    } else {
                        // Either the turn already started (this is a no-op after the
                        // resolve in the callback above), or the prompt finished
                        // without ever starting a turn and was not cancelled (e.g. a
                        // command-only turn). Both count as a successfully accepted steer.
                        resolve(turnStarted);
                    }
                },
                (error: unknown) => {
                    if (turnStarted) {
                        // The turn had already started, so the steer was already
                        // answered "startedNewTurn". This is a failure of a turn running
                        // in the background — nothing to return, just log it.
                        logger.error(`${source} prompt for session ${params.sessionId} failed`, error);
                    } else {
                        // The prompt failed before the turn started. The steer never
                        // took, so surface the failure to the caller.
                        reject(error);
                    }
                },
            );
        });
    }

    /**
     * Handles a `session/prompt` that arrives while another prompt is still
     * running on the same session (mid-turn steering from clients that send a
     * plain prompt instead of the `_session/steering` ext-method, e.g. the
     * universe-editor ACP client).
     *
     * Fork addition: taking the normal prompt path here would clear the
     * tracked turn id and issue a second `turn/start`, whose turn id Codex
     * never completes (the app-server folds the input into the already
     * running turn). The prompt's `awaitTurnCompleted` would then never
     * resolve, leaving the client's session stuck in "running" forever.
     * Instead the prompt is delivered through the steering pipeline, which
     * serialises it against any other steer in flight and injects it into the
     * live turn via `turn/steer` (or starts a fresh turn when the previous
     * one has just ended).
     *
     * Outcome mapping:
     * - "injected": the input joined the running turn, so this prompt settles
     *   together with the prompt that owns the turn — await its completion
     *   and report `end_turn`, matching how the Claude fork settles mid-turn
     *   prompts once the turn goes idle.
     * - "startedNewTurn": the turn had just ended and the steering queue
     *   opened a new one through a nested `prompt()` call, so `activePrompts`
     *   now holds that new prompt; await its completion. The
     *   `?? runningPrompt` fallback covers the window before the nested
     *   prompt has been tracked (and is what the "injected" case reads).
     * - "failed": surface an error so the client takes its error path.
     *
     * `RequestError`s thrown by the steering pipeline itself (e.g. image
     * input on a text-only model) propagate to the caller unchanged.
     *
     * Recursion is safe: `startNewTurnFromSteering` awaits the previous
     * prompt's completion (which removes it from `activePrompts`) before
     * calling `prompt()`, so the nested call never re-enters this branch.
     */
    private async promptViaSteering(
        params: acp.PromptRequest,
        runningPrompt: ActivePrompt,
    ): Promise<acp.PromptResponse> {
        logger.log("Prompt received while another prompt is running; routing through steering", {
            sessionId: params.sessionId,
        });
        const result = await this.executeOrQueueSteeringRequest({
            sessionId: params.sessionId,
            prompt: params.prompt,
        });
        if (result.outcome === "failed") {
            throw RequestError.internalError(`Mid-turn prompt for session ${params.sessionId} could not be delivered`);
        }
        const activePrompt = this.activePrompts.get(params.sessionId) ?? runningPrompt;
        await activePrompt.completion;
        return {stopReason: "end_turn"};
    }

    private isNoActiveTurnToSteerError(error: unknown): boolean {
        const messages = error instanceof Error ? [error.message] : [];
        if (typeof error === "object" && error !== null && "data" in error) {
            const data = (error as {data?: unknown}).data;
            if (typeof data === "string") {
                messages.push(data);
            } else if (typeof data === "object" && data !== null && "details" in data) {
                const details = (data as {details?: unknown}).details;
                if (typeof details === "string") {
                    messages.push(details);
                }
            }
        }
        return messages.some(message => message.toLowerCase().includes("no active turn to steer"));
    }

    private async getSteerableTurnId(sessionState: SessionState): Promise<string | null> {
        if (this.sessionIsClosing(sessionState.sessionId)) {
            return null;
        }
        if (sessionState.currentTurnId) {
            return sessionState.currentTurnId;
        }

        const pendingTurnStart = this.pendingTurnStarts.get(sessionState.sessionId);
        if (!pendingTurnStart) {
            return null;
        }
        return await pendingTurnStart.promise;
    }

    private parseSessionSteerParams(params: Record<string, unknown>): SessionSteerRequest {
        const sessionId = params["sessionId"];
        const prompt = params["prompt"];
        if (typeof sessionId !== "string" || !Array.isArray(prompt)) {
            throw RequestError.invalidParams();
        }
        return {
            sessionId: sessionId,
            prompt: prompt as acp.ContentBlock[],
        };
    }

    async setSessionTitle(params: SetSessionTitleRequest): Promise<SetSessionTitleResponse> {
        const title = typeof params.title === "string" ? params.title.trim() : "";
        if (title.length === 0) {
            throw RequestError.invalidParams();
        }
        logger.log("Set session title requested", {sessionId: params.sessionId, title});
        await this.runWithProcessCheck(() => this.codexAcpClient.setSessionName(params.sessionId, title));
        return {};
    }

    private parseSetSessionTitleParams(params: Record<string, unknown>): SetSessionTitleRequest {
        const sessionId = params["sessionId"];
        const title = params["title"];
        if (typeof sessionId !== "string" || typeof title !== "string") {
            throw RequestError.invalidParams();
        }
        return {
            sessionId: sessionId,
            title: title,
        };
    }

    /**
     * Reads the ChatGPT plan's rate-limit snapshot for the editor's
     * official-subscription usage indicator. This only sanitizes the payload —
     * normalization lives in the editor so the claude and codex forks cannot
     * drift apart. An account without subscription rate limits (API key /
     * gateway auth) is a normal outcome reported as `supported: false`, not an
     * error, so the indicator can quietly hide instead of showing a failure.
     */
    async readSubscriptionUsage(): Promise<SubscriptionUsageResponse> {
        const unsupported: SubscriptionUsageResponse = {vendor: "codex", supported: false, rateLimits: null, rateLimitsByLimitId: null, resetCredits: null};
        let response;
        try {
            // `account/rateLimits/read` answers from auth.json's account no matter which
            // model provider the turn actually bills to, so a leftover `codex login`
            // would make a custom-gateway session report the ChatGPT plan's windows.
            // Only a ChatGPT account has a subscription readout to show.
            const auth = await this.runWithProcessCheck(() => this.codexAcpClient.getAuthenticationStatus());
            if (auth.type !== "chat-gpt") {
                logger.log("Subscription usage skipped for non-subscription auth", {authType: auth.type});
                return unsupported;
            }
            response = await this.runWithProcessCheck(() => this.codexAcpClient.getRateLimits());
        } catch (err) {
            logger.log("Subscription usage unavailable", {error: String(err)});
            return unsupported;
        }
        const buckets = [response.rateLimits, ...Object.values(response.rateLimitsByLimitId ?? {})];
        const summary = response.rateLimitResetCredits;
        return {
            vendor: "codex",
            supported: buckets.some((bucket) => bucket != null && (bucket.primary !== null || bucket.secondary !== null)),
            rateLimits: response.rateLimits ?? null,
            rateLimitsByLimitId: response.rateLimitsByLimitId ?? null,
            // availableCount is a Rust u64 (ts-rs bigint) and JSON.stringify throws on bigint.
            resetCredits: summary ? {availableCount: String(summary.availableCount), credits: summary.credits} : null,
        };
    }

    /**
     * Redeems the next available rate-limit reset credit. `creditId` is omitted
     * on purpose so the backend picks; the caller retries a transient failure
     * with the SAME idempotencyKey, otherwise the retry burns a second credit.
     */
    async consumeRateLimitResetCredit(params: ConsumeResetCreditRequest): Promise<ConsumeResetCreditResponse> {
        const idempotencyKey = typeof params.idempotencyKey === "string" ? params.idempotencyKey.trim() : "";
        if (idempotencyKey.length === 0) {
            throw RequestError.invalidParams();
        }
        logger.log("Rate-limit reset credit consume requested", {idempotencyKey});
        const response = await this.runWithProcessCheck(() => this.codexAcpClient.consumeRateLimitResetCredit({idempotencyKey}));
        logger.log("Rate-limit reset credit consume outcome", {idempotencyKey, outcome: response.outcome});
        return {outcome: response.outcome};
    }

    /**
     * Rewind (回退) the conversation to just before a user message. Backed by the
     * app-server's `thread/revert` (which truncates + persists history but does
     * NOT touch files — the editor's change tracker handles file rollback). On a
     * real (non-dryRun) call we stream the truncated history back as session
     * updates: the renderer has reset its timeline and is replaying, so it
     * rebuilds cleanly. The response reports only `canRewind`; file impact stats
     * are computed editor-side since codex can't roll files back.
     */
    async rewindSession(params: RewindSessionRequest): Promise<RewindSessionResponse> {
        const {sessionId, messageId, dryRun} = params;
        logger.log("Rewind session requested", {sessionId, messageId, dryRun});
        // Verify the session is live so replay targets a subscribed thread.
        this.getSessionState(sessionId);

        if (dryRun === true) {
            const preview = await this.runWithProcessCheck(() =>
                this.codexAcpClient.readThread(sessionId),
            );
            return {canRewind: this.codexAcpClient.canRollbackTo(preview, messageId)};
        }

        const truncated = await this.runWithProcessCheck(() =>
            this.codexAcpClient.rollbackSession(sessionId, messageId),
        );
        if (truncated === undefined) {
            logger.log("Rewind found no matching anchor", {sessionId, messageId});
            return {canRewind: false};
        }
        await this.streamThreadHistory(sessionId, truncated.thread, truncated.history);
        logger.log("Rewind persisted", {sessionId, messageId});
        return {canRewind: true};
    }

    private createSessionConfigOptions(sessionState: SessionState): Array<acp.SessionConfigOption> {
        const currentModelId = ModelId.fromString(sessionState.currentModelId);
        const useRecommendedValue = clientSupportsAirCapability(
            this.clientCapabilities,
            AIR_RECOMMENDED_CONFIG_VALUE_KEY,
        );
        const currentModel = this.findCurrentModel(sessionState.availableModels, sessionState.currentModelId);
        const recommendedModelId = useRecommendedValue
            ? sessionState.availableModels.find(model => model.isDefault)?.id
            : undefined;
        const configOptions = [
            sessionState.agentMode.toConfigOption(sessionState.clientCapabilities.airClient),
            createCollaborationModeConfigOption(sessionState.collaborationMode),
            createModelConfigOption(sessionState.availableModels, currentModelId.model, recommendedModelId),
        ];
        if (sessionState.supportedReasoningEfforts.length > 0) {
            configOptions.push(
                createReasoningEffortConfigOption(
                    sessionState.supportedReasoningEfforts,
                    currentModelId.effort,
                    useRecommendedValue ? currentModel?.defaultReasoningEffort : undefined,
                ),
            );
        }
      if (sessionState.currentModelSupportsFast) {
        configOptions.push(createFastModeConfigOption(
          sessionState.fastModeEnabled,
          this.booleanConfigOptionsSupported,
        ));
      }
        return configOptions;
    }

    private createSessionConfigOptionsResponse(sessionState: SessionState): {
        configOptions?: Array<acp.SessionConfigOption>;
    } {
        if (!this.isSessionConfigEnabled()) {
            return {};
        }
        return {
            configOptions: this.createSessionConfigOptions(sessionState),
        };
    }

    private isSessionConfigEnabled(): boolean {
        // Temporarily disabled for JB IDEs 2026.1 due to issues in session_config (LLM-28118)
        return !isJetBrains2026_1Client(this.clientInfo);
    }

    private publishAvailableCommandsAsync(sessionState: SessionState, sessionGeneration: number): void {
        void this.publishAvailableCommands(sessionState, sessionGeneration);
    }

    private async publishAvailableCommands(sessionState: SessionState, sessionGeneration: number): Promise<void> {
        await this.availableCommands.publish(
            sessionState,
            () => this.sessionPublishIsCurrent(sessionState, sessionGeneration),
        );
    }

    private publishCurrentGoalAsync(sessionState: SessionState, sessionGeneration: number): void {
        void this.publishCurrentGoalBestEffort(sessionState, sessionGeneration, true);
    }

    private publishAsyncTasksAsync(sessionState: SessionState, sessionGeneration: number): void {
        if (!this.sessionPublishIsCurrent(sessionState, sessionGeneration)) return;
        sessionState.asyncTasks.refresh();
    }

    private async publishCurrentGoalBestEffort(
        sessionState: SessionState,
        sessionGeneration: number,
        force: boolean,
    ): Promise<void> {
        try {
            await this.publishCurrentGoal(sessionState, sessionGeneration, force);
        } catch (err) {
            logger.error(`Failed to publish current goal for session ${sessionState.sessionId}`, err);
        }
    }

    private async publishCurrentGoal(
        sessionState: SessionState,
        sessionGeneration: number,
        force: boolean,
    ): Promise<void> {
        const requestRevision = ++sessionState.goalRevision;
        const goal = await this.runWithProcessCheck(() => this.codexAcpClient.getGoal(sessionState.sessionId));
        const snapshot = goal === null ? null : toThreadGoalSnapshot(goal);
        if (!this.sessionPublishIsCurrent(sessionState, sessionGeneration)
            || sessionState.goalRevision !== requestRevision) {
            return;
        }
        await this.publishGoalSnapshot(sessionState, snapshot, force, false);
    }

    private sessionPublishIsCurrent(sessionState: SessionState, sessionGeneration: number): boolean {
        return this.sessions.get(sessionState.sessionId) === sessionState
            && this.getSessionGeneration(sessionState.sessionId) === sessionGeneration
            && !this.sessionIsClosing(sessionState.sessionId);
    }

    private async publishGoalSnapshot(
        sessionState: SessionState,
        snapshot: ThreadGoalSnapshot | null,
        force: boolean,
        incrementRevision = true,
    ): Promise<void> {
        if (incrementRevision) {
            sessionState.goalRevision += 1;
        }
        if (!force && sameThreadGoalSnapshot(sessionState.currentGoal, snapshot)) {
            return;
        }
        sessionState.currentGoal = snapshot;
        const update = goalSessionInfoUpdate(snapshot, sessionState.clientCapabilities.airClient);
        if (update === null) return;
        await new ACPSessionConnection(this.connection, sessionState.sessionId).update(update);
    }

    private findCurrentModel(models: Model[], currentModelId: string): Model | undefined {
        const modelId = ModelId.fromString(currentModelId);
        return models.find(m => m.id === modelId.model);
    }

    /**
     * universe-editor extension: append the client's `_meta.extraModels` to the
     * app-server catalogue so a gateway user's models are selectable at all —
     * they reach `createModelConfigOption`'s options and pass `applyModelChange`'s
     * membership check. See ExtraModels.ts for the full rationale. Applied on
     * every session open (new / resume / load) because each rebuilds the picker
     * from scratch; skipping resume would make the models vanish on reopen.
     */
    private withExtraModels(models: Model[], currentModelId: string, meta: unknown): Model[] {
        return appendExtraModels(
            models,
            readExtraModelsMeta(meta),
            ModelId.fromString(currentModelId).effort,
            readExtraModelEffortMeta(meta),
        );
    }

    /**
     * universe-editor extension: does the session's model come from the app-server
     * catalogue (`model/list`), i.e. does codex know its context window?
     *
     * MUST be passed the RAW catalogue, before `withExtraModels` mixes in the
     * client's injected ids — after that the two are indistinguishable, which is
     * the whole reason the client cannot answer this itself. Reported back via
     * `_meta.codex.modelKnownInCatalog` on session open so the editor stops
     * telling users to declare `maxInputTokens` for models codex already knows;
     * see createSessionModelMeta.
     */
    private isModelInCatalogue(catalogueModels: Model[], currentModelId: string): boolean {
        return this.findCurrentModel(catalogueModels, currentModelId) !== undefined;
    }

    /**
     * universe-editor extension: session-open response `_meta` carrying the
     * catalogue verdict above. Namespaced under `codex` because it is a
     * fork-specific fact the claude fork has no analogue for.
     */
    private createSessionModelMeta(sessionState: SessionState): {
        _meta: {[key: string]: unknown};
    } {
        return {
            _meta: {
                codex: {modelKnownInCatalog: sessionState.modelKnownInCatalog},
            },
        };
    }

    private createModelState(availableModels: Model[], selectedModelId: string): LegacySessionModelState {
        const allowedModels = availableModels
            .flatMap((model) =>
                model.supportedReasoningEfforts.map((effort) => ({
                    modelId: ModelId.fromComponents(model, effort.reasoningEffort).toString(),
                    name: `${formatModelDisplayName(model.displayName)} (${effort.reasoningEffort})`,
                    description: `${model.description} ${effort.description}`,
                }))
            );
        return {
            availableModels: allowedModels,
            currentModelId: selectedModelId,
        }
    }

    private async getOrCreateSessionWithHistory(
        request: acp.LoadSessionRequest
    ): Promise<{
        sessionId: SessionId;
        modelState: LegacySessionModelState;
        modeState: SessionModeState;
        thread: Thread;
        history: AsyncIterable<ThreadItem[]>;
        materialized: boolean;
    }> {
        const requestedSessionGeneration = this.beginSessionOpen(request.sessionId);
        const loadStartedAt = performance.now();
        const graceLeftMs = () => ACCOUNT_READ_LOAD_GRACE_MS - (performance.now() - loadStartedAt);
        const authStatusVersionAtStart = this.authStatusVersion;
        // The account read can wait for a network call of the app-server, so it runs while
        // `thread/resume` reads the rollout. A login with the default auth request can change
        // the provider of the resume, so the login keeps the order.
        const authorization = this.defaultAuthRequest
            ? Promise.resolve(await this.checkAuthorization())
            : this.checkAuthorization();
        // The load awaits the result below. This stops an unhandled rejection while `thread/resume` runs.
        authorization.catch(() => {});
        const requestedMcpServers = request.mcpServers ?? [];
        const mcpServerStartupVersion = requestedMcpServers.length > 0
            ? this.codexAcpClient.getMcpServerStartupVersion()
            : null;

        logger.log(`Load existing session: ${request.sessionId}...`);
        let subscribed = false;
        let sessionMetadata: SessionMetadataWithThread;
        let knownAccount: KnownAccount | "pending";
        try {
            try {
                sessionMetadata = await this.runWithProcessCheck(() =>
                    this.codexAcpClient.loadSession(request, () => {
                        subscribed = true;
                    })
                );
            } catch (err) {
                // An auth error that is known within the grace time comes first, as it did when the check ran
                // before `thread/resume`. A read that is still pending does not hold back the resume error.
                await settledWithin(authorization, graceLeftMs());
                throw err;
            }
            knownAccount = await settledWithin(authorization, graceLeftMs());
        } catch (err) {
            if (subscribed) {
                await this.cleanupStaleSessionOpen(request.sessionId, requestedSessionGeneration);
            }
            throw err;
        }

        const {sessionId, currentModelId, models: catalogueModels, thread} = sessionMetadata;
        const models = this.withExtraModels(catalogueModels, currentModelId, request._meta);
        const authProvider = sessionMetadata.modelProvider ?? this.codexAcpClient.getModelProvider();
        let authState: ActiveAuthState;
        try {
            authState = await this.getAuthStateForProvider(authProvider, knownAccount === "pending" ? "unavailable" : knownAccount);
        } catch (err) {
            if (subscribed) {
                await this.cleanupStaleSessionOpen(request.sessionId, requestedSessionGeneration);
            }
            throw err;
        }
        if (!this.sessionOpenCanInstall(sessionId, requestedSessionGeneration)) {
            subscribed = false;
            await this.closeStaleSessionOpen(sessionId, requestedSessionGeneration);
        }
        const sessionMcpServers = this.resolveSessionMcpServers(requestedMcpServers, true);
        const currentModel = this.findCurrentModel(models, currentModelId);
        const currentModelSupportsFast = modelSupportsFast(currentModel);
        const activity = this.createSessionActivity(sessionId);
        const sessionState: SessionState = {
            sessionId: sessionId,
            currentModelId: currentModelId,
            availableModels: models,
            supportedReasoningEfforts: currentModel?.supportedReasoningEfforts ?? [],
            supportedInputModalities: currentModel?.inputModalities ?? ["text", "image"],
            agentMode: AgentMode.getInitialAgentMode(),
            collaborationMode: sessionMetadata.collaborationMode,
            currentTurnId: null,
            lastTokenUsage: null,
            totalTokenUsage: null,
            subagentTokenUsage: new Map(),
            subagentParentItemByThreadId: new Map(),
            subagentRunByThreadId: new Map(),
            modelContextWindow: null,
            modelKnownInCatalog: this.isModelInCatalogue(catalogueModels, currentModelId),
            rateLimits: null,
            account: authState.account,
            authConfigured: authState.authConfigured,
            authProvider: authProvider,
            cwd: request.cwd,
            additionalDirectories: sessionMetadata.additionalDirectories,
            mcpServers: requestedMcpServers,
            fastModeEnabled: sessionMetadata.currentServiceTier === "fast",
            currentModelSupportsFast: currentModelSupportsFast,
            sessionMcpServers: sessionMcpServers,
            clientCapabilities: this.capabilities,
            goalRevision: 0,
            sessionTitle: null,
            sessionTitleSource: "unset",
            subagents: new CodexSubagentEventRouter(
                sessionId,
                clientSupportsSubagents(this.clientCapabilities),
                new ACPSessionConnection(this.connection, sessionId),
                childSessionId => this.reportingConnection.reports.releaseOpen(childSessionId),
            ),
            asyncTasks: activity.asyncTasks,
            backgroundActivity: activity.backgroundActivity,
            compactions: new CodexSessionCompactions(),
            toolCallReports: this.reportingConnection.reports,
        };
        sessionState.titleGen = new TitleGenerator(
            this.codexAcpClient.appServerClient,
            sessionId,
            sessionState.cwd,
            () => sessionState.sessionTitleSource,
        );
        this.installSessionState(sessionState);
        if (knownAccount === "pending") {
            this.applyLateAccountRead(sessionState, authorization, authStatusVersionAtStart);
        }
        subscribed = false;

        if (requestedMcpServers.length > 0 && mcpServerStartupVersion !== null) {
            this.mcpSessionStartup.begin(sessionId, requestedMcpServers, mcpServerStartupVersion, {publish: true});
        }

        await this.publishAvailableCommands(sessionState, requestedSessionGeneration);
        await this.publishCurrentGoalBestEffort(sessionState, requestedSessionGeneration, true);
        const sessionModelState: LegacySessionModelState = this.createModelState(models, currentModelId);
        const sessionModeState: SessionModeState =
            sessionState.agentMode.toSessionModeState(sessionState.clientCapabilities.airClient);

        return {
            sessionId: sessionId,
            modelState: sessionModelState,
            modeState: sessionModeState,
            thread: thread,
            history: sessionMetadata.history,
            materialized: sessionMetadata.materialized,
        };
    }

    /**
     * Sends the history of a loaded session one page of items at a time. The
     * adapter keeps only the current page, not the whole history.
     */
    private async streamThreadHistory(
        sessionId: string,
        thread: Thread,
        history: AsyncIterable<ThreadItem[]>,
        materialized = true,
    ): Promise<void> {
        const session = new ACPSessionConnection(this.connection, sessionId);
        const sessionState = this.getSessionState(sessionId);
        const generation = this.getSessionGeneration(sessionId);
        const isOpen = () => this.getSessionGeneration(sessionId) === generation;
        const pages = history[Symbol.asyncIterator]();
        const first = await pages.next();
        const firstPage = first.done ? [] : first.value;
        // The first user message of the first page names the session.
        await this.publishThreadHistoryTitle(session, sessionState, thread, firstPage);
        const itemPages = untilSessionClose(pagesStartingWith(firstPage, pages), isOpen);
        // An unmaterialized thread has no persisted turns to query: paging it
        // would only earn an app-server "not materialized yet" error.
        const interruptedTurnTails = materialized
            ? await this.codexAcpClient.interruptedTurnTailItemIds(sessionId)
            : new Set<string>();
        // fork: the typed history has no trace of the request_user_input pairs,
        // so their question cards come back from the rollout (see
        // readRequestUserInputReplay). A read failure costs the cards, not the
        // session.
        const userInputReplay = await readRequestUserInputReplay(thread);
        const budget: ReplayBudgetState = {sentBytes: 0, sentCount: 0, truncated: false};
        if (clientSupportsSubagents(this.clientCapabilities)) {
            await this.streamNativeThreadHistory(
                sessionId,
                itemPages,
                sessionState,
                new Set([sessionId]),
                new Set(),
                isOpen,
                interruptedTurnTails,
                budget,
                userInputReplay,
            );
        } else {
            const generations = new Map<string, number>();
            const replayedChildren = new Set<string>();
            // Fork addition: how long each replayed sub-agent ran, accumulated across the turn
            // ranges the two walkers cover, so a thread whose turns are split between them still
            // ends with its full duration on the card.
            const replayedRunMs = new Map<string, number>();
            for await (const items of itemPages) {
                for (const item of items) {
                    if (!isOpen()) throw new SessionClosedDuringLoadError();
                    if (!await this.streamHistoryItem(
                        session,
                        sessionId,
                        item,
                        sessionState,
                        interruptedTurnTails,
                        budget,
                        userInputReplay,
                    )) {
                        return;
                    }
                    // Fork addition: the work of the sub-agent whose activity card just went out,
                    // for a client that reads the trail without native subagent sessions. Each
                    // `started` activity is one turn of the child thread, as in the native replay.
                    // A thread a collaboration spawn already replayed in full is skipped: that
                    // replay covers every turn of it.
                    if (this.capabilities.subagentTranscript
                        && item.type === "subAgentActivity"
                        && item.kind === "started"
                        && !isRootAgentPath(item.agentPath)
                        && !replayedChildren.has(item.agentThreadId)) {
                        const generation = (generations.get(item.agentThreadId) ?? 0) + 1;
                        generations.set(item.agentThreadId, generation);
                        if (!await this.streamLegacyChildHistory(
                            session,
                            sessionId,
                            item.id,
                            item.agentThreadId,
                            generation,
                            sessionState,
                            budget,
                            isOpen,
                            replayedRunMs,
                        )) {
                            return;
                        }
                    }
                    // Fork addition: the work of the threads a collaboration spawned, under the
                    // card of the spawn, for the same client. The app-server names those threads
                    // in the spawn item of the history.
                    if (this.capabilities.subagentTranscript
                        && item.type === "collabAgentToolCall"
                        && item.tool === "spawnAgent") {
                        for (const childThreadId of item.receiverThreadIds) {
                            if (childThreadId === ""
                                || childThreadId === sessionId
                                || replayedChildren.has(childThreadId)) {
                                continue;
                            }
                            replayedChildren.add(childThreadId);
                            if (!await this.streamLegacyCollaborationHistory(
                                session,
                                sessionId,
                                item.id,
                                childThreadId,
                                // The activity branch replays the leading turns of a thread that
                                // it also names: the collaboration replay continues after them.
                                generations.get(childThreadId) ?? 0,
                                sessionState,
                                budget,
                                isOpen,
                                replayedRunMs,
                            )) {
                                return;
                            }
                        }
                    }
                }
            }
        }
        await this.streamRemainingUserInputCards(session, sessionId, userInputReplay, budget);
    }

    /*
     * Fork addition: byte budget of one history replay. The budget is charged
     * per update by {@link streamCappedHistoryUpdate} and spans the whole
     * replay, including the nested native subagent histories.
     */

    /**
     * fork-only: `interruptedTurnTails` holds the last item id of every turn of
     * this thread whose status is `interrupted`. The rollout records an
     * interruption as a synthetic `<turn_aborted>` user response_item that
     * thread/resume and thread/items/list do not reconstruct, so the replay can
     * only restore the interruption trace by emitting the same marker the editor
     * appends live on cancel, right after that turn's last item. No messageId:
     * the marker anchors nothing, and the editor's replay filter matches it by
     * text when a retracted (zero-output) cancel needs it skipped.
     *
     * Returns false once the replay byte budget is exhausted, so the caller
     * stops reading and shipping the rest of the history.
     */
    private async streamHistoryItem(
        session: ACPSessionConnection,
        sessionId: string,
        item: ThreadItem,
        sessionState: SessionState,
        interruptedTurnTails: ReadonlySet<string>,
        budget: ReplayBudgetState,
        userInputReplay: RequestUserInputReplay,
    ): Promise<boolean> {
        const cards = userInputReplay.takeBefore(historyAnchorKey(item));
        if (!await this.streamUserInputCards(session, sessionId, cards, budget)) return false;
        const updates = await this.createHistoryUpdates(item, sessionState);
        if (interruptedTurnTails.has(item.id)) {
            updates.push(createUserMessageChunk({
                type: "text",
                text: "[Request interrupted by user]",
            }));
        }
        for (const update of updates) {
            if (!await this.streamCappedHistoryUpdate(session, sessionId, update, budget)) return false;
        }
        return true;
    }

    /*
     * Fork addition: replay a request_user_input question card. The rollout holds
     * the pair the typed history dropped (see readRequestUserInputReplay); the two
     * updates are the same ones the live session published, charged against the
     * same replay byte budget as every other replayed update.
     */
    private async streamUserInputCards(
        session: ACPSessionConnection,
        sessionId: string,
        cards: ReplayedUserInputCard[],
        budget: ReplayBudgetState,
    ): Promise<boolean> {
        for (const card of cards) {
            for (const update of createReplayedUserInputUpdates(card)) {
                if (!await this.streamCappedHistoryUpdate(session, sessionId, update, budget)) return false;
            }
        }
        return true;
    }

    private async streamRemainingUserInputCards(
        session: ACPSessionConnection,
        sessionId: string,
        userInputReplay: RequestUserInputReplay,
        budget: ReplayBudgetState,
    ): Promise<void> {
        await this.streamUserInputCards(session, sessionId, userInputReplay.takeRemaining(), budget);
    }

    /*
     * Fork addition: ship replayed history under a byte budget. Without this a
     * long build-and-test thread re-ships its whole corpus (hundreds of command
     * outputs plus whole-file diffs) on every resume, which OOMs the editor's
     * renderer — main has to encode and clone every byte on the way there, so
     * the renderer's own ingestion budget can't save it. Mirrors the claude
     * fork's MAIN_REPLAY_*_CAP_BYTES bound in acp-agent.ts.
     *
     * Returns false when this update did not fit: the caller stops the replay.
     */
    private async streamCappedHistoryUpdate(
        session: ACPSessionConnection,
        sessionId: string,
        update: UpdateSessionEvent,
        budget: ReplayBudgetState,
        totalCapBytes = REPLAY_TOTAL_CAP_BYTES,
    ): Promise<boolean> {
        if (budget.truncated) return false;
        const capped = capReplayUpdate(update);
        if (budget.sentBytes + capped.bytes > totalCapBytes) {
            budget.truncated = true;
            logger.log(
                `replay: truncated history for ${sessionId} after ${budget.sentCount} updates `
                + `(${budget.sentBytes} bytes; next update ${capped.bytes} bytes would exceed the ${totalCapBytes} byte cap)`,
            );
            // Stop rather than fail the resume: the session still opens with
            // its earlier turns intact. Say so instead of dropping the tail
            // silently — this is history the user reads. Same shape as the
            // claude fork's truncation notice.
            await session.update({
                sessionUpdate: "agent_message_chunk",
                content: {
                    type: "text",
                    text: "History replay truncated: the rest of this session's history exceeds the "
                        + "replay size limit.",
                },
            });
            return false;
        }
        budget.sentBytes += capped.bytes;
        budget.sentCount += 1;
        await session.update(capped.update);
        return true;
    }

    private async streamNativeThreadHistory(
        sessionId: string,
        itemPages: AsyncIterable<ThreadItem[]>,
        sessionState: SessionState,
        ancestry: Set<string>,
        unreadableChildren: Set<string>,
        isOpen: () => boolean,
        interruptedTurnTails: ReadonlySet<string>,
        budget: ReplayBudgetState,
        userInputReplay: RequestUserInputReplay,
    ): Promise<void> {
        const session = new ACPSessionConnection(this.connection, sessionId);
        const announced = new Map<string, {generation: number; sessionId: string; terminal: boolean}>();
        for await (const items of itemPages) {
            for (const item of items) {
                if (!isOpen()) throw new SessionClosedDuringLoadError();
                if (item.type === "subAgentActivity") {
                    const activityKind = item.kind as string;
                    if (activityKind === "started") {
                        const previous = announced.get(item.agentThreadId);
                        if (previous && !previous.terminal) continue;
                        const generation = (previous?.generation ?? 0) + 1;
                        const childSessionId = generation === 1
                            ? item.agentThreadId
                            : `${item.agentThreadId}:generation:${generation}`;
                        const name = nameFromAgentPath(item.agentPath, `Agent ${item.agentThreadId.slice(-8)}`);
                        await session.update({
                            sessionUpdate: "subagent_spawned",
                            subagentSessionId: childSessionId,
                            name,
                            task: `Delegated task for ${name}`,
                            capabilities: {},
                        });
                        announced.set(item.agentThreadId, {generation, sessionId: childSessionId, terminal: false});
                        if (!ancestry.has(item.agentThreadId) && !unreadableChildren.has(item.agentThreadId)) {
                            // Each generation of a child is one turn of the child thread. The
                            // adapter reads only the items of that turn, one page at a time.
                            let childItems: AsyncIterable<ThreadItem[]> | null = null;
                            try {
                                childItems = await this.codexAcpClient.readSessionTurnItems(item.agentThreadId, generation - 1);
                            }
                            catch (error) {
                                unreadableChildren.add(item.agentThreadId);
                                logger.error(`Failed to read subagent history ${item.agentThreadId}`, error);
                            }
                            if (childItems) {
                                const commandIds = new Set<string>();
                                try {
                                    await this.streamNativeThreadHistory(
                                        childSessionId,
                                        withCommandIds(untilSessionClose(childItems, isOpen), commandIds),
                                        sessionState,
                                        new Set([...ancestry, item.agentThreadId]),
                                        unreadableChildren,
                                        isOpen,
                                        interruptedTurnTails,
                                        budget,
                                        // A child reads its own rollout; the parent's cards
                                        // must not anchor on the child's items.
                                        RequestUserInputReplay.empty(),
                                    );
                                }
                                catch (error) {
                                    if (error instanceof SessionClosedDuringLoadError) throw error;
                                    // The child pages are read lazily. A child that fails midway keeps what it sent.
                                    unreadableChildren.add(item.agentThreadId);
                                    logger.error(`Failed to read subagent history ${item.agentThreadId}`, error);
                                }
                                try {
                                    await sessionState.asyncTasks.recover(
                                        item.agentThreadId,
                                        childSessionId,
                                        commandIds,
                                    );
                                } catch (error) {
                                    logger.error(`Failed to restore background terminals for ${item.agentThreadId}`, error);
                                }
                            }
                        }
                    }
                    else if (activityKind === "completed" || activityKind === "interrupted") {
                        const child = announced.get(item.agentThreadId);
                        if (!child) {
                            const name = nameFromAgentPath(item.agentPath, `Agent ${item.agentThreadId.slice(-8)}`);
                            await session.update({
                                sessionUpdate: "subagent_spawned",
                                subagentSessionId: item.agentThreadId,
                                name,
                                task: `Delegated task for ${name}`,
                                capabilities: {},
                            });
                            announced.set(item.agentThreadId, {
                                generation: 1,
                                sessionId: item.agentThreadId,
                                terminal: false,
                            });
                            continue;
                        }
                        if (child.terminal) continue;
                        await session.update({
                            sessionUpdate: "subagent_state_update",
                            subagentSessionId: child.sessionId,
                            state: activityKind === "completed" ? "completed" : "cancelled",
                        });
                        child.terminal = true;
                    }
                    continue;
                }
                // The activity items above replay the lifecycle of a spawn. A control call is a tool call, as in the live session.
                if (item.type === "collabAgentToolCall" && item.tool === "spawnAgent") continue;
                if (!await this.streamHistoryItem(session, sessionId, item, sessionState, interruptedTurnTails, budget, userInputReplay)) {
                    return;
                }
            }
        }
        for (const child of announced.values()) {
            if (child.terminal) continue;
            await session.update({
                sessionUpdate: "subagent_state_update",
                subagentSessionId: child.sessionId,
                state: "disconnected",
            });
        }
    }

    /*
     * Fork addition: the history of one generation of a sub-agent, for a client that reads the
     * trail without native subagent sessions. The equivalent of `streamNativeThreadHistory` for
     * that client: the items go on the root session, attributed to the activity card that spawned
     * the thread, and they share the replay byte budget of the thread. Returns false when the
     * budget is spent: the caller stops the replay.
     *
     * A child that cannot be read costs its own trail, not the session.
     */
    private async streamLegacyChildHistory(
        session: ACPSessionConnection,
        sessionId: string,
        parentToolCallId: string,
        childThreadId: string,
        generation: number,
        sessionState: SessionState,
        budget: ReplayBudgetState,
        isOpen: () => boolean,
        replayedRunMs: Map<string, number>,
    ): Promise<boolean> {
        const child = await this.readChildTurn(childThreadId, generation - 1);
        if (child === null) return true;
        if (!await this.streamChildTurn(
            session,
            sessionId,
            parentToolCallId,
            childThreadId,
            child.items,
            sessionState,
            budget,
            isOpen,
        )) {
            return false;
        }
        const durationMs = turnDurationMs(child.turn);
        if (durationMs === null) return true;
        return await this.publishSubagentRunDuration(
            session,
            sessionId,
            parentToolCallId,
            childThreadId,
            durationMs,
            budget,
            replayedRunMs,
        );
    }

    /*
     * Fork addition: everything a spawned collaboration thread did, for a client that reads the
     * trail without native subagent sessions. The thread outlives its spawn: Codex adds turns to
     * it when the agent sends it more input, and every one of them belongs under the spawn card.
     * `firstTurn` skips the turns the activity branch already replayed for the same thread, so no
     * turn of a thread is replayed twice. A turn that cannot be read stops the trail of that
     * thread, not the session. The turns are read one by one, which costs one metadata read per
     * turn: a collaboration thread holds a handful of turns, and the budget ends a long trail.
     */
    private async streamLegacyCollaborationHistory(
        session: ACPSessionConnection,
        sessionId: string,
        parentToolCallId: string,
        childThreadId: string,
        firstTurn: number,
        sessionState: SessionState,
        budget: ReplayBudgetState,
        isOpen: () => boolean,
        replayedRunMs: Map<string, number>,
    ): Promise<boolean> {
        let runMs = 0;
        let runKnown = false;
        for (let index = firstTurn; ; index++) {
            const child = await this.readChildTurn(childThreadId, index);
            if (child === null) break;
            if (!await this.streamChildTurn(
                session,
                sessionId,
                parentToolCallId,
                childThreadId,
                child.items,
                sessionState,
                budget,
                isOpen,
            )) {
                return false;
            }
            const durationMs = turnDurationMs(child.turn);
            if (durationMs !== null) {
                runKnown = true;
                runMs += durationMs;
            }
        }
        if (!runKnown) return true;
        return await this.publishSubagentRunDuration(
            session,
            sessionId,
            parentToolCallId,
            childThreadId,
            runMs,
            budget,
            replayedRunMs,
        );
    }

    /*
     * Fork addition: how long a replayed sub-agent ran, on the card that owns its thread, the way
     * the live session reports it when the child's turn ends. The walkers cover different turn
     * ranges of one thread, so the published value is the running total for the thread and not the
     * last range alone. It is charged against the same replay budget as every other replayed
     * update. `startedAtMs` stays out: a replayed card is settled, it shows the duration only.
     */
    private async publishSubagentRunDuration(
        session: ACPSessionConnection,
        sessionId: string,
        parentToolCallId: string,
        childThreadId: string,
        durationMs: number,
        budget: ReplayBudgetState,
        replayedRunMs: Map<string, number>,
    ): Promise<boolean> {
        const totalMs = (replayedRunMs.get(childThreadId) ?? 0) + durationMs;
        replayedRunMs.set(childThreadId, totalMs);
        return await this.streamCappedHistoryUpdate(session, sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: parentToolCallId,
            _meta: {
                "_universe/subagentTiming": {durationMs: totalMs},
            },
        }, budget);
    }

    private async readChildTurn(
        childThreadId: string,
        index: number,
    ): Promise<{items: AsyncIterable<ThreadItem[]>; turn: Turn} | null> {
        try {
            return await this.codexAcpClient.readSessionTurn(childThreadId, index);
        }
        catch (error) {
            logger.error(`Failed to read subagent history ${childThreadId}`, error);
            return null;
        }
    }

    private async streamChildTurn(
        session: ACPSessionConnection,
        sessionId: string,
        parentToolCallId: string,
        childThreadId: string,
        childItems: AsyncIterable<ThreadItem[]>,
        sessionState: SessionState,
        budget: ReplayBudgetState,
        isOpen: () => boolean,
    ): Promise<boolean> {
        try {
            for await (const items of untilSessionClose(childItems, isOpen)) {
                for (const item of items) {
                    if (!isOpen()) throw new SessionClosedDuringLoadError();
                    if (!isChildTranscriptItem(item)) continue;
                    for (const update of await this.createHistoryUpdates(item, sessionState)) {
                        if (!await this.streamCappedHistoryUpdate(
                            session,
                            sessionId,
                            stampChildParentToolCallId(update, parentToolCallId),
                            budget,
                        )) {
                            return false;
                        }
                    }
                }
            }
        }
        catch (error) {
            if (error instanceof SessionClosedDuringLoadError) throw error;
            // The child pages are read lazily: a child that fails midway keeps what it sent.
            logger.error(`Failed to read subagent history ${childThreadId}`, error);
        }
        return true;
    }

    private async publishThreadHistoryTitle(
        session: ACPSessionConnection,
        sessionState: SessionState,
        thread: Thread,
        firstItems: ThreadItem[],
    ): Promise<void> {
        const explicitTitle = normalizeSessionTitle(thread.name);
        if (explicitTitle) {
            sessionState.sessionTitle = explicitTitle;
            sessionState.sessionTitleSource = "explicit";
            sessionState.titleGen?.markExistingTitle();
            await session.update({
                sessionUpdate: "session_info_update",
                title: explicitTitle,
            });
            return;
        }

        const historyTitle = this.findFirstUserMessageTitle(firstItems)
            ?? normalizeSessionTitle(thread.preview);
        await this.publishFallbackSessionTitle(sessionState, historyTitle);
    }

    private findFirstUserMessageTitle(items: ThreadItem[]): string | null {
        for (const item of items) {
            if (item.type !== "userMessage") continue;
            const title = normalizeSessionTitle(item.content
                .filter((input): input is Extract<UserInput, {type: "text"}> => input.type === "text")
                .map(input => input.text)
                .join(" "));
            if (title) return title;
        }
        return null;
    }

    private async publishFallbackSessionTitle(
        sessionState: SessionState,
        title: string | null,
    ): Promise<void> {
        if (sessionState.sessionTitleSource !== "unset" || !title) return;
        sessionState.sessionTitle = title;
        sessionState.sessionTitleSource = "fallback";
        const session = new ACPSessionConnection(this.connection, sessionState.sessionId);
        await session.update({
            sessionUpdate: "session_info_update",
            title,
        });
    }

    private async publishAgentFileChangeReport(
        sessionState: SessionState,
        turnId: string | null,
        request: AgentFileChangeReportRequest,
        unavailableReason: AgentFileChangeReportUnavailableReason,
        turnDiff: string,
        workspace: AgentFileChangeWorkspace,
    ): Promise<void> {
        let report: AgentFileChangeReport;
        try {
            report = turnId === null
                ? createUnavailableAgentFileChangeReport(request.requestId, unavailableReason)
                : createReportedAgentFileChangeReport(request.requestId, turnDiff, workspace);
        } catch (error) {
            logger.error(
                error instanceof AgentFileChangeReportError
                    ? "Agent file-change report unavailable"
                    : "Agent file-change report failed unexpectedly",
                error,
            );
            report = createUnavailableAgentFileChangeReport(
                request.requestId,
                error instanceof AgentFileChangeReportError ? error.reason : "providerError",
            );
        }
        try {
            const session = new ACPSessionConnection(this.connection, sessionState.sessionId);
            await session.update({
                sessionUpdate: "session_info_update",
                _meta: {
                    [JETBRAINS_META_KEY]: {
                        [AIR_META_KEY]: {
                            [AIR_EXTENSION_VERSION_KEY]: AIR_EXTENSION_VERSION,
                            [AIR_AGENT_FILE_CHANGE_REPORT_KEY]: report,
                        },
                    },
                },
            });
        } catch (error) {
            logger.error("Failed to publish agent file-change report", error);
        }
    }

    private createPromptFallbackTitle(prompt: acp.ContentBlock[]): string | null {
        return normalizeSessionTitle(prompt
            .filter((block): block is Extract<acp.ContentBlock, {type: "text"}> => block.type === "text")
            .map(block => block.text)
            .join(" "));
    }

    private async createHistoryUpdates(item: ThreadItem, sessionState: SessionState): Promise<UpdateSessionEvent[]> {
        const renderer = new AcpToolCallRenderer(sessionState.clientCapabilities);
        switch (item.type) {
            case "userMessage":
                return this.createUserMessageUpdates(item);
            case "hookPrompt":
            case "functionCallOutput":
            case "sleep":
                return [];
            case "subAgentActivity":
                return [renderer.render(SubagentActivityReporter.activity(item, "completed", "start"))];
            case "agentMessage": {
                const meta = createMessagePhaseMeta(item.phase, sessionState.clientCapabilities.airClient);
                return [{
                    sessionUpdate: "agent_message_chunk",
                    messageId: item.id,
                    content: { type: "text", text: item.text },
                    ...(meta ? { _meta: meta } : {}),
                }];
            }
            case "reasoning":
                return this.createReasoningUpdates(item);
            case "fileChange":
                return [renderer.render(FileChangeReporter.started(item, renderer.capabilities.air.diffPatch))];
            case "commandExecution":
                return CommandReporter.history(item).map(facts => renderer.render(facts));
            case "mcpToolCall":
                return [renderer.render(McpToolReporter.started(item))];
            case "dynamicToolCall":
                return [renderer.render(DynamicToolReporter.started(item))];
            case "collabAgentToolCall":
                return [renderer.render(CollabAgentReporter.started(item))];
            case "webSearch":
                return [renderer.render(WebSearchReporter.history(item))];
            case "imageView":
                return [renderer.render(ImageViewReporter.viewed(item))];
            case "imageGeneration":
                return [renderer.render(ImageGenerationReporter.whole(item))];
            case "enteredReviewMode":
                return [this.createReviewModeUpdate(item, true)];
            case "exitedReviewMode":
                return [this.createReviewModeUpdate(item, false)];
            case "contextCompaction":
                return [clientSupportsCompaction(this.clientCapabilities)
                    ? createCompactionUpdate(item.id, "completed")
                    : renderer.render(CompactionReporter.history(item))];
            case "plan":
                return item.text.length > 0 ? [this.createPlanHistoryUpdate(item)] : [];
        }
    }

    private createUserMessageUpdates(item: ThreadItem & { type: "userMessage" }): UpdateSessionEvent[] {
        const updates: UpdateSessionEvent[] = [];
        // Prefer the client-supplied anchor so replayed history carries the same
        // messageId the editor stamped on the original prompt — rewind/fork
        // buttons key off it. Fall back to the item id for older threads that
        // predate clientId capture.
        const messageId = item.clientId ?? item.id;
        const contentBlocks = item.content.map(input => this.userInputToContentBlocks(input));
        const attachmentUris = new Set(contentBlocks.flatMap((blocks, index) =>
            item.content[index]?.type === "text"
                ? blocks.flatMap(block => block.type === "resource_link" ? [block.uri] : [])
                : []));
        // fork: replay image inputs ahead of text inputs. The live prompt
        // leads with images (buildPromptItems preserves that wire order), but
        // thread/resume rebuilds userMessage.content with the text input
        // first — replaying it verbatim would render the restored picture
        // after the user's text.
        const ordered = item.content
            .map((input, index) => ({input, blocks: contentBlocks[index]!}))
            .sort((left, right) => userInputReplayOrder(left.input) - userInputReplayOrder(right.input));
        for (const {input, blocks} of ordered) {
            const nativePath = input.type === "localImage" || input.type === "localAudio" || input.type === "mention"
                ? input.path
                : (input.type === "image" || input.type === "audio") && "url" in input ? input.url : null;
            if (nativePath !== null && attachmentUris.has(attachmentFileUri(nativePath) ?? "")) continue;
            for (const block of blocks) {
                updates.push(createUserMessageChunk(block, messageId));
            }
        }
        return updates;
    }

    private createReasoningUpdates(item: ThreadItem & { type: "reasoning" }): UpdateSessionEvent[] {
        const parts = item.summary.length > 0 ? item.summary : item.content;
        // Join parts with the same "\n\n" section break the live stream emits
        // between them (CodexEventHandler.createReasoningSectionBreakEvent /
        // createCompletedReasoningEvent). The client concatenates thought
        // chunks verbatim, so one chunk per part without a separator fuses
        // the parts into a single blob.
        const text = parts.filter((part) => part.length > 0).join("\n\n");
        return text.length > 0 ? [createAgentTextThoughtChunk(text, item.id)] : [];
    }

    private createReviewModeUpdate(
        item: ThreadItem & { type: "enteredReviewMode" | "exitedReviewMode" },
        entered: boolean
    ): UpdateSessionEvent {
        return {
            sessionUpdate: "agent_message_chunk",
            content: {
                type: "text",
                text: `${entered ? "Entered" : "Exited"} review mode: ${item.review}`,
            },
        };
    }

    private createPlanHistoryUpdate(
        item: ThreadItem & { type: "plan" }
    ): UpdateSessionEvent {
        if (this.capabilities.planUpdates) {
            return {
                sessionUpdate: "plan_update",
                plan: {
                    type: "markdown",
                    planId: item.id,
                    content: item.text,
                },
            };
        }
        return createAgentTextMessageChunk(
            item.text,
            item.id,
            createMessagePhaseMeta("final_answer", this.capabilities.airClient),
        );
    }

    private userInputToContentBlocks(input: UserInput): acp.ContentBlock[] {
        switch (input.type) {
            case "text":
                return desktopAttachmentHistory(input.text)
                    ?? (input.text.length > 0 ? [{ type: "text", text: input.text }] : []);
            case "image": {
                // fork: pasted images persist as data: URLs (buildPromptItems).
                // Restore them as real ACP image blocks so the resumed message
                // renders them in the leading image row like the live path,
                // not as an inline markdown link inside the text.
                const image = "url" in input ? parseImageDataUrl(input.url) : null;
                if (image) {
                    return [{ type: "image", data: image.data, mimeType: image.mimeType }];
                }
                return [{
                    type: "text",
                    text: "url" in input
                        ? this.formatUriAsLink("image", input.url)
                        : `image:${input.fileId}`,
                }];
            }
            case "localImage":
            case "localAudio":
            case "mention": {
                const uri = attachmentFileUri(input.path);
                const fileName = input.path.split(/[\\/]/).pop() || input.type;
                const name = input.type === "mention" && input.name.trim().length > 0 ? input.name : fileName;
                return uri !== null
                    ? [{type: "resource_link", name, uri}]
                    : [{type: "text", text: this.formatUriAsLink(name, input.path)}];
            }
            case "skill":
                return [{ type: "text", text: `skill:${input.name} (${input.path})` }];
            case "audio":
                return [{type: "text", text: this.formatUriAsLink("audio", input.url)}];
        }
    }

    private formatUriAsLink(name: string | null, uri: string): string {
        if (name && name.length > 0) {
            return `[@${name}](${uri})`;
        }
        if (uri.startsWith("file://")) {
            const path = uri.replace("file://", "");
            const fileName = path.split("/").pop() ?? path;
            return `[@${fileName}](${uri})`;
        }
        return uri;
    }

    getSessionState(sessionId: string): SessionState {
        const sessionState = this.sessions.get(sessionId);
        if (!sessionState) {
            throw new Error(`Session ${sessionId} not found`);
        }
        return sessionState;
    }

    private permissionLifecycleContext(sessionState: SessionState): PermissionLifecycleContext {
        const existing = this.permissionLifecycleContexts.get(sessionState);
        if (existing) return existing;
        const context = new PermissionLifecycleContext(sessionState);
        this.permissionLifecycleContexts.set(sessionState, context);
        return context;
    }

    private resolveSessionMcpServers(
        mcpServers: Array<acp.McpServer>,
        recoverFromStartup: boolean,
    ): Array<string> {
        // Explicit MCP servers from the request are the primary source of truth for the session.
        const requestedServerNames = getRequestedMcpServerNames(mcpServers);
        if (requestedServerNames.length > 0) {
            return requestedServerNames;
        }
        // Fresh sessions without MCP config should not inherit any session MCP state.
        if (!recoverFromStartup) {
            return [];
        }
        // Without a thread-scoped startup completion event, loadSession/resumeSession can no longer
        // recover omitted session MCP server names. Treat the session set as unknown unless ACP
        // explicitly provided mcpServers in the request.
        logger.log("Skipping MCP server recovery for load/resume without explicit mcpServers");
        return [];
    }

    private trackActivePrompt(sessionId: string): ActivePrompt {
        let resolveCompletion: () => void = () => {};
        const completion = new Promise<void>((resolve) => {
            resolveCompletion = resolve;
        });
        let resolveCloseSignal: (value: null) => void = () => {};
        const closeSignal = new Promise<null>((resolve) => {
            resolveCloseSignal = resolve;
        });
        let resolveCancelSignal: (value: null) => void = () => {};
        const cancelSignal = new Promise<null>((resolve) => {
            resolveCancelSignal = resolve;
        });
        const abortController = new AbortController();

        let completed = false;
        let closeRequested = false;
        const activePrompt: ActivePrompt = {
            completion,
            closeSignal,
            cancelSignal,
            signal: abortController.signal,
            currentTurn: null,
            requestCancel: () => {
                if (abortController.signal.aborted) {
                    return;
                }
                abortController.abort();
                resolveCancelSignal(null);
            },
            requestClose: () => {
                if (closeRequested) {
                    return;
                }
                closeRequested = true;
                activePrompt.requestCancel();
                resolveCloseSignal(null);
            },
            complete: () => {
                if (completed) {
                    return;
                }
                completed = true;
                if (this.activePrompts.get(sessionId) === activePrompt) {
                    this.activePrompts.delete(sessionId);
                }
                resolveCompletion();
            },
        };

        this.activePrompts.set(sessionId, activePrompt);
        return activePrompt;
    }

    private cancelBeforeTurnStarted(activePrompt: ActivePrompt): Promise<null> {
        return activePrompt.cancelSignal.then(() => {
            if (activePrompt.currentTurn === null) {
                return null;
            }
            return new Promise<null>(() => {});
        });
    }

    private observePromptRequestCancellation(
        signal: AbortSignal | undefined,
        sessionState: SessionState,
        activePrompt: ActivePrompt,
    ): () => void {
        if (!signal) {
            return () => {};
        }

        const onAbort = () => {
            if (this.activePrompts.get(sessionState.sessionId) !== activePrompt) {
                return;
            }
            logger.log("Prompt request cancelled", {sessionId: sessionState.sessionId});
            activePrompt.requestCancel();
            const turn = activePrompt.currentTurn;
            if (!turn) {
                return;
            }
            void this.requestTurnInterrupt(turn, "Cancel");
        };

        if (signal.aborted) {
            onAbort();
            return () => {};
        }

        signal.addEventListener("abort", onAbort, {once: true});
        return () => signal.removeEventListener("abort", onAbort);
    }

    private createPendingTurnStart(): PendingTurnStart {
        let resolve: (turnId: string | null) => void = () => {};
        const promise = new Promise<string | null>((innerResolve) => {
            resolve = innerResolve;
        });
        return {promise, resolve};
    }

    private async interruptPromptTurn(
        turn: { threadId: string, turnId: string },
        requestName: "Cancel" | "Close",
    ): Promise<void> {
        this.codexAcpClient.markTurnStale({
            threadId: turn.threadId,
            turnId: turn.turnId,
        });
        try {
            await this.requestTurnInterrupt(turn, requestName);
        } finally {
            this.codexAcpClient.resolveTurnInterrupted({
                threadId: turn.threadId,
                turnId: turn.turnId,
            });
        }
    }

    private async requestTurnInterrupt(
        turn: { threadId: string, turnId: string },
        requestName: "Cancel" | "Close",
    ): Promise<void> {
        for (let attempt = 0; ; attempt++) {
            try {
                await this.runWithProcessCheck(() => this.codexAcpClient.turnInterrupt({
                    threadId: turn.threadId,
                    turnId: turn.turnId,
                }));
                logger.log(`${requestName} - turnInterrupt succeeded`, {
                    sessionId: turn.threadId,
                    currentTurnId: turn.turnId,
                });
                return;
            } catch (err) {
                const retryDelay = requestName === "Cancel"
                    && isNoActiveTurnError(err)
                    && attempt < NO_ACTIVE_TURN_RETRY_DELAYS_MS.length
                    && this.activePrompts.has(turn.threadId)
                    ? NO_ACTIVE_TURN_RETRY_DELAYS_MS[attempt]!
                    : null;
                if (retryDelay === null) {
                    logger.error(`${requestName} - turnInterrupt failed`, err);
                    return;
                }
                // The cancel raced the turn's registration in Codex: the prompt
                // is still in flight, so the turn is about to become
                // interruptible. Dropping the cancel here would let the turn run
                // to completion and answer `end_turn`, which ACP forbids after a
                // `session/cancel`.
                logger.log(`${requestName} - turn not interruptible yet, retrying`, {
                    sessionId: turn.threadId,
                    currentTurnId: turn.turnId,
                    attempt,
                });
                await new Promise(resolve => setTimeout(resolve, retryDelay));
            }
        }
    }

    private interruptLateStartedTurn(turn: { threadId: string, turnId: string }): void {
        void this.interruptPromptTurn(turn, "Close");
    }

    private promptShouldStop(sessionId: string, activePrompt: ActivePrompt): boolean {
        return activePrompt.signal.aborted || this.activePrompts.get(sessionId) !== activePrompt || this.sessionIsClosing(sessionId);
    }

    private async interruptSessionTurn(
        sessionState: SessionState,
        requestName: "Cancel" | "Close",
        resolveInterruptedTurn: boolean,
    ): Promise<void> {
        const turnId = await this.getInterruptibleTurnId(sessionState, requestName);
        if (!turnId) {
            return;
        }

        logger.log(`${requestName} session requested`, {
            sessionId: sessionState.sessionId,
            currentTurnId: turnId,
        });
        if (resolveInterruptedTurn) {
            this.codexAcpClient.markTurnStale({
                threadId: sessionState.sessionId,
                turnId,
            });
        }
        try {
            await this.requestTurnInterrupt({threadId: sessionState.sessionId, turnId}, requestName);
        } finally {
            if (resolveInterruptedTurn) {
                this.codexAcpClient.resolveTurnInterrupted({
                    threadId: sessionState.sessionId,
                    turnId,
                });
            }
        }
    }

    private async getInterruptibleTurnId(
        sessionState: SessionState,
        requestName: "Cancel" | "Close",
    ): Promise<string | null> {
        if (sessionState.currentTurnId) {
            return sessionState.currentTurnId;
        }

        const pendingTurnStart = this.pendingTurnStarts.get(sessionState.sessionId);
        if (!pendingTurnStart) {
            logger.log(`${requestName} request rejected: no current turn`, {sessionId: sessionState.sessionId});
            return null;
        }

        if (requestName === "Close") {
            pendingTurnStart.resolve(null);
            return null;
        }

        const turnId = await pendingTurnStart.promise;
        if (!turnId) {
            logger.log(`${requestName} request rejected: no current turn`, {sessionId: sessionState.sessionId});
        }
        return turnId;
    }

    async prompt(
        params: acp.PromptRequest,
        signal?: AbortSignal,
        onTurnStarted?: () => void,
        autonomous = false,
    ): Promise<acp.PromptResponse> {
        if (this.providerUpdate !== null) {
            await this.providerUpdate;
        }
        logger.log("Prompt received", {
            sessionId: params.sessionId,
            prompt: params.prompt,
        });
        const sessionState = this.getSessionState(params.sessionId);
        // Fork: a prompt arriving while another prompt is still running on this
        // session must not take the normal path — see promptViaSteering.
        const runningPrompt = this.activePrompts.get(params.sessionId);
        if (runningPrompt) {
            return await this.promptViaSteering(params, runningPrompt);
        }
        const agentFileChangeReportRequest = clientSupportsAgentFileChangeReports(this.clientCapabilities)
            ? parseAgentFileChangeReportRequest(params._meta)
            : null;
        const agentFileChangeWorkspace = agentFileChangeReportRequest === null
            ? null
            : captureAgentFileChangeWorkspace(sessionState.cwd, sessionState.additionalDirectories);
        let agentFileChangeReportTurnId: string | null = null;
        let agentFileChangeReportUnavailableReason: AgentFileChangeReportUnavailableReason = "providerError";
        let promptWasCancelled = false;
        let recoverableSessionFailure = sessionState.sessionFailure;
        sessionState.currentTurnId = null;
        const activePrompt = this.trackActivePrompt(params.sessionId);
        let pendingTurnStart: PendingTurnStart | null = null;
        const ensurePendingTurnStart = (): PendingTurnStart => {
            if (pendingTurnStart === null) {
                pendingTurnStart = this.createPendingTurnStart();
                this.pendingTurnStarts.set(params.sessionId, pendingTurnStart);
            }
            return pendingTurnStart;
        };
        const disposePromptRequestCancellation = this.observePromptRequestCancellation(signal, sessionState, activePrompt);
        let eventHandler: CodexEventHandler | null = null;
        let promptNotificationsActive = true;
        const clearRecoveredSessionFailure = async (handler: CodexEventHandler): Promise<void> => {
            await handler.completeSuccessfulTurn(sessionState.currentTurnId);
            const current = sessionState.sessionFailure;
            if (recoverableSessionFailure !== undefined
                && current !== undefined
                && current.id === recoverableSessionFailure.id
                && current.revision === recoverableSessionFailure.revision) {
                await handler.clearSessionFailure();
            }
        };
        const cancelledPromptResponse = (): acp.PromptResponse => {
            promptWasCancelled = true;
            agentFileChangeReportTurnId = null;
            agentFileChangeReportUnavailableReason = "cancelled";
            return this.cancelledPromptResponse(sessionState);
        };

        sessionState.backgroundActivity.promptStarted(autonomous);
        try {
            const promptEventHandler = new CodexEventHandler(
                this.connection,
                sessionState,
                clientSupportsTypedSessionFailures(this.clientCapabilities),
                this.sessionFailureEpoch,
                sessionState.subagents,
                (accountUpdated) => this.handleAccountUpdated(accountUpdated),
                agentFileChangeReportRequest !== null,
                clientSupportsCompaction(this.clientCapabilities),
                clientSupportsNotices(this.clientCapabilities),
                () => this.codexAcpClient.probeLiveness(),
            );
            eventHandler = promptEventHandler;
            const permissionLifecycle = this.permissionLifecycleContext(sessionState);
            const permissionContext = permissionLifecycle.beginPrompt();
            const toolCallRenderer = new AcpToolCallRenderer(this.capabilities);
            const approvalHandler = new CodexApprovalHandler(
                this.connection,
                permissionContext,
                activePrompt.signal,
                toolCallRenderer,
            );
            const elicitationHandler = new CodexElicitationHandler(
                this.connection,
                permissionContext,
                this.clientCapabilities,
                activePrompt.signal,
                toolCallRenderer,
            );
            const observeInteraction = async (event: ServerNotification): Promise<void> => {
                permissionContext.handleNotification(event);
                await elicitationHandler.handleNotification(event);
            };
            await this.codexAcpClient.subscribeToSessionEvents(params.sessionId,
                async (event) => {
                    sessionState.backgroundActivity.observeRootEvent(event);
                    await observeInteraction(event);
                    if (!promptNotificationsActive) {
                        await promptEventHandler.handleSessionScopedNotification(event);
                        // Task and child callbacks refresh the reporter themselves;
                        // only a turn boundary can change the autonomous latch here.
                        if (event.method === "turn/started") {
                            void sessionState.backgroundActivity.refresh();
                        }
                        return;
                    }
                    const completesActiveTurn = event.method === "turn/completed"
                        && event.params.threadId === sessionState.sessionId
                        && event.params.turn.id === sessionState.currentTurnId;
                    await promptEventHandler.handleNotification(event);
                    if (completesActiveTurn) {
                        // The prompt may remain open for plan approval after its turn has ended. Switch at
                        // the causal boundary so a queued late error cannot enter the completed turn's buffer.
                        promptNotificationsActive = false;
                    }
                    if (event.method === "turn/started") {
                        void sessionState.backgroundActivity.refresh();
                    }
                },
                approvalHandler,
                elicitationHandler,
                clientSupportsSubagents(this.clientCapabilities),
                observeInteraction,
                childThreadId => promptEventHandler.waitForNativeSubagentSession(childThreadId),
                // Fork addition: the work of a sub-agent, for a client that reads the trail
                // without native subagent sessions (universe-editor).
                this.capabilities.subagentTranscript
                    ? event => {
                        sessionState.backgroundActivity.observeChildEvent(event);
                        return promptEventHandler.handleChildTranscript(event);
                    }
                    : undefined);

            if (activePrompt.signal.aborted) {
                return cancelledPromptResponse();
            }

            const commandPromise = this.availableCommands.tryHandleCommand(params.prompt, sessionState, {
                signal: activePrompt.signal,
                onTurnStartPending: () => {
                    sessionState.lastTokenUsage = null;
                    ensurePendingTurnStart();
                },
                onTurnStarted: (turnId, threadId) => {
                    const turn = {threadId, turnId};
                    activePrompt.currentTurn = turn;
                    if (this.promptShouldStop(params.sessionId, activePrompt)) {
                        this.interruptLateStartedTurn(turn);
                        return;
                    }
                    sessionState.currentTurnId = turnId;
                    pendingTurnStart?.resolve(turnId);
                    onTurnStarted?.();
                },
                setConfigOption: async (configId, value) => {
                    await this.applySessionConfigOption(sessionState, {
                        sessionId: sessionState.sessionId,
                        configId,
                        value,
                    });
                    const session = new ACPSessionConnection(this.connection, sessionState.sessionId);
                    await session.update({
                        sessionUpdate: "config_option_update",
                        configOptions: this.createSessionConfigOptions(sessionState),
                    });
                },
            });
            void commandPromise.catch((err) => {
                if (this.activePrompts.get(params.sessionId) !== activePrompt) {
                    logger.error(`Command for cancelled prompt ${params.sessionId} failed after prompt returned`, err);
                }
            });
            const commandResult = await Promise.race([
                commandPromise,
                activePrompt.closeSignal,
                this.cancelBeforeTurnStarted(activePrompt),
            ]);
            if (commandResult === null) {
                return cancelledPromptResponse();
            }
            if (commandResult.handled) {
                promptNotificationsActive = false;
                logger.log("Prompt handled by a command");
                await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
                await eventHandler.flushPendingErrors();
                await eventHandler.flushPendingErrorsAsSessionScoped();
                if (commandResult.turnCompleted) {
                    await eventHandler.handleFailedTurn(commandResult.turnCompleted.turn);
                }
                if (commandResult.turnCompleted?.turn.status === "interrupted") {
                    return cancelledPromptResponse();
                }
                const error = eventHandler.getFailure();
                if (error) {
                    // noinspection ExceptionCaughtLocallyJS
                    throw error;
                }
                const terminalFailure = this.terminalFailurePromptResponse(
                    sessionState,
                    eventHandler,
                    commandResult.turnCompleted?.turn.id ?? sessionState.currentTurnId,
                );
                if (terminalFailure) {
                    return terminalFailure;
                }
                if (commandResult.turnCompleted?.turn.status === "completed") {
                    agentFileChangeReportTurnId = commandResult.turnCompleted.turn.id;
                } else if (commandResult.turnCompleted === undefined) {
                    agentFileChangeReportUnavailableReason = "notReported";
                }
                await clearRecoveredSessionFailure(eventHandler);
                return {
                    stopReason: "end_turn",
                    usage: this.buildPromptUsage(sessionState.lastTokenUsage),
                    _meta: this.buildQuotaMeta(sessionState),
                };
            }

            const effectiveParams = commandResult.prompt === undefined
                ? params
                : {...params, prompt: commandResult.prompt};

            if (this.sessionIsClosing(params.sessionId)) {
                return cancelledPromptResponse();
            }

            const modelId = ModelId.fromString(sessionState.currentModelId);
            const modelLacksReasoning = sessionState.supportedReasoningEfforts.length > 0
                && sessionState.supportedReasoningEfforts.every(e => e.reasoningEffort === "none");

            const disableSummary = sessionState.account?.type === "apiKey" || modelLacksReasoning;
            if (disableSummary) {
                logger.log("Disable reasoning.summary", {
                    sessionId: params.sessionId,
                    reason: sessionState.account?.type === "apiKey" ? "API key" : "model lacks reasoning"
                });
            }

            if (!sessionState.supportedInputModalities.includes("image") && effectiveParams.prompt.some(b => b.type === "image")) {
                throw RequestError.invalidRequest("The current model does not support image input");
            }
            const agentMode = sessionState.agentMode;
            const serviceTier = resolveFastServiceTier(
                sessionState.fastModeEnabled,
                sessionState.currentModelSupportsFast,
            );
            sessionState.lastTokenUsage = null;
            ensurePendingTurnStart();
            const sendPromptPromise = this.runWithProcessCheck(
                () => this.codexAcpClient.sendPrompt(
                    effectiveParams,
                    agentMode,
                    modelId,
                    serviceTier,
                    disableSummary,
                    sessionState.cwd,
                    sessionState.additionalDirectories,
                    (turnId) => {
                        const turn = {threadId: params.sessionId, turnId};
                        activePrompt.currentTurn = turn;
                        if (this.promptShouldStop(params.sessionId, activePrompt)) {
                            this.interruptLateStartedTurn(turn);
                            return;
                        }
                        sessionState.currentTurnId = turnId;
                        pendingTurnStart?.resolve(turnId);
                        onTurnStarted?.();
                    },
                    () => this.promptShouldStop(params.sessionId, activePrompt),
                ));
            void sendPromptPromise.catch((err) => {
                if (this.activePrompts.get(params.sessionId) !== activePrompt) {
                    logger.error(`Prompt for cancelled session ${params.sessionId} failed after prompt returned`, err);
                }
            });
            let turnCompleted = await Promise.race([
                sendPromptPromise,
                activePrompt.closeSignal,
                this.cancelBeforeTurnStarted(activePrompt),
            ]);

            if (turnCompleted === null) {
                return cancelledPromptResponse();
            }

            await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
            if (turnCompleted.turn.status === "completed") {
                await eventHandler.waitForNativeSubagents(activePrompt.signal);
                if (activePrompt.signal.aborted) return cancelledPromptResponse();
                await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
            }
            else {
                await eventHandler.finishOutstandingNativeSubagents(
                    turnCompleted.turn.status === "interrupted" ? "cancelled" : "failed",
                );
            }
            await eventHandler.flushPendingErrors();
            await eventHandler.handleFailedTurn(turnCompleted.turn);
            promptNotificationsActive = false;

            if (turnCompleted.turn.status === "interrupted") {
                await eventHandler.flushPendingPlanUpdates();
                return cancelledPromptResponse();
            }

            const error = eventHandler.getFailure();
            if (error) {
                // noinspection ExceptionCaughtLocallyJS
                throw error;
            }
            const terminalFailure = this.terminalFailurePromptResponse(
                sessionState,
                eventHandler,
                turnCompleted.turn.id,
            );
            if (terminalFailure) {
                return terminalFailure;
            }

            await eventHandler.flushPendingPlanUpdates();
            const completedPlan = eventHandler.takeCompletedPlan();
            if (
                completedPlan !== null
                && sessionState.collaborationMode === PLAN_COLLABORATION_MODE
                && !this.promptShouldStop(params.sessionId, activePrompt)
            ) {
                const approved = await this.requestPlanImplementationPermission(
                    sessionState,
                    completedPlan,
                    activePrompt.signal,
                );
                if (this.promptShouldStop(params.sessionId, activePrompt)) {
                    return cancelledPromptResponse();
                }
                if (approved && !this.promptShouldStop(params.sessionId, activePrompt)) {
                    await this.applyCollaborationModeChange(sessionState, DEFAULT_COLLABORATION_MODE);
                    const session = new ACPSessionConnection(this.connection, sessionState.sessionId);
                    await session.update({
                        sessionUpdate: "config_option_update",
                        configOptions: this.createSessionConfigOptions(sessionState),
                    });

                    const implementationRequest: acp.PromptRequest = {
                        sessionId: params.sessionId,
                        prompt: [{type: "text", text: "Implement the approved plan."}],
                    };
                    activePrompt.currentTurn = null;
                    sessionState.currentTurnId = null;
                    const implementationPromise = this.runWithProcessCheck(
                        () => this.codexAcpClient.sendPrompt(
                            implementationRequest,
                            agentMode,
                            modelId,
                            serviceTier,
                            disableSummary,
                            sessionState.cwd,
                            sessionState.additionalDirectories,
                            (turnId) => {
                                const turn = {threadId: params.sessionId, turnId};
                                activePrompt.currentTurn = turn;
                                if (this.promptShouldStop(params.sessionId, activePrompt)) {
                                    this.interruptLateStartedTurn(turn);
                                    return;
                                }
                                sessionState.currentTurnId = turnId;
                                // Keep the approval-to-turn-start gap session-scoped. Once the new turn has
                                // an identity, snapshot any unchanged session failure as its recovery baseline.
                                recoverableSessionFailure = sessionState.sessionFailure;
                                promptNotificationsActive = true;
                            },
                            () => this.promptShouldStop(params.sessionId, activePrompt),
                        ),
                    );
                    void implementationPromise.catch((err) => {
                        if (this.activePrompts.get(params.sessionId) !== activePrompt) {
                            logger.error(`Implementation turn for cancelled prompt ${params.sessionId} failed after prompt returned`, err);
                        }
                    });
                    turnCompleted = await Promise.race([
                        implementationPromise,
                        activePrompt.closeSignal,
                        this.cancelBeforeTurnStarted(activePrompt),
                    ]);

                    if (turnCompleted === null) {
                        return cancelledPromptResponse();
                    }

                    await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
                    if (turnCompleted.turn.status === "completed") {
                        await eventHandler.waitForNativeSubagents(activePrompt.signal);
                        if (activePrompt.signal.aborted) return cancelledPromptResponse();
                        await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
                    }
                    else {
                        await eventHandler.finishOutstandingNativeSubagents(
                            turnCompleted.turn.status === "interrupted" ? "cancelled" : "failed",
                        );
                    }
                    await eventHandler.flushPendingErrors();
                    await eventHandler.handleFailedTurn(turnCompleted.turn);
                    promptNotificationsActive = false;
                    if (turnCompleted.turn.status === "interrupted") {
                        await eventHandler.flushPendingPlanUpdates();
                        return cancelledPromptResponse();
                    }

                    const implementationError = eventHandler.getFailure();
                    if (implementationError) {
                        throw implementationError;
                    }
                    const implementationFailure = this.terminalFailurePromptResponse(
                        sessionState,
                        eventHandler,
                        turnCompleted.turn.id,
                    );
                    if (implementationFailure) {
                        return implementationFailure;
                    }
                }
            }
            if (turnCompleted.turn.status === "completed") {
                agentFileChangeReportTurnId = turnCompleted.turn.id;
            }

            await clearRecoveredSessionFailure(eventHandler);

            // Codex sends no notification for a new skill file. A skill that appeared during the turn becomes a
            // slash command after it. Never await: the prompt response does not wait for the skill list.
            void this.availableCommands.publish(
                sessionState,
                () => this.sessions.get(sessionState.sessionId) === sessionState,
                true,
            );

            // Fire-and-forget: generate an AI title from the first turn.
            // Never await — must not block the prompt response.
            // Note: turn.items contains only agent output, not the user message —
            // extract prompt text from params instead.
            if (sessionState.titleGen) {
                const promptText = params.prompt
                    .filter((b): b is Extract<acp.ContentBlock, { type: "text" }> => b.type === "text")
                    .map(b => b.text)
                    .join(" ")
                    .trim();
                sessionState.titleGen.onTurnCompleted(promptText);
            }

            await this.publishFallbackSessionTitle(
                sessionState,
                this.createPromptFallbackTitle(params.prompt),
            );

            return {
                stopReason: "end_turn",
                usage: this.buildPromptUsage(sessionState.lastTokenUsage),
                _meta: this.buildQuotaMeta(sessionState),
            };
        } catch (err) {
            logger.error(`Prompt for session ${params.sessionId} failed`, err);
            if (activePrompt.signal.aborted || this.sessionIsClosing(params.sessionId)) {
                return cancelledPromptResponse();
            }
            agentFileChangeReportTurnId = null;
            agentFileChangeReportUnavailableReason = "providerError";
            const isProcessExit = err instanceof RequestError
                && err.code === CODEX_PROCESS_EXITED_ERROR_CODE;
            const isUnexpectedFailure = !(err instanceof RequestError);
            if (eventHandler !== null
                && clientSupportsTypedSessionFailures(this.clientCapabilities)
                && (isProcessExit || isUnexpectedFailure)) {
                eventHandler.recordSyntheticTerminalFailure(
                    isProcessExit ? "transport_lost" : "internal_error",
                    sessionState.currentTurnId,
                );
                const failureResponse = this.terminalFailurePromptResponse(
                    sessionState,
                    eventHandler,
                    sessionState.currentTurnId,
                    true,
                );
                if (failureResponse !== null) {
                    return failureResponse;
                }
            }
            throw err;
        } finally {
            sessionState.backgroundActivity.promptFinished(
                autonomous,
                activePrompt.currentTurn?.turnId ?? null,
            );
            // The app-server subscription is session-scoped and outlives this prompt. Flip routing before
            // awaiting disposal so queued late notifications cannot enter prompt-local buffers.
            promptNotificationsActive = false;
            try {
                await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
                await eventHandler?.finishOutstandingNativeSubagents(
                    promptWasCancelled || activePrompt.signal.aborted || this.sessionIsClosing(params.sessionId)
                        ? "cancelled"
                        : "failed",
                );
            } catch (error) {
                logger.error("Failed to publish terminal compaction or subagent state during prompt cleanup", error);
            }
            if (agentFileChangeReportRequest !== null && agentFileChangeWorkspace !== null) {
                if (promptWasCancelled || activePrompt.signal.aborted || this.sessionIsClosing(params.sessionId)) {
                    agentFileChangeReportTurnId = null;
                    agentFileChangeReportUnavailableReason = "cancelled";
                } else if (agentFileChangeReportTurnId !== null
                    && eventHandler?.isTurnDiffOversized(agentFileChangeReportTurnId)) {
                    agentFileChangeReportTurnId = null;
                    agentFileChangeReportUnavailableReason = "invalidOutput";
                }
                await this.publishAgentFileChangeReport(
                    sessionState,
                    agentFileChangeReportTurnId,
                    agentFileChangeReportRequest,
                    agentFileChangeReportUnavailableReason,
                    agentFileChangeReportTurnId === null || eventHandler === null
                        ? ""
                        : eventHandler.getTurnDiff(agentFileChangeReportTurnId),
                    agentFileChangeWorkspace,
                );
            }
            logger.log("Prompt completed", {sessionId: params.sessionId});
            await eventHandler?.dispose();
            disposePromptRequestCancellation();
            sessionState.currentTurnId = null;
            const registeredPendingTurnStart = this.pendingTurnStarts.get(params.sessionId);
            if (registeredPendingTurnStart !== undefined) {
                this.pendingTurnStarts.delete(params.sessionId);
                registeredPendingTurnStart.resolve(null);
            }
            activePrompt.complete();
        }
    }

    private async requestPlanImplementationPermission(
        sessionState: SessionState,
        plan: CompletedPlan,
        cancellationSignal: AbortSignal,
    ): Promise<boolean> {
        const renderer = new AcpToolCallRenderer(sessionState.clientCapabilities);
        try {
            const response = await this.connection.request(
                acp.methods.client.session.requestPermission,
                PlanReviewReporter.permissionRequest(sessionState.sessionId, plan, renderer),
                {cancellationSignal},
            );
            const approved = PlanReviewReporter.approved(response);
            await this.connection.notify(acp.methods.client.session.update, {
                sessionId: sessionState.sessionId,
                update: renderer.render(PlanReviewReporter.decided(plan, approved)),
            });
            return approved;
        } catch (error) {
            logger.error("Error requesting plan implementation permission", error);
            return false;
        }
    }

    private cancelledPromptResponse(sessionState: SessionState): acp.PromptResponse {
        // Fork: no "Conversation interrupted" notification here. The editor renders
        // cancellation itself — a zero-output cancel retracts the prompt and restores
        // the draft, a partial-output cancel appends its own interruption marker — so
        // an extra agent chunk would either sit alone on a retracted (blank) session
        // or duplicate the editor's marker. A resume restores the marker from the
        // rollout's interrupted turn status instead (see streamHistoryItem).
        return {
            stopReason: "cancelled",
            usage: this.buildPromptUsage(sessionState.lastTokenUsage),
            _meta: this.buildQuotaMeta(sessionState),
        };
    }

    private terminalFailurePromptResponse(
        sessionState: SessionState,
        eventHandler: CodexEventHandler,
        turnId: string | null,
        allowUnattributed = false,
    ): acp.PromptResponse | null {
        const failureMeta = eventHandler.getTerminalSessionFailureMeta(turnId, allowUnattributed);
        if (failureMeta === null) {
            return null;
        }
        return {
            stopReason: "end_turn",
            usage: this.buildPromptUsage(sessionState.lastTokenUsage),
            _meta: {
                ...this.buildQuotaMeta(sessionState),
                ...failureMeta,
            },
        };
    }

    private buildQuotaMeta(sessionState: SessionState): { quota: QuotaMeta } {
        // Report session-cumulative usage (not just the last call) so clients can
        // price the whole session from a single snapshot. Codex bills per model
        // call; a single prompt may trigger several, and lastTokenUsage only
        // carries the final one — totalTokenUsage carries them all. Sub-agent
        // threads (collab/Task) report their own cumulative snapshots under
        // subagentTokenUsage, folded in so sub-agent work is priced too.
        const totalTokenUsage = aggregateTokenCounts(
            sessionState.totalTokenUsage,
            sessionState.subagentTokenUsage.values(),
        );

        // Remove the "[reasoning-level]" suffix from currentModelId if present
        const modelName = sessionState.currentModelId.replace(/\[.*?]$/, '');

        // FIXME: currently all tokens are reported for the current model
        const modelUsage = (totalTokenUsage != null)
            ? [{ model: modelName, token_count: totalTokenUsage }]
            : [];

        return {
            quota: {
                token_count: totalTokenUsage,
                model_usage: modelUsage
            }
        };
    }

    private buildPromptUsage(lastTokenUsage: TokenCount | null): acp.Usage | null {
        if (lastTokenUsage == null) {
            return null;
        }
        return toPromptUsage(lastTokenUsage);
    }

    private async runWithProcessCheck<T>(operation: () => Promise<T>): Promise<T> {
        try {
            return await operation();
        } catch (err) {
            const exitCode = this.getExitCode();
            const requestErrorCode = CODEX_PROCESS_EXITED_ERROR_CODE;
            if (exitCode == 3221225781) {
                throw new RequestError(requestErrorCode, `VC++ redistributable should be installed`);
            }
            if (exitCode !== null) {
                await this.finishAllAsyncTasks("failed", "after the Codex process exited");
                const stderr = this.getRecentStderr().trim();
                const detail = stderr ? `:\n${stderr}` : "";
                throw new RequestError(requestErrorCode, `Codex process has exited with code ${exitCode}${detail}`);
            }
            throw err;
        }
    }

    private async finishAllAsyncTasks(state: "failed" | "stopped", reason: string): Promise<void> {
        for (const session of this.sessions.values()) {
            try {
                await session.asyncTasks.finishAll(state);
            } catch (error) {
                logger.error(`Failed to finish background terminal tasks ${reason}`, error);
            } finally {
                session.backgroundActivity.reset();
                // The reporter resets its state without touching the dedup
                // baseline, so force one final snapshot: the client must learn
                // that nothing is alive anymore after the process died.
                void session.backgroundActivity.refresh({force: true});
            }
        }
    }

    async cancel(params: acp.CancelNotification): Promise<void> {
        const sessionState = this.sessions.get(params.sessionId);
        if (!sessionState) {
            logger.log("Cancel request rejected: session not found", {sessionId: params.sessionId});
            return;
        }

        // fork-only: abort the in-flight prompt only when there's nothing for
        // interruptSessionTurn to act on: no started turn AND no pending
        // turn-start registered. This is the window a cancel hits when the user
        // cancels right after sending on a fresh session, while startup work
        // (event subscription / skill discovery) is still running before any turn
        // has been requested — interruptSessionTurn would silently no-op and the
        // prompt would run to a normal `end_turn`, leaving the session going.
        // Aborting the ActivePrompt makes the prompt flow short-circuit to
        // `cancelledPromptResponse` at its next checkpoint. Once a turn (or its
        // pending start) exists, the existing interruptSessionTurn path handles
        // it and must keep its wait-for-routing semantics untouched.
        if (!sessionState.currentTurnId && !this.pendingTurnStarts.has(params.sessionId)) {
            this.activePrompts.get(params.sessionId)?.requestCancel();
        }

        // After turnInterrupt(), Codex will send turn/completed, which naturally completes awaitTurnCompleted().
        await this.interruptSessionTurn(sessionState, "Cancel", false);
    }
}

// fork: replay order for userMessage content inputs — images first, then
// everything else in its original relative order (Array.prototype.sort is
// stable, so non-image inputs keep their rollout sequence).
function userInputReplayOrder(input: UserInput): number {
    return input.type === "image" || input.type === "localImage" ? 0 : 1;
}

// fork: inverse of buildPromptItems' imageDataUrl (`data:<mime>;base64,<data>`).
function parseImageDataUrl(url: string): { data: string; mimeType: string } | null {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(url);
    if (!match || !match[1] || !match[2]) {
        return null;
    }
    return { data: match[2], mimeType: match[1] };
}

/*
 * Fork addition: how long a turn took, from the span Codex recorded for it. `startedAt` and
 * `completedAt` are unix seconds; `durationMs` carries the same span in milliseconds when the
 * producer recorded one. A zero-millisecond span counts as unrecorded, not as a run that took no
 * time: it would freeze the replayed card at `0s`, the very symptom this reports around.
 */
function turnDurationMs(turn: Turn): number | null {
    if (typeof turn.durationMs === "number" && turn.durationMs > 0) return turn.durationMs;
    if (typeof turn.startedAt !== "number" || typeof turn.completedAt !== "number") return null;
    const spanMs = Math.max(0, Math.round((turn.completedAt - turn.startedAt) * 1000));
    return spanMs > 0 ? spanMs : null;
}

/** A close of the session stopped the read of its history during `session/load`. */
class SessionClosedDuringLoadError extends Error {
    constructor() {
        super("The session closed during the history load");
    }
}

/** The pages of `pages` while `isOpen` is true. A close of the session stops the read at the next page. */
async function* untilSessionClose<T>(pages: AsyncIterable<T[]>, isOpen: () => boolean): AsyncGenerator<T[]> {
    for await (const page of pages) {
        if (!isOpen()) throw new SessionClosedDuringLoadError();
        yield page;
    }
}

/** The page `first`, then the pages of `rest`. */
async function* pagesStartingWith<T>(first: T[], rest: AsyncIterator<T[]>): AsyncGenerator<T[]> {
    if (first.length > 0) yield first;
    for (let page = await rest.next(); !page.done; page = await rest.next()) {
        yield page.value;
    }
}

/** The pages of `pages`. Adds the id of each command item to `commandIds`. */
async function* withCommandIds(
    pages: AsyncIterable<ThreadItem[]>,
    commandIds: Set<string>,
): AsyncGenerator<ThreadItem[]> {
    for await (const items of pages) {
        for (const item of items) {
            if (item.type === "commandExecution") commandIds.add(item.id);
        }
        yield items;
    }
}
