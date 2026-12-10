import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
    type CreateAgentSessionOptions,
    type CreateAgentSessionResult,
    defineTool,
    type ExtensionToolContext,
    ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import {
    configureOpenAI,
    parseOpenAIApiMode,
} from "../src/agent-runtime/pi.js";
import { PiSessionSupport } from "../src/agent-runtime/session.js";
import { skillPromptCacheKey } from "../src/agent-runtime/skills.js";
import {
    PiStructuredAgent,
    type PiStructuredAgentSessionFactory,
} from "../src/agent-runtime/structured.js";
import { PiTooledAgent } from "../src/agent-runtime/tooled.js";
import {
    createPosterSkillRefs,
    posterSkillVersion,
} from "../src/processes/poster/skills.js";

describe("OpenAI-compatible provider configuration", () => {
    it("routes the selected model through Chat Completions with reasoning off", async () => {
        const runtime = await ModelRuntime.create({
            modelsPath: null,
            refreshOnCreate: false,
        });

        configureOpenAI(runtime, {
            baseUrl: "https://gateway.example/v1",
            apiMode: "chat-completions",
            modelId: "gpt-5.6-terra",
        });

        const model = runtime.getModel("openai", "gpt-5.6-terra");
        expect(model).toMatchObject({
            api: "openai-completions",
            baseUrl: "https://gateway.example/v1",
            thinkingLevelMap: { off: "none" },
        });
    });

    it("rejects an unknown API mode", () => {
        expect(() => parseOpenAIApiMode("legacy-completions")).toThrow(
            "OPENAI_API_MODE must be responses or chat-completions",
        );
    });
});

describe("structured Pi Agent", () => {
    it("keeps an explicitly selected non-OpenAI provider independent of the shared OpenAI gateway", async () => {
        const modelRuntime = await createEmptyModelRuntime();
        const model = modelRuntime.getModels("anthropic")[0];
        if (!model) throw new Error("Missing built-in Anthropic model");
        const setKey = vi.spyOn(modelRuntime, "setRuntimeApiKey");
        const agent = new PiStructuredAgent({
            skills: createPosterSkillRefs(),
            instructions: ["Synthetic"],
            provider: "anthropic",
            model: model.id,
            gateway: {
                baseUrl: "https://text.example/v1",
                apiKey: "shared-key",
            },
            openAIApiMode: "chat-completions",
            modelRuntime,
            sessionFactory: async (options) => {
                expect(options.model?.provider).toBe("anthropic");
                return fakeSessionResult({
                    prompt: async () => {},
                    abort: async () => {},
                    dispose: () => {},
                    messages: [
                        {
                            role: "assistant",
                            content: [{ type: "text", text: "{}" }],
                            stopReason: "stop",
                        },
                    ],
                });
            },
        });
        await expect(
            agent.run({
                prompt: "Synthetic",
                signal: AbortSignal.timeout(5000),
            }),
        ).resolves.toMatchObject({ output: {} });
        expect(setKey).not.toHaveBeenCalled();
    });
    it("runs one isolated JSON session with fixed Skills and no Tools", async () => {
        const modelRuntime = await createEmptyModelRuntime();
        const prompt = vi.fn(async () => undefined);
        const abort = vi.fn(async () => undefined);
        const dispose = vi.fn();
        let captured: CreateAgentSessionOptions | undefined;
        const sessionFactory: PiStructuredAgentSessionFactory = async (
            options,
        ) => {
            captured = options;
            return fakeSessionResult({
                prompt,
                abort,
                dispose,
                messages: [
                    {
                        role: "assistant",
                        content: [
                            {
                                type: "text",
                                text: '{"status":"ready"}',
                            },
                        ],
                        stopReason: "stop",
                    },
                ],
                modelId: "test-model",
            });
        };
        const agent = new PiStructuredAgent({
            skills: createPosterSkillRefs(),
            instructions: ["Compile one structured result."],
            modelRuntime,
            sessionFactory,
        });

        const result = await agent.run({
            prompt: "/skill:minimal-zine-poster-prompt",
            signal: new AbortController().signal,
        });

        expect(result).toEqual({
            output: { status: "ready" },
            modelId: "test-model",
        });
        expect(prompt).toHaveBeenCalledOnce();
        expect(prompt).toHaveBeenCalledWith(
            "/skill:minimal-zine-poster-prompt",
            { expandPromptTemplates: false },
        );
        expect(abort).not.toHaveBeenCalled();
        expect(dispose).toHaveBeenCalledOnce();
        expect(captured).toMatchObject({
            noTools: "all",
            tools: [],
            customTools: [],
        });
        expect(captured?.settingsManager?.getCacheWarmingMode()).toBe("off");
        const systemPrompt = captured?.resourceLoader?.getSystemPrompt();
        expect(systemPrompt).toContain("Compile one structured result.");
        expect(systemPrompt).toContain(
            "This Runtime Skill performs prompt compilation only.",
        );
    });

    it("rejects an already aborted request and still disposes the session", async () => {
        const modelRuntime = await createEmptyModelRuntime();
        const prompt = vi.fn(async () => undefined);
        const dispose = vi.fn();
        const sessionFactory: PiStructuredAgentSessionFactory = async () =>
            fakeSessionResult({
                prompt,
                abort: vi.fn(async () => undefined),
                dispose,
                messages: [],
            });
        const agent = new PiStructuredAgent({
            skills: createPosterSkillRefs(),
            instructions: ["Compile one structured result."],
            modelRuntime,
            sessionFactory,
        });
        const controller = new AbortController();
        controller.abort();

        await expect(
            agent.run({
                prompt: "Return the result.",
                signal: controller.signal,
            }),
        ).rejects.toThrow("Agent request was aborted");
        expect(prompt).not.toHaveBeenCalled();
        expect(dispose).toHaveBeenCalledOnce();
    });

    it("requires provider and model to be configured together", () => {
        expect(
            () =>
                new PiStructuredAgent({
                    skills: createPosterSkillRefs(),
                    instructions: ["Compile one structured result."],
                    provider: "openai",
                }),
        ).toThrow("Pi provider and model must be configured together");
    });
});

