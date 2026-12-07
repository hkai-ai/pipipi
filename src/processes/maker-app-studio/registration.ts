/** 装配 Studio 素材生成与工作区编辑，交付答复、编译补丁和执行证据。 */
import { createRequire } from "node:module";
import {
    AgentExecutionFailure,
    AgentJsonSyntaxError,
} from "../../agent-runtime/failure.js";
import type { PiImage } from "../../agent-runtime/session.js";
import {
    type PiTooledAgent,
    ToolCallBudgetExceeded,
    type TooledAgentRequest,
    type TooledAgentResult,
} from "../../agent-runtime/tooled.js";
import {
    defineProcessRegistration,
    failProcess,
    type ProcessRegistration,
} from "../../process-runtime/index.js";
import { loadTemplateImage } from "../template-from-image/image.js";
import { StudioAssets, type StudioImages } from "./assets.js";
import { hardToolCallLimit, StudioBudget } from "./budget.js";
import { StudioCallbackRejected, type StudioCallbacks } from "./callbacks.js";
import { StudioProgress } from "./progress.js";
import { answerSchema, inputSchema, outputSchema } from "./schema.js";
import { workspaceTools } from "./tools.js";
import { StudioWorkspace } from "./workspace.js";

const agentTimeoutMs = 540_000;
const { version: serviceVersion } = createRequire(import.meta.url)(
    "../../../package.json",
) as { version: string };

