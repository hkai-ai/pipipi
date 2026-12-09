import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { AgentJsonSyntaxError } from "../src/agent-runtime/failure.js";
import type {
    TooledAgentRequest,
    TooledAgentResult,
} from "../src/agent-runtime/tooled.js";
import { createProcessingApplication } from "../src/api/application.js";
import { OpenAIImageGenerationClient } from "../src/business-api/openai-image-generation.js";
import { createProcessExecutor } from "../src/processes/catalog.js";
import {
    type AssetResult,
    withMissingAssetNotice,
} from "../src/processes/maker-app-studio/assets.js";
import { StudioCallbacks } from "../src/processes/maker-app-studio/callbacks.js";
import { createStudioRegistration } from "../src/processes/maker-app-studio/registration.js";

const turnId = "cm0123456789abcdefghijklm";
const input = {
    turnId,
    app: { appId: "demo", title: "示例", slug: "demo" },
    history: [],
    message: "画三张素材",
    workspaceSummary: { vendorVersion: "v1.1.0", fileCount: 1, totalBytes: 13 },
    limits: {
        maxNewAssets: 8,
        maxUsdCents: 200,
        maxVisualChecks: 0,
        maxCompiles: 6,
    },
};
const manifest = { slug: "demo", vendorVersion: "v1.1.0", assets: [] };
const entry = (label: string, hex: string) => ({
    id: `asset-${hex}`,
    path: `/assets/${hex.repeat(48)}.png`,
    mime: "image/png",
    width: 2,
    height: 1,
    hasAlpha: true,
    label,
    group: "食材",
    source: "pipipi_ai",
    aiGenerated: true,
});
const accepted = (label: string, hex: string) =>
    Response.json({
        status: "accepted",
        assetId: `row-${hex}`,
        manifestEntry: entry(label, hex),
    });
const finished: TooledAgentResult = {
    output: { reply: "已处理素材", notes: [] },
    toolCalls: 1,
};

type ToolResponse = { instruction?: string; results: AssetResult[] };

async function paint(
    agent: TooledAgentRequest,
    labels: string[],
    firstPrompt?: string,
): Promise<ToolResponse> {
    const tool = agent.tools.find((tool) => tool.name === "generate_assets");
    if (!tool) throw new Error("缺少素材工具");
    const result = await tool.execute(
        "paint",
        {
            assets: labels.map((label, index) => ({
                label,
                group: "食材",
                prompt:
                    index === 0 && firstPrompt !== undefined
                        ? firstPrompt
                        : `画一个${label}`,
            })),
        },
        agent.signal,
        undefined,
        {} as never,
    );
    if (result.content[0]?.type !== "text") throw new Error("缺少素材回执");
    return JSON.parse(result.content[0].text);
}

async function callWorkspaceTool(
    agent: TooledAgentRequest,
    name: "write_file" | "compile",
    args: Record<string, string> = {},
) {
    const tool = agent.tools.find((tool) => tool.name === name);
    if (!tool) throw new Error(`缺少工具 ${name}`);
    const response = await tool.execute(
        name,
        args,
        agent.signal,
        undefined,
        {} as never,
    );
    const [message] = response.content;
    if (message.type !== "text") throw new Error("缺少工具结果");
    return JSON.parse(message.text);
}