describe("Pi SDK session isolation", () => {
    it.each([".pi", "agent"])(
        "会话系统提示忽略 %s 目录的 APPEND_SYSTEM.md",
        async (source) => {
            const cwd = mkdtempSync(join(tmpdir(), "pipipi-prompt-"));
            try {
                mkdirSync(join(cwd, source));
                const marker = "本地附加提示测试标记";
                writeFileSync(join(cwd, source, "APPEND_SYSTEM.md"), marker);
                const support = new PiSessionSupport({
                    cwd,
                    agentDir: join(cwd, "agent"),
                    skills: createPosterSkillRefs().map((ref) => ({
                        ...ref,
                        path: resolve(ref.path),
                    })),
                    instructions: ["固定会话指令"],
                    provider: "openai",
                    model: "gpt-5.6-terra",
                    modelRuntime: await createEmptyModelRuntime(),
                });
                const session = await support.open({
                    noTools: "all",
                    tools: [],
                });
                try {
                    expect(session.systemPrompt).toContain("固定会话指令");
                    expect(session.systemPrompt.includes(marker)).toBe(false);
                } finally {
                    session.dispose();
                }
            } finally {
                rmSync(cwd, { recursive: true, force: true });
            }
        },
    );

    it("ignores local settings and exposes only the supplied Tools without writing sessions", async () => {
        const agentDir = mkdtempSync(join(tmpdir(), "pipipi-pi-settings-"));
        writeFileSync(
            join(agentDir, "settings.json"),
            JSON.stringify({
                cacheWarming: "streaming",
                blockImages: true,
                defaultTools: ["bash", "read", "codemode"],
            }),
        );
        const support = new PiSessionSupport({
            skills: createPosterSkillRefs(),
            instructions: ["Compile one structured result."],
            agentDir,
            provider: "openai",
            model: "gpt-5.6-terra",
            modelRuntime: await createEmptyModelRuntime(),
        });
        const echo = defineTool({
            name: "echo",
            label: "Echo",
            description: "Return the supplied text.",
            parameters: Type.Object({ text: Type.String() }),
            execute: async (_id, args) => ({
                content: [{ type: "text", text: args.text }],
                details: {},
            }),
        });
        try {
            for (const tools of [[], [echo]]) {
                const session = await support.open({
                    noTools: tools.length ? "builtin" : "all",
                    tools: tools.map((tool) => tool.name),
                    customTools: tools,
                });
                try {
                    expect(session.settingsManager.getCacheWarmingMode()).toBe(
                        "off",
                    );
                    expect(session.settingsManager.getBlockImages()).toBe(
                        false,
                    );
                    expect(session.getActiveToolNames()).toEqual(
                        tools.map((tool) => tool.name),
                    );
                    expect(session.getCallableToolNames()).toEqual(
                        tools.map((tool) => tool.name),
                    );
                    expect(
                        session.getAllTools().map((tool) => tool.name),
                    ).toEqual(tools.map((tool) => tool.name));
                    expect(
                        session.resourceLoader
                            .getSkills()
                            .skills.map((skill) => skill.name),
                    ).toEqual(["minimal-zine-poster-prompt"]);
                    expect(session.systemPrompt).toContain(
                        "This Runtime Skill performs prompt compilation only.",
                    );
                    expect(session.messages).toEqual([]);
                } finally {
                    session.dispose();
                }
            }
            expect(readdirSync(agentDir)).toEqual(["settings.json"]);
        } finally {
            rmSync(agentDir, { recursive: true, force: true });
        }
    });
});

