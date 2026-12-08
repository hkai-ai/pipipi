/** 创建仅挂载显式自定义 Tool 的请求级 Pi 会话，接收文本与受控图片并限制调用次数。 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { AgentExecutionFailure, agentExecutionDiagnostic } from "./failure.js";
import { parseAgentJson } from "./pi.js";
import {
    type PiImage,
    type PiSessionOptions,
    PiSessionSupport,
    promptSession,
    withAbortableSession,
} from "./session.js";

const toolNamePattern = /^[a-z][a-z0-9_]{0,63}$/;

const builtinToolNames = new Set([
    "read",
    "write",
    "edit",
    "bash",
    "ls",
    "find",
    "grep",
    "powershell",
]);

export type PiTooledAgentOptions = PiSessionOptions;

export type TooledAgentRequest = Readonly<{
    prompt: string;
    images?: readonly PiImage[];
    /** The complete Tool surface for this request; nothing else is enabled. */
    tools: readonly ToolDefinition[];
    /** Hard ceiling on Tool calls; the Session is aborted once it is crossed. */
    maxToolCalls: number;
    signal: AbortSignal;
}>;

export type TooledAgentResult = Readonly<{
    output: unknown;
    modelId?: string;
    /** Tool calls the model actually made, including any that threw. */
    toolCalls: number;
}>;

export class ToolCallBudgetExceeded extends Error {
    constructor() {
        super("The Agent exceeded its Tool call budget");
        this.name = "ToolCallBudgetExceeded";
    }
}

/** Runs one request-local Pi session with an explicit Tool allow-list. */
export class PiTooledAgent {
    readonly #support: PiSessionSupport;

    constructor(options: PiTooledAgentOptions) {
        this.#support = new PiSessionSupport(options);
    }

    async run(request: TooledAgentRequest): Promise<TooledAgentResult> {
        if (typeof request.prompt !== "string" || !request.prompt.trim()) {
            throw new Error("Tooled Agent prompt is required");
        }
        if (
            !Number.isSafeInteger(request.maxToolCalls) ||
            request.maxToolCalls < 1
        ) {
            throw new Error("Tooled Agent Tool call budget must be positive");
        }
        const names = toolNames(request.tools);

        let toolCalls = 0;
        let budgetExceeded = false;
        // `abortSession` is bound after the Session exists; a Tool can only run
        // once the model has been prompted, which is after that point.
        let abortSession: () => void = () => {};
        const guardedTools = request.tools.map((tool) => ({
            ...tool,
            execute: async (
                ...parameters: Parameters<ToolDefinition["execute"]>
            ) => {
                toolCalls += 1;
                if (toolCalls > request.maxToolCalls) {
                    budgetExceeded = true;
                    abortSession();
                    throw new ToolCallBudgetExceeded();
                }
                return tool.execute(...parameters);
            },
        }));

        const session = await this.#support
            .open({
                noTools: "builtin",
                customTools: guardedTools,
                tools: [...names],
            })
            .catch((error: unknown) => {
                throw new AgentExecutionFailure(
                    agentExecutionDiagnostic(error, "session"),
                    error,
                );
            });
        abortSession = () => {
            void session.abort();
        };
        return withAbortableSession(session, request.signal, async () => {
            await promptSession(session, request.prompt, request.images);
            if (budgetExceeded) throw new ToolCallBudgetExceeded();
            return Object.freeze({
                output: parseAgentJson(session.messages),
                ...(session.model?.id ? { modelId: session.model.id } : {}),
                toolCalls,
            });
        });
    }
}

function toolNames(tools: readonly ToolDefinition[]): readonly string[] {
    if (!Array.isArray(tools) || tools.length === 0) {
        throw new Error("Tooled Agent requires at least one Tool");
    }
    const names = new Set<string>();
    for (const tool of tools) {
        if (
            typeof tool?.name !== "string" ||
            !toolNamePattern.test(tool.name)
        ) {
            throw new Error("Tool name is invalid");
        }
        if (builtinToolNames.has(tool.name)) {
            throw new Error(`Tool "${tool.name}" is reserved`);
        }
        if (names.has(tool.name)) {
            throw new Error(`Tool "${tool.name}" is duplicated`);
        }
        if (typeof tool.execute !== "function") {
            throw new Error(`Tool "${tool.name}" has no execute function`);
        }
        names.add(tool.name);
    }
    return Object.freeze([...names]);
}
