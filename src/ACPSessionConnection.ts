import * as acp from "@agentclientprotocol/sdk";
import {
    type AcpSessionUpdate,
    asSdkSessionNotification,
} from "./AcpSessionExtensions";

export type AcpClientConnection = Pick<acp.AgentContext, "notify" | "request">;

export class ACPSessionConnection {
    private readonly connection: AcpClientConnection;
    readonly sessionId: string;

    constructor(connection: AcpClientConnection, sessionId: string) {
        this.connection = connection;
        this.sessionId = sessionId;
    }

    async update(update: UpdateSessionEvent, sessionId: string = this.sessionId) {
        await this.connection.notify(acp.methods.client.session.update, asSdkSessionNotification({
            sessionId,
            update: update
        }));
    }

    /*
     * Fork addition: proof-of-life notification carrying no content, sent as a
     * custom `_universe/liveness_ping` notification. The SDK zod-validates
     * session/update against the SessionUpdate union, so a private variant
     * there never reaches the client's handler — the editor listens for this
     * method via its extNotification hook (the SDK's sanctioned channel for
     * custom `_`-prefixed methods) and resets the stall watchdog's silence
     * window from it. Content-free by design: it must NOT clobber real
     * session state the way a synthetic usage_update (zeros over the real
     * usage readout) or tool_call_update (needs an emitted toolCallId) would.
     */
    async livenessPing() {
        await this.connection.notify(LIVENESS_PING_METHOD, {
            sessionId: this.sessionId,
        });
    }

    /*
     * Fork addition: a snapshot of the work that outlives the prompt RPC.
     * `backgroundTasks` counts the running Codex background terminals and the
     * live sub-agent threads, `autonomousTurn` says that a turn without an
     * in-flight ACP prompt is still running (a goal continuation or a turn
     * woken by a finished background task). The editor uses it to keep the
     * session out of the "stopped" state after `session/prompt` returned.
     */
    async backgroundActivity(params: {backgroundTasks: number; autonomousTurn: boolean}) {
        await this.connection.notify(BACKGROUND_ACTIVITY_METHOD, {
            sessionId: this.sessionId,
            backgroundTasks: params.backgroundTasks,
            autonomousTurn: params.autonomousTurn,
        });
    }
}

export type UpdateSessionEvent = AcpSessionUpdate;

// Duplicated verbatim in the editor's acpExtMethods.ts (ACP_EXT_METHODS).
export const LIVENESS_PING_METHOD = "_universe/liveness_ping";

// Duplicated verbatim in the editor's acpExtMethods.ts (ACP_EXT_METHODS).
// Fork addition: MCP server startup outcome forwarded to the client. The
// editor's MCP panel seeds every configured server as "pending" and needs a
// status snapshot to flip it; the failure tool_call cards never mention ready
// servers, so without this the panel shows "pending" forever on codex.
// Params: { sessionId, servers: Array<{ name, status }> } with status one of
// "connected" | "failed" | "cancelled".
export const MCP_SERVER_STATUS_METHOD = "_universe/mcp_server_status";

// Fork addition: the liveness snapshot the editor reads after a prompt RPC
// returned. Params: { sessionId, backgroundTasks, autonomousTurn }.
// Duplicated verbatim in the editor's acpExtMethods.ts (ACP_EXT_METHODS).
export const BACKGROUND_ACTIVITY_METHOD = "_universe/background_activity";