describe("tooled Pi Agent", () => {
    const echoTool = (name: string, calls: unknown[]) =>
        defineTool({
            name,
            label: name,
            description: `Echo through ${name}`,
            parameters: Type.Object({ value: Type.String() }),
            execute: async (_toolCallId, input) => {
                calls.push(input);
                return {
                    content: [{ type: "text" as const, text: input.value }],
                    details: {},
                };
            },
        });

    it("exposes exactly the listed Tools and counts the calls the model makes", async () => {
        const modelRuntime = await createEmptyModelRuntime();
        const calls: unknown[] = [];
        let captured: CreateAgentSessionOptions | undefined;
        const abort = vi.fn(async () => undefined);
        const dispose = vi.fn();
        const sessionFactory: PiStructuredAgentSessionFactory = async (
            options,
        ) => {
            captured = options;
            return fakeSessionResult({
                prompt: async () => {
                    // Stand in for the model: call the first Tool twice.
                    const tool = options.customTools?.[0];
                    if (!tool) throw new Error("no tool");
                    await tool.execute(
                        "c1",
                        { value: "one" },
                        undefined,
                        undefined,
                        fakeExtensionContext(),
                    );
                    await tool.execute(
                        "c2",
                        { value: "two" },
                        undefined,
                        undefined,
                        fakeExtensionContext(),
                    );
                },
                abort,
                dispose,
                messages: [
                    {
                        role: "assistant",
                        content: [{ type: "text", text: '{"done":true}' }],
                        stopReason: "stop",
                    },
                ],
                modelId: "test-model",
            });
        };
        const agent = new PiTooledAgent({
            skills: createPosterSkillRefs(),
            instructions: ["Plan with the Tools."],
            modelRuntime,
            sessionFactory,
        });

        const result = await agent.run({
            prompt: "Go.",
            tools: [echoTool("run_alpha", calls), echoTool("run_beta", [])],
            maxToolCalls: 3,
            signal: new AbortController().signal,
        });

        expect(result).toEqual({
            output: { done: true },
            modelId: "test-model",
            toolCalls: 2,
        });
        expect(calls).toEqual([{ value: "one" }, { value: "two" }]);
        expect(captured?.tools).toEqual(["run_alpha", "run_beta"]);
        expect(captured?.noTools).toBe("builtin");
        expect(captured?.customTools?.map((tool) => tool.name)).toEqual([
            "run_alpha",
            "run_beta",
        ]);
        expect(abort).not.toHaveBeenCalled();
        expect(dispose).toHaveBeenCalledOnce();
    });

    it("将已解码的 PNG 图片随文本交给模型会话", async () => {
        const prompt = vi.fn(async () => {});
        const png =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=";
        const agent = new PiTooledAgent({
            skills: createPosterSkillRefs(),
            instructions: ["Observe the reference."],
            modelRuntime: await createEmptyModelRuntime(),
            sessionFactory: async () =>
                fakeSessionResult({
                    prompt,
                    abort: async () => {},
                    dispose: () => {},
                    modelId: "vision-model",
                    modelInput: ["text", "image"],
                    messages: [
                        {
                            role: "assistant",
                            content: [{ type: "text", text: "{}" }],
                            stopReason: "stop",
                        },
                    ],
                }),
        });
        await agent.run({
            prompt: "Observe.",
            images: [{ data: png, mimeType: "image/png" }],
            tools: [echoTool("run_alpha", [])],
            maxToolCalls: 1,
            signal: new AbortController().signal,
        });
        expect(prompt).toHaveBeenCalledWith("Observe.", {
            expandPromptTemplates: false,
            images: [{ type: "image", data: png, mimeType: "image/png" }],
        });
    });

    it("aborts the session and fails once the Tool call budget is crossed", async () => {
        const modelRuntime = await createEmptyModelRuntime();
        const calls: unknown[] = [];
        const abort = vi.fn(async () => undefined);
        const dispose = vi.fn();
        let thirdCall: Promise<unknown> | undefined;
        const sessionFactory: PiStructuredAgentSessionFactory = async (
            options,
        ) =>
            fakeSessionResult({
                prompt: async () => {
                    const tool = options.customTools?.[0];
                    if (!tool) throw new Error("no tool");
                    for (const value of ["one", "two"]) {
                        await tool.execute(
                            "c",
                            { value },
                            undefined,
                            undefined,
                            fakeExtensionContext(),
                        );
                    }
                    thirdCall = tool
                        .execute(
                            "c3",
                            { value: "three" },
                            undefined,
                            undefined,
                            fakeExtensionContext(),
                        )
                        .catch((error: unknown) => error);
                    await thirdCall;
                },
                abort,
                dispose,
                messages: [
                    {
                        role: "assistant",
                        content: [{ type: "text", text: '{"done":true}' }],
                        stopReason: "stop",
                    },
                ],
            });
        const agent = new PiTooledAgent({
            skills: createPosterSkillRefs(),
            instructions: ["Plan with the Tools."],
            modelRuntime,
            sessionFactory,
        });

        await expect(
            agent.run({
                prompt: "Go.",
                tools: [echoTool("run_alpha", calls)],
                maxToolCalls: 2,
                signal: new AbortController().signal,
            }),
        ).rejects.toThrow("The Agent exceeded its Tool call budget");
        expect(calls).toEqual([{ value: "one" }, { value: "two" }]);
        await expect(thirdCall).resolves.toMatchObject({
            name: "ToolCallBudgetExceeded",
        });
        expect(abort).toHaveBeenCalledOnce();
        expect(dispose).toHaveBeenCalledOnce();
    });

    it.each([
        "read",
        "write",
        "edit",
        "bash",
        "ls",
        "find",
        "grep",
        "powershell",
    ])("拒绝注册与内置工具同名的 %s", async (name) => {
        const sessionFactory = vi.fn<PiStructuredAgentSessionFactory>();
        const agent = new PiTooledAgent({
            skills: createPosterSkillRefs(),
            instructions: ["Plan with the Tools."],
            modelRuntime: await createEmptyModelRuntime(),
            sessionFactory,
        });
        await expect(
            agent.run({
                prompt: "Go.",
                tools: [echoTool(name, [])],
                maxToolCalls: 1,
                signal: new AbortController().signal,
            }),
        ).rejects.toThrow(`Tool "${name}" is reserved`);
        expect(sessionFactory).not.toHaveBeenCalled();
    });

    it("rejects an empty, duplicated or malformed Tool surface before opening a session", async () => {
        const modelRuntime = await createEmptyModelRuntime();
        const sessionFactory = vi.fn<PiStructuredAgentSessionFactory>();
        const agent = new PiTooledAgent({
            skills: createPosterSkillRefs(),
            instructions: ["Plan with the Tools."],
            modelRuntime,
            sessionFactory,
        });
        const signal = new AbortController().signal;

        await expect(
            agent.run({ prompt: "Go.", tools: [], maxToolCalls: 1, signal }),
        ).rejects.toThrow("Tooled Agent requires at least one Tool");
        await expect(
            agent.run({
                prompt: "Go.",
                tools: [echoTool("run_alpha", []), echoTool("run_alpha", [])],
                maxToolCalls: 1,
                signal,
            }),
        ).rejects.toThrow('Tool "run_alpha" is duplicated');
        await expect(
            agent.run({
                prompt: "Go.",
                tools: [echoTool("Run-Alpha", [])],
                maxToolCalls: 1,
                signal,
            }),
        ).rejects.toThrow("Tool name is invalid");
        await expect(
            agent.run({
                prompt: "Go.",
                tools: [echoTool("run_alpha", [])],
                maxToolCalls: 0,
                signal,
            }),
        ).rejects.toThrow("Tooled Agent Tool call budget must be positive");
        expect(sessionFactory).not.toHaveBeenCalled();
    });
});