async function studio(options: {
    run: (agent: TooledAgentRequest) => Promise<TooledAgentResult>;
    upload: (form: FormData) => Response | Promise<Response>;
    compile?: (body: {
        files: Record<string, string>;
        publishPreview: boolean;
    }) => Response;
    pixels?: number[];
    pngBytes?: number;
    loadReference?: (
        url: string,
        signal: AbortSignal,
    ) => Promise<{ data: string; mimeType: "image/png" }>;
}) {
    const fixture = await sharp(
        Buffer.from(options.pixels ?? [0, 0, 0, 0, 255, 0, 0, 255]),
        { raw: { width: 2, height: 1, channels: 4 } },
    )
        .png()
        .toBuffer();
    const png = options.pngBytes
        ? Buffer.concat([
              fixture,
              Buffer.alloc(options.pngBytes - fixture.length),
          ])
        : fixture;
    const render = vi.fn<typeof fetch>(async () =>
        Response.json({ data: [{ b64_json: png.toString("base64") }] }),
    );
    const steps: { assetIds?: string[] }[][] = [];
    const registration = createStudioRegistration({
        agent: { run: options.run },
        skillVersion: "test",
        loadReference: options.loadReference,
        images: new OpenAIImageGenerationClient({
            apiKey: "test",
            fetch: render,
        }),
        callbacks: new StudioCallbacks(
            "https://studio.example",
            "test-only-studio-secret-000000000000",
            async (url, init) => {
                if (String(url).endsWith("/workspace"))
                    return Response.json({
                        files: { "maker.app.json": JSON.stringify(manifest) },
                        assets: [],
                        revision: 1,
                    });
                if (String(url).endsWith("/compile") && options.compile)
                    return options.compile(JSON.parse(String(init?.body)));
                if (String(url).endsWith("/progress")) {
                    steps.push(JSON.parse(String(init?.body)).steps);
                    return new Response(null, { status: 204 });
                }
                expect(String(url)).toBe(
                    `https://studio.example/maker-studio/turns/${turnId}/assets`,
                );
                expect(init?.method).toBe("POST");
                const httpRequest = new Request(url, init);
                expect(httpRequest.headers.get("content-type")).toMatch(
                    /^multipart\/form-data;/u,
                );
                return options.upload(await httpRequest.formData());
            },
        ),
    });
    const executor = createProcessExecutor({ registrations: [registration] });
    return {
        render,
        png,
        steps,
        async execute(override = {}) {
            const app = createProcessingApplication({ executor });
            try {
                const { url } = await app.listen();
                const response = await fetch(`${url}/execute`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        process: "maker-app-studio-turn",
                        version: "v1",
                        input: { ...input, ...override },
                    }),
                });
                return await response.json();
            } finally {
                await app.close();
            }
        },
    };
}

