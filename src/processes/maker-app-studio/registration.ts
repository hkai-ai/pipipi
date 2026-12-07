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
} from "../../agent-runtime/tooled.js";
import {
    defineProcessRegistration,
    failProcess,
    type ProcessRegistration,
} from "../../process-runtime/index.js";
import { loadTemplateImage } from "../template-from-image/image.js";
import { StudioAssets, type StudioImages } from "./assets.js";
import { StudioCallbackRejected, type StudioCallbacks } from "./callbacks.js";
import { StudioProgress } from "./progress.js";
import { answerSchema, inputSchema, outputSchema } from "./schema.js";
import { workspaceTools } from "./tools.js";
import { StudioWorkspace } from "./workspace.js";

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
            let files: ReadonlyMap<string, string>;
            try {
                files = await context.runActivity("load_workspace", () =>
                    options.callbacks.workspace(input.turnId, context.signal),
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
                                context.signal,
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
                AbortSignal.any([context.signal, compileStop.signal]),
                (seq, steps, signal) =>
                    options.callbacks.progress(
                        input.turnId,
                        seq,
                        steps,
                        signal,
                    ),
            );
            const assets =
                options.images &&
                new StudioAssets({
                    images: options.images,
                    callbacks: options.callbacks,
                    turnId: input.turnId,
                    progress,
                    limits: input.limits,
                    reference,
                });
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
            try {
                const result = await context.runActivity(
                    "answer_question",
                    () =>
                        options.agent.run({
                            prompt: JSON.stringify({
                                app: input.app,
                                history: input.history,
                                message: input.message,
                            }),
                            ...(reference ? { images: [reference] } : {}),
                            tools: [
                                ...workspaceTools(workspace, progress),
                                ...(assets ? [assets.tool()] : []),
                            ],
                            maxToolCalls: 44,
                            signal: progress.signal,
                        }),
                );
                const answer = answerSchema.safeParse(result.output);
                progress.signal.throwIfAborted();
                if (answer.success) await workspace.finish();
                await progress.flush();
                if (!answer.success)
                    throw new AgentExecutionFailure({
                        stage: "request",
                        code: "invalid_contract",
                    });
                return {
                    reply: answer.data.reply,
                    ...workspace.report(answer.data.notes),
                    evidence: {
                        serviceVersion,
                        skillVersion: options.skillVersion,
                        modelsUsed: {
                            ...(result.modelId
                                ? { agent: [result.modelId] }
                                : {}),
                            ...(assets?.modelUsed
                                ? { image: [assets.modelUsed] }
                                : {}),
                        },
                        ...(assets?.budgetStop
                            ? { budgetStop: "soft" as const }
                            : {}),
                        toolCalls: result.toolCalls,
                    },
                };
            } catch (error) {
                if (assets?.modelUsed)
                    return failProcess(
                        "DEPENDENCY_FAILURE_AFTER_COMMIT",
                        "素材生成可能已计费，本回合未能交付",
                    );
                if (compileStop.signal.aborted)
                    return failProcess(
                        "DEPENDENCY_FAILURE",
                        "无法编译 Studio 工作区",
                    );
                if (progress.failed)
                    return failProcess(
                        "DEPENDENCY_FAILURE",
                        "无法更新 Studio 回合进度",
                    );
                if (
                    error instanceof AgentExecutionFailure ||
                    error instanceof AgentJsonSyntaxError ||
                    error instanceof ToolCallBudgetExceeded
                )
                    return failProcess(
                        "AGENT_FAILURE",
                        "未能生成有效的工作区答复",
                    );
                throw error;
            } finally {
                progress.close();
            }
        },
    });
}