function fakeExtensionContext(): ExtensionToolContext {
    const context: Pick<ExtensionToolContext, "tools" | "executeTool"> = {
        tools: [],
        executeTool: async () => {
            throw new Error(
                "Nested Tool execution is not available in this fixture",
            );
        },
    };
    return context as ExtensionToolContext;
}

async function createEmptyModelRuntime(): Promise<ModelRuntime> {
    return ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
}

function fakeSessionResult(options: {
    prompt: (message: string) => Promise<void>;
    abort: () => Promise<void>;
    dispose: () => void;
    messages: unknown[];
    modelId?: string;
    modelInput?: readonly ("text" | "image")[];
}): CreateAgentSessionResult {
    return {
        session: {
            prompt: options.prompt,
            abort: options.abort,
            dispose: options.dispose,
            messages: options.messages,
            ...(options.modelId
                ? {
                      model: {
                          id: options.modelId,
                          input: options.modelInput ?? ["text"],
                      },
                  }
                : {}),
        },
    } as unknown as CreateAgentSessionResult;
}

describe("Pi session system prompt order and cache key", () => {
    const open = async (extra: {
        skillFirst?: boolean;
        promptCacheKey?: string;
    }) => {
        const agentDir = mkdtempSync(join(tmpdir(), "pi-order-"));
        const support = new PiSessionSupport({
            skills: createPosterSkillRefs(),
            instructions: ["TASK-INSTRUCTION-MARKER"],
            agentDir,
            provider: "openai",
            model: "gpt-5.6-terra",
            modelRuntime: await createEmptyModelRuntime(),
            ...extra,
        });
        const session = await support.open(
            { noTools: "all", tools: [], customTools: [] },
            ["SUFFIX-MARKER"],
        );
        return {
            session,
            cleanup: () => {
                session.dispose();
                rmSync(agentDir, { recursive: true, force: true });
            },
        };
    };
    const skillMarker = "This Runtime Skill performs prompt compilation only.";

    it("keeps instructions before the Skill by default", async () => {
        const { session, cleanup } = await open({});
        try {
            const prompt = session.systemPrompt;
            expect(prompt.indexOf("TASK-INSTRUCTION-MARKER")).toBeLessThan(
                prompt.indexOf(skillMarker),
            );
            expect(prompt.indexOf("SUFFIX-MARKER")).toBeGreaterThan(
                prompt.indexOf(skillMarker),
            );
        } finally {
            cleanup();
        }
    });

    it("puts the Skill first so differing instructions share one prefix", async () => {
        const { session, cleanup } = await open({ skillFirst: true });
        try {
            const prompt = session.systemPrompt;
            const skill = prompt.indexOf(skillMarker);
            expect(skill).toBeGreaterThanOrEqual(0);
            expect(skill).toBeLessThan(
                prompt.indexOf("TASK-INSTRUCTION-MARKER"),
            );
            expect(prompt.indexOf("TASK-INSTRUCTION-MARKER")).toBeLessThan(
                prompt.indexOf("SUFFIX-MARKER"),
            );
        } finally {
            cleanup();
        }
    });

    it("pins prompt_cache_key only when configured and rejects malformed keys", async () => {
        const plain = await open({});
        const keyed = await open({ promptCacheKey: "skill-name:v2" });
        try {
            const model = keyed.session.model;
            const base = { model: "m", input: [] };
            expect(
                await keyed.session.agent.onPayload?.(base, model as never),
            ).toEqual({ ...base, prompt_cache_key: "skill-name:v2" });
            expect(
                await keyed.session.agent.onPayload?.(base, {
                    api: "anthropic-messages",
                } as never),
            ).toEqual(base);
            expect(
                await keyed.session.agent.onPayload?.(base, {
                    api: "openai-responses",
                    compat: { promptCacheKeyMode: "disabled" },
                } as never),
            ).toEqual(base);
            expect(
                await plain.session.agent.onPayload?.(base, model as never),
            ).not.toHaveProperty("prompt_cache_key", "skill-name:v2");
        } finally {
            plain.cleanup();
            keyed.cleanup();
        }
        expect(
            () =>
                new PiSessionSupport({
                    skills: createPosterSkillRefs(),
                    instructions: ["x"],
                    promptCacheKey: "x".repeat(65),
                }),
        ).toThrow("prompt cache key");
    });

    it("derives deterministic <=64-char cache keys from bound Skill refs", () => {
        expect(skillPromptCacheKey(createPosterSkillRefs())).toBe(
            `minimal-zine-poster-prompt:${posterSkillVersion}`,
        );
        const longKey = skillPromptCacheKey([
            {
                name: "alpha-skill-with-a-very-long-identifier",
                path: "a",
                version: "v10",
            },
            {
                name: "beta-skill-with-another-long-identifier",
                path: "b",
                version: "v20",
            },
        ]);
        expect(longKey.length).toBeLessThanOrEqual(64);
        expect(longKey).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/u);
    });
});