it("三张素材逐张推送，Agent 只采用另两张回执，回复末尾列出被拒的素材", async () => {
    const uploads: FormData[] = [];
    let receipts: ToolResponse | undefined;
    const files = {
        "maker.app.json": JSON.stringify({
            ...manifest,
            assets: [entry("汉堡", "a"), entry("蘑菇", "b")],
        }),
    };
    const compile = vi.fn(() =>
        Response.json({ status: "OK", bundleHash: "compiled-assets" }),
    );
    const turn = await studio({
        compile,
        upload(form) {
            uploads.push(form);
            const label = String(form.get("label"));
            return label === "辣椒"
                ? Response.json({ status: "rejected", reason: "MODERATION" })
                : accepted(label, label === "汉堡" ? "a" : "b");
        },
        async run(agent) {
            const read = agent.tools.find((tool) => tool.name === "read_file");
            if (!read) throw new Error("缺少读取 manifest 的工具");
            const file = await read.execute(
                "manifest",
                { path: "maker.app.json" },
                agent.signal,
                undefined,
                {} as never,
            );
            if (file.content[0]?.type !== "text")
                throw new Error("缺少 manifest");
            const current: { assets: unknown[] } = JSON.parse(
                file.content[0].text,
            );
            receipts = await paint(agent, ["汉堡", "辣椒", "蘑菇"]);
            for (const item of receipts.results) {
                if (item.status === "accepted")
                    current.assets.push(item.manifestEntry);
            }
            const write = agent.tools.find(
                (tool) => tool.name === "write_file",
            );
            if (!write) throw new Error("缺少写入清单的工具");
            await write.execute(
                "manifest-update",
                { path: "maker.app.json", content: JSON.stringify(current) },
                agent.signal,
                undefined,
                {} as never,
            );
            return { ...finished, toolCalls: 3 };
        },
    });
    expect(await turn.execute()).toMatchObject({
        status: "succeeded",
        output: {
            reply: "已处理素材\n\n以下素材没有加入应用：\n- 辣椒：未通过内容安全审核\n可以调整描述后再发一次。",
            filePatch: { files },
            lastCompiledBundleHash: "compiled-assets",
            qaReport: { rounds: 1, compilePassed: true },
            evidence: {
                toolCalls: 3,
                modelsUsed: { image: ["gpt-image-2.6-sunburst"] },
            },
        },
        cost: { amount: 0.12, complete: true },
    });
    expect(receipts).toMatchObject({
        results: [
            { status: "accepted", manifestEntry: entry("汉堡", "a") },
            { status: "rejected", reason: "MODERATION" },
            { status: "accepted", manifestEntry: entry("蘑菇", "b") },
        ],
    });
    expect(compile).toHaveBeenCalledExactlyOnceWith({
        files,
        publishPreview: false,
    });
    expect(turn.steps.at(-1)?.flatMap((step) => step.assetIds ?? [])).toEqual([
        "row-a",
        "row-b",
    ]);
    expect(uploads.map((f) => f.get("label"))).toEqual([
        "汉堡",
        "辣椒",
        "蘑菇",
    ]);
    expect(new Set(uploads.map((f) => f.get("clientRef"))).size).toBe(3);
    for (const form of uploads) {
        const file = form.get("image");
        expect(form.get("group")).toBe("食材");
        expect(file).toBeInstanceOf(Blob);
        expect(Buffer.from(await (file as Blob).arrayBuffer())).toEqual(
            turn.png,
        );
    }
    for (const [, init] of turn.render.mock.calls) {
        expect(JSON.parse(String(init?.body))).toMatchObject({
            background: "transparent",
            output_format: "png",
            model: "gpt-image-2.6-sunburst",
            size: "1024x1024",
            n: 1,
        });
    }
});

it("/execute 的完整估价含拒审图，503 和断线只重推同一张图", async () => {
    const pushed: FormData[] = [];
    const turn = await studio({
        upload(form) {
            pushed.push(form);
            if (pushed.length === 1) throw new TypeError("断线");
            if (pushed.length === 2) return new Response(null, { status: 503 });
            return pushed.length === 3
                ? accepted("汉堡", "a")
                : Response.json({ status: "rejected", reason: "BLOCKED" });
        },
        async run(agent) {
            await paint(agent, ["汉堡", "辣椒"]);
            return finished;
        },
    });
    expect(await turn.execute()).toMatchObject({
        status: "succeeded",
        cost: {
            currency: "USD",
            amount: 0.08,
            complete: true,
            source: "estimate",
        },
    });
    expect(turn.render).toHaveBeenCalledTimes(2);
    const refs = pushed.map((f) => f.get("clientRef"));
    expect(refs).toHaveLength(4);
    expect(refs.slice(0, 3)).toEqual(Array(3).fill(refs[0]));
    expect(refs[3]).not.toBe(refs[0]);
});

it.each([
    { maxUsdCents: 8, maxNewAssets: 8, rendered: 2 },
    { maxUsdCents: 7, maxNewAssets: 8, rendered: 1 },
    { maxUsdCents: 3, maxNewAssets: 8, rendered: 0 },
    { maxUsdCents: 200, maxNewAssets: 1, rendered: 1 },
])(
    "预算或可采纳额度不足时中途收尾，后续调用也不再生图 %j",
    async ({ maxUsdCents, maxNewAssets, rendered }) => {
        const observations: ToolResponse[] = [];
        const turn = await studio({
            upload: (form) => accepted(String(form.get("label")), "a"),
            async run(agent) {
                observations.push(await paint(agent, ["汉堡", "辣椒", "蘑菇"]));
                observations.push(await paint(agent, ["烤肠"]));
                return { ...finished, toolCalls: 2 };
            },
        });
        const result = await turn.execute({
            limits: { ...input.limits, maxNewAssets, maxUsdCents },
        });
        expect(result).toMatchObject({
            status: "succeeded",
            output: { evidence: { budgetStop: "soft" } },
        });
        for (const observation of observations)
            expect(observation).toMatchObject({
                ok: false,
                code: "BUDGET_REACHED",
                instruction: expect.any(String),
            });
        expect(observations[0].results).toHaveLength(rendered);
        expect(observations[1].results).toEqual([]);
        expect(turn.render).toHaveBeenCalledTimes(rendered);
    },
);

