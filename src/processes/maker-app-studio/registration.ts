/** 装配 Studio 回合的工作区、素材工具和服务端执行证据。 */
import { createRequire } from "node:module";
import {
    AgentExecutionFailure,
    AgentJsonSyntaxError,
} from "../../agent-runtime/failure.js";
import type { PiImage } from "../../agent-runtime/session.js";
import {
    type PiTooledAgent,
    ToolCallBudgetExceeded,
    type TooledAgentResult,
} from "../../agent-runtime/tooled.js";
import {
    defineProcessRegistration,
    failProcess,
    type ProcessRegistration,
} from "../../process-runtime/index.js";
import { loadTemplateImage } from "../template-from-image/image.js";
import { StudioAssets, type StudioImages } from "./assets.js";
import type { StudioCallbacks } from "./callbacks.js";
import { StudioProgress } from "./progress.js";
import { answerSchema, inputSchema, outputSchema } from "./schema.js";
import { workspaceTools } from "./tools.js";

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
            const progress = new StudioProgress(
                context.signal,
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
            let result: TooledAgentResult;
            let answer: { reply: string; notes: string[] };
            try {
                result = await context.runActivity("answer_question", () =>
                    options.agent.run({
                        prompt: JSON.stringify({
                            app: input.app,
                            history: input.history,
                            message: input.message,
                        }),
                        ...(reference ? { images: [reference] } : {}),
                        tools: [
                            ...workspaceTools(files, progress),
                            ...(assets ? [assets.tool()] : []),
                        ],
                        maxToolCalls: 44,
                        signal: progress.signal,
                    }),
                );
                await progress.flush();
                const parsed = answerSchema.safeParse(result.output);
                if (!parsed.success)
                    throw new AgentExecutionFailure({
                        stage: "request",
                        code: "invalid_contract",
                    });
                answer = parsed.data;
            } catch (error) {
                if (assets?.modelUsed)
                    return failProcess(
                        "DEPENDENCY_FAILURE_AFTER_COMMIT",
                        "素材生成可能已计费，本回合未能交付",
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
            return {
                reply: answer.reply,
                qaReport: {
                    compilePassed: false,
                    rounds: 0,
                    notes: answer.notes,
                },
                evidence: {
                    serviceVersion,
                    skillVersion: options.skillVersion,
                    modelsUsed: {
                        ...(result.modelId ? { agent: [result.modelId] } : {}),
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
        },
    });
}