describe("Pi session host credential isolation", () => {
    const captureRuntime = async (gateway?: {
        baseUrl: string;
        apiKey: string;
    }) => {
        let runtime: ModelRuntime | undefined;
        const support = new PiSessionSupport({
            skills: createPosterSkillRefs(),
            instructions: ["x"],
            ...(gateway
                ? { gateway, provider: "openai", model: "gpt-5.6-terra" }
                : {}),
            sessionFactory: async (options) => {
                runtime = options.modelRuntime;
                return fakeSessionResult({
                    prompt: async () => {},
                    abort: async () => {},
                    dispose: () => {},
                    messages: [],
                });
            },
        });
        const session = await support.open({
            noTools: "all",
            tools: [],
            customTools: [],
        });
        session.dispose();
        if (!runtime) throw new Error("Model Runtime was not captured");
        return runtime;
    };

    for (const [name, gateway] of [
        ["no gateway key", undefined],
        [
            "gateway key",
            { baseUrl: "https://gateway.example/v1", apiKey: "gw-key" },
        ],
    ] as const) {
        it(`ignores host Pi auth.json and models.json (${name})`, async () => {
            const home = mkdtempSync(join(tmpdir(), "pipipi-host-pi-"));
            const saved = {
                dir: process.env.PI_CODING_AGENT_DIR,
                key: process.env.ANTHROPIC_API_KEY,
            };
            try {
                writeFileSync(
                    join(home, "auth.json"),
                    JSON.stringify({
                        anthropic: { type: "api_key", key: "host-file-key" },
                    }),
                );
                writeFileSync(
                    join(home, "models.json"),
                    JSON.stringify({
                        providers: {
                            hostprov: {
                                baseUrl: "https://host.invalid/v1",
                                apiKey: "k",
                                api: "openai-completions",
                                models: [{ id: "host-model" }],
                            },
                        },
                    }),
                );
                process.env.PI_CODING_AGENT_DIR = home;
                delete process.env.ANTHROPIC_API_KEY;
                const runtime = await captureRuntime(gateway);
                expect(runtime.getModel("hostprov", "host-model")).toBe(
                    undefined,
                );
                expect(await runtime.getAuth("anthropic")).toBe(undefined);

                process.env.ANTHROPIC_API_KEY = "env-key";
                const fromEnv = await runtime.getAuth("anthropic");
                expect(fromEnv?.auth.apiKey).toBe("env-key");
            } finally {
                for (const [name, value] of [
                    ["PI_CODING_AGENT_DIR", saved.dir],
                    ["ANTHROPIC_API_KEY", saved.key],
                ] as const) {
                    if (value === undefined) delete process.env[name];
                    else process.env[name] = value;
                }
                rmSync(home, { recursive: true, force: true });
            }
        });
    }
});