it.each(["accepted", "LIMIT"])(
    "素材采纳数达限或入库返回 %s 后，继续编译但停止生图",
    async (receipt) => {
        const compile = vi.fn(() =>
            Response.json({ status: "OK", bundleHash: "red" }),
        );
        const upload = vi.fn(() =>
            receipt === "accepted"
                ? accepted("汉堡", "a")
                : Response.json({ status: "rejected", reason: "LIMIT" }),
        );
        const turn = await studio({
            compile,
            upload,
            async run(agent) {
                await callWorkspaceTool(agent, "write_file", {
                    path: "src/title.css",
                    content: "h1 { color: red }",
                });
                const batch = await paint(agent, ["汉堡", "蘑菇"]);
                expect(batch).toMatchObject({
                    ok: false,
                    code: "BUDGET_REACHED",
                    results: [
                        receipt === "accepted"
                            ? {
                                  status: "accepted",
                                  manifestEntry: entry("汉堡", "a"),
                              }
                            : { status: "rejected", reason: "LIMIT" },
                    ],
                });
                expect(await callWorkspaceTool(agent, "compile")).toMatchObject(
                    { status: "OK", bundleHash: "red" },
                );
                expect(await paint(agent, ["辣椒"])).toMatchObject({
                    code: "BUDGET_REACHED",
                    results: [],
                });
                return { ...finished, toolCalls: 4 };
            },
        });
        expect(
            await turn.execute({
                limits: {
                    ...input.limits,
                    maxNewAssets: receipt === "accepted" ? 1 : 8,
                },
            }),
        ).toMatchObject({
            status: "succeeded",
            output: {
                evidence: { budgetStop: "soft", toolCalls: 4 },
                qaReport: { rounds: 1, compilePassed: true },
            },
            cost: { amount: 0.04, complete: true },
        });
        expect(turn.render).toHaveBeenCalledTimes(1);
        expect(upload).toHaveBeenCalledTimes(1);
        expect(compile).toHaveBeenCalledTimes(1);
    },
);

it.each([false, true])(
    "生图后 Agent 返回非 JSON，按成功编译快照是否存在交付（%s）",
    async (compiled) => {
        const turn = await studio({
            upload: () => accepted("汉堡", "a"),
            compile: () => Response.json({ status: "OK", bundleHash: "good" }),
            async run(agent) {
                await paint(agent, ["汉堡"]);
                if (compiled) {
                    await callWorkspaceTool(agent, "write_file", {
                        path: "src/title.css",
                        content: "h1 { color: red }",
                    });
                    await callWorkspaceTool(agent, "compile");
                }
                throw new AgentJsonSyntaxError("无效输出");
            },
        });
        const result = await turn.execute();
        expect(result.cost).toMatchObject({ amount: 0.04, complete: true });
        expect(result).toMatchObject(
            compiled
                ? {
                      status: "succeeded",
                      output: {
                          lastCompiledBundleHash: "good",
                          filePatch: {
                              files: { "src/title.css": "h1 { color: red }" },
                          },
                          evidence: {
                              budgetStop: "hard",
                              modelsUsed: { image: ["gpt-image-2.6-sunburst"] },
                          },
                      },
                  }
                : {
                      status: "failed",
                      error: { code: "DEPENDENCY_FAILURE_AFTER_COMMIT" },
                  },
        );
    },
);