export function createStudioRegistration(options: {
    callbacks: StudioCallbacks;
    images?: StudioImages;
    loadReference?: (url: string, signal: AbortSignal) => Promise<PiImage>;
    agent: Pick<PiTooledAgent, "run">;
    skillVersion: string;
}): ProcessRegistration {
    return defineProcessRegistration({
        id: "maker-app-studio-turn",
        version: "v1",
        inputSchema,
        outputSchema,
        timeoutMs: 600_000,
        outputMaxBytes: 1_048_576,
        activities: ["load_workspace", "load_reference", "answer_question"],
        async execute(input, context) {
            const deadline = AbortSignal.timeout(agentTimeoutMs);
            const turnSignal = AbortSignal.any([context.signal, deadline]);
            let files: ReadonlyMap<string, string>;
            try {
                files = await context.runActivity("load_workspace", () =>
                    options.callbacks.workspace(input.turnId, turnSignal),
                );
            } catch {
                return failProcess(
                    "DEPENDENCY_FAILURE",
                    "无法读取 Studio 工作区",
                );
            }
            let reference: PiImage | undefined;
            if (input.styleReferenceImageUrl) {
                const url = input.styleReferenceImageUrl;
                try {
                    const { data, mimeType } = await context.runActivity(
                        "load_reference",
                        () =>
                            (options.loadReference ?? loadTemplateImage)(
                                url,
                                turnSignal,
                            ),
                    );
                    reference = { data, mimeType };
                } catch {
                    return failProcess(
                        "DEPENDENCY_FAILURE",
                        "无法读取 Studio 风格参考图",
                    );
                }
            }
            const compileStop = new AbortController();
            const progress = new StudioProgress(
                AbortSignal.any([turnSignal, compileStop.signal]),
                (seq, steps, signal) =>
                    options.callbacks.progress(
                        input.turnId,
                        seq,
                        steps,
                        signal,
                    ),
            );
            const workspace = new StudioWorkspace(
                files,
                input.app.slug,
                Math.min(6, input.limits.maxCompiles),
                async (sources) => {
                    try {
                        const compiled = await options.callbacks.compile(
                            input.turnId,
                            sources,
                            progress.signal,
                        );
                        progress.record(
                            "compile",
                            compiled.status === "OK" ? "done" : "failed",
                        );
                        return compiled;
                    } catch (error) {
                        if (error instanceof StudioCallbackRejected)
                            compileStop.abort();
                        throw error;
                    }
                },
            );
            const budget = new StudioBudget(
                () => workspace.compileLimitReached,
                input.limits,
            );
            const assets =
                options.images &&
                new StudioAssets({
                    images: options.images,
                    callbacks: options.callbacks,
                    turnId: input.turnId,
                    progress,
                    budget,
                    reference,
                });
            const versions = {
                serviceVersion,
                skillVersion: options.skillVersion,
            };
            function deliveryFailure(
                code: "AGENT_FAILURE" | "DEPENDENCY_FAILURE",
                message: string,
            ) {
                return assets?.modelUsed
                    ? failProcess(
                          "DEPENDENCY_FAILURE_AFTER_COMMIT",
                          "素材生成可能已计费，本回合未能交付",
                      )
                    : failProcess(code, message);
            }
            try {
                const result = await context.runActivity(
                    "answer_question",
                    () =>
                        runAgent(options.agent, {
                            prompt: JSON.stringify({
                                app: input.app,
                                history: input.history,
                                message: input.message,
                            }),
                            ...(reference ? { images: [reference] } : {}),
                            tools: budget.wrap([
                                ...workspaceTools(workspace, progress),
                                ...(assets ? [assets.tool()] : []),
                            ]),
                            maxToolCalls: hardToolCallLimit,
                            signal: progress.signal,
                        }),
                );
                const answer = answerSchema.safeParse(result.output);
                progress.signal.throwIfAborted();
                if (!answer.success)
                    throw new AgentExecutionFailure({
                        stage: "schema",
                        code: "invalid_schema",
                    });
                await workspace.finish();
                await progress.flush();
                progress.signal.throwIfAborted();
                return {
                    reply: answer.data.reply,
                    ...workspace.report(answer.data.notes),
                    evidence: {
                        ...versions,
                        modelsUsed: {
                            ...(result.modelId
                                ? { agent: [result.modelId] }
                                : {}),
                            ...(assets?.modelUsed
                                ? { image: [assets.modelUsed] }
                                : {}),
                        },
                        toolCalls: result.toolCalls,
                        ...(budget.notified
                            ? { budgetStop: "soft" as const }
                            : {}),
                    },
                };
            } catch (error) {
                if (!progress.signal.aborted) await progress.flush();
                if (compileStop.signal.aborted)
                    return deliveryFailure(
                        "DEPENDENCY_FAILURE",
                        "无法编译 Studio 工作区",
                    );
                if (progress.failed)
                    return deliveryFailure(
                        "DEPENDENCY_FAILURE",
                        "无法更新 Studio 回合进度",
                    );
                const agentStopped =
                    deadline.aborted ||
                    error instanceof AgentExecutionFailure ||
                    error instanceof AgentJsonSyntaxError ||
                    error instanceof ToolCallBudgetExceeded;
                if (
                    agentStopped &&
                    (!progress.signal.aborted || deadline.aborted)
                ) {
                    const report = workspace.report([]);
                    if (report.qaReport.compilePassed) {
                        return {
                            reply: "已保留本轮最后一次编译通过的版本。",
                            ...report,
                            evidence: {
                                ...versions,
                                budgetStop: "hard" as const,
                                modelsUsed: assets?.modelUsed
                                    ? { image: [assets.modelUsed] }
                                    : {},
                                toolCalls:
                                    budget.toolCalls +
                                    Number(
                                        error instanceof ToolCallBudgetExceeded,
                                    ),
                            },
                        };
                    }
                }
                if (agentStopped)
                    return deliveryFailure(
                        "AGENT_FAILURE",
                        "未能生成有效的工作区答复",
                    );
                if (assets?.modelUsed)
                    return deliveryFailure(
                        "DEPENDENCY_FAILURE",
                        "无法交付 Studio 回合",
                    );
                throw error;
            } finally {
                progress.close();
            }
        },
    });
}

// Pi 可能还在等待会话关闭。自停时立即取成功快照，给外层 Attempt 留足交付时间。
async function runAgent(
    agent: Pick<PiTooledAgent, "run">,
    request: TooledAgentRequest,
) {
    const { signal } = request;
    signal.throwIfAborted();
    return new Promise<TooledAgentResult>((resolve, reject) => {
        const stop = () => reject(signal.reason);
        signal.addEventListener("abort", stop, { once: true });
        agent
            .run(request)
            .then(resolve, reject)
            .finally(() => {
                signal.removeEventListener("abort", stop);
            });
    });
}