it.each([0, 255])(
    "alpha 全为 %s 的成图拒绝推送，保留本张估价",
    async (alpha) => {
        const upload = vi.fn(() => accepted("食材", "a"));
        let receipt: ToolResponse | undefined;
        const turn = await studio({
            upload,
            pixels: [0, 0, 0, alpha, 255, 0, 0, alpha],
            async run(agent) {
                receipt = await paint(agent, ["食材"]);
                return finished;
            },
        });
        expect(await turn.execute()).toMatchObject({
            status: "succeeded",
            cost: { amount: 0.04, complete: true },
        });
        expect(upload).not.toHaveBeenCalled();
        expect(receipt).toMatchObject({
            results: [{ status: "rejected", reason: "INVALID_IMAGE" }],
        });
    },
);

it("整轮只读取一次参考图，Agent 和两次透明底编辑都收到图片而非签名地址", async () => {
    const reference = await sharp({
        create: { width: 64, height: 64, channels: 3, background: "#008800" },
    })
        .png()
        .toBuffer();
    const attachment = {
        data: reference.toString("base64"),
        mimeType: "image/png" as const,
    };
    const url = "https://studio.example/reference.png?signature=example";
    const loadReference = vi.fn(async () => attachment);
    let seenImages: TooledAgentRequest["images"];
    let prompt = "";
    const turn = await studio({
        loadReference,
        upload: (form) => accepted(String(form.get("label")), "a"),
        async run(agent) {
            seenImages = agent.images;
            prompt = agent.prompt;
            await paint(agent, ["汉堡", "蘑菇"]);
            return finished;
        },
    });
    expect(await turn.execute({ styleReferenceImageUrl: url })).toMatchObject({
        status: "succeeded",
        cost: { amount: 0.08, complete: true },
    });
    expect(loadReference).toHaveBeenCalledExactlyOnceWith(
        url,
        expect.any(AbortSignal),
    );
    expect(seenImages).toEqual([attachment]);
    expect(prompt).not.toContain("signature");
    for (const [target, init] of turn.render.mock.calls) {
        expect(String(target)).toMatch(/\/images\/edits$/);
        const form = init?.body as FormData;
        expect(form.get("background")).toBe("transparent");
        expect(
            Buffer.from(await (form.get("image[]") as Blob).arrayBuffer()),
        ).toEqual(reference);
    }
});

it("图片本身刚好 4 MiB 时，multipart 信封超限也不推送", async () => {
    const upload = vi.fn(() => accepted("食材", "a"));
    let receipt: ToolResponse | undefined;
    const turn = await studio({
        upload,
        pngBytes: 4 * 1024 * 1024,
        async run(agent) {
            receipt = await paint(agent, ["食材"]);
            return finished;
        },
    });
    expect(await turn.execute()).toMatchObject({
        status: "succeeded",
        cost: { amount: 0.04 },
    });
    expect(upload).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({
        results: [{ status: "rejected", reason: "INVALID_IMAGE" }],
    });
});

it.each([503, 502])(
    "素材回调持续 %s 只拒绝该张，继续采纳下一张",
    async (status) => {
        let retries = 0;
        const upload = vi.fn((form: FormData) =>
            form.get("label") === "汉堡"
                ? new Response(null, {
                      status,
                      headers: { "Retry-After": retries++ === 0 ? "0" : "60" },
                  })
                : accepted("辣椒", "b"),
        );
        let receipts: ToolResponse | undefined;
        const turn = await studio({
            upload,
            async run(agent) {
                receipts = await paint(agent, ["汉堡", "辣椒"]);
                return finished;
            },
        });
        expect(await turn.execute()).toMatchObject({
            status: "succeeded",
            cost: { amount: 0.08, complete: true },
        });
        expect(receipts?.results).toMatchObject([
            { status: "rejected", reason: "CALLBACK_UNAVAILABLE" },
            { status: "accepted", assetId: "row-b" },
        ]);
        expect(upload).toHaveBeenCalledTimes(3);
        expect(turn.render).toHaveBeenCalledTimes(2);
    },
);

it.each([401, 403, 409])(
    "付费后素材回调 %s 终止回合，即使 Agent 尝试交付也不会重画",
    async (status) => {
        const upload = vi.fn(() => new Response("私有诊断", { status }));
        const turn = await studio({
            upload,
            compile: () => Response.json({ status: "OK", bundleHash: "good" }),
            async run(agent) {
                await callWorkspaceTool(agent, "write_file", {
                    path: "src/app.ts",
                    content: "已编译",
                });
                await callWorkspaceTool(agent, "compile");
                await paint(agent, ["食材"]).catch(() => undefined);
                return finished;
            },
        });
        expect(await turn.execute()).toMatchObject({
            status: "failed",
            error: { code: "DEPENDENCY_FAILURE_AFTER_COMMIT" },
            cost: { amount: 0.04, complete: true },
        });
        expect(turn.render).toHaveBeenCalledTimes(1);
        expect(upload).toHaveBeenCalledTimes(1);
    },
);

it.each(["发出前校验失败", "供应商拒绝", "发出后超时"])(
    "单张%s后仍交付下一张素材并按派发结果计费",
    async (failure) => {
        const report = vi.spyOn(console, "error").mockImplementation(() => {});
        let receipts: ToolResponse | undefined;
        const turn = await studio({
            upload: () => accepted("蘑菇", "b"),
            async run(agent) {
                receipts = await paint(
                    agent,
                    ["汉堡", "蘑菇"],
                    failure === "发出前校验失败" ? " " : undefined,
                );
                return finished;
            },
        });
        if (failure === "供应商拒绝")
            turn.render.mockResolvedValueOnce(
                Response.json({}, { status: 400 }),
            );
        if (failure === "发出后超时")
            turn.render.mockRejectedValueOnce(
                new DOMException("超时", "TimeoutError"),
            );
        expect(await turn.execute()).toMatchObject({
            status: "succeeded",
            cost: { amount: 0.04, complete: failure !== "发出后超时" },
        });
        expect(receipts).toMatchObject({
            results: [
                { status: "rejected", reason: "GENERATION_FAILED" },
                { status: "accepted", assetId: "row-b" },
            ],
        });
        // 生图失败须留痕：供应商报错原文只在日志里，不回给 Agent。
        const events = report.mock.calls.map(([line]) =>
            JSON.parse(String(line)),
        );
        expect(events).toEqual([
            expect.objectContaining({
                event: "maker_studio_asset_generation_failed",
                model: "gpt-image-2.6-sunburst",
                dispatched: failure !== "发出前校验失败",
                ...(failure === "供应商拒绝" ? { status: 400 } : {}),
            }),
        ]);
        expect(events[0].turnId).toEqual(expect.any(String));
        report.mockRestore();
    },
);

it("未加入的素材超过八张时只列前八张，回复过长时截断正文保留清单", () => {
    const missing = Array.from({ length: 10 }, (_, i) => ({
        label: `素材${i + 1}`,
        reason: i % 2 ? ("GENERATION_FAILED" as const) : ("BLOCKED" as const),
    }));
    const reply = withMissingAssetNotice("好".repeat(1000), missing);
    expect(reply.length).toBeLessThanOrEqual(1000);
    expect(reply).toMatch(
        /^好+…\n\n以下素材没有加入应用：\n- 素材1：未通过内容安全审核\n- 素材2：生成失败\n/,
    );
    expect(reply).toContain(
        "- 素材8：生成失败\n- 另有 2 张\n可以调整描述后再发一次。",
    );
    expect(withMissingAssetNotice("完成", [])).toBe("完成");
});
