import { expect, it, vi } from "vitest";
import type {
    PiTooledAgent,
    TooledAgentRequest,
} from "../src/agent-runtime/tooled.js";
import { createProcessingApplication } from "../src/api/application.js";
import { createProcessExecutor } from "../src/processes/catalog.js";
import { StudioCallbacks } from "../src/processes/maker-app-studio/callbacks.js";
import { createStudioRegistration } from "../src/processes/maker-app-studio/registration.js";

const turnId = "cm0123456789abcdefghijklm";
const origin = "https://studio.example";
const secret = "test-only-studio-secret-000000000000";
const request = {
    process: "maker-app-studio-turn",
    version: "v1",
    input: {
        turnId,
        app: { appId: "app1", slug: "demo", title: "示例" },
        message: "这个应用有哪些文件",
        history: [],
        workspaceSummary: {
            vendorVersion: "v1.1.0",
            fileCount: 1,
            totalBytes: 9,
        },
        limits: {
            maxNewAssets: 0,
            maxCompiles: 6,
            maxVisualChecks: 0,
            maxUsdCents: 200,
        },
    },
};
function workspace(files: Record<string, string> = { "src/app.ts": "演示页" }) {
    return Response.json({ revision: 1, files, assets: [] });
}
function setup(fetcher: typeof fetch, run: PiTooledAgent["run"] = answer) {
    const registration = createStudioRegistration({
        callbacks: new StudioCallbacks(origin, secret, fetcher),
        agent: { run },
        skillVersion: "v1",
    });
    const executor = createProcessExecutor({ registrations: [registration] });
    return { registration, execute: () => executor.execute(request), executor };
}
async function answer({ tools, prompt, signal }: TooledAgentRequest) {
    expect(prompt).toContain("这个应用有哪些文件");
    expect(tools.map((t) => t.name)).toEqual(["list_files", "read_file"]);
    const [list, read] = tools;
    if (!list || !read) throw new Error("缺少工具");
    const listed = await list.execute("1", {}, signal, undefined, {} as never);
    if (listed.content[0]?.type !== "text")
        throw new Error("文件列表必须是文本");
    const paths: string[] = JSON.parse(listed.content[0].text);
    const file = await read.execute(
        "2",
        { path: paths[0] },
        signal,
        undefined,
        {} as never,
    );
    if (file.content[0]?.type !== "text") throw new Error("源码必须是文本");
    return {
        output: { reply: `${paths[0]} 包含${file.content[0].text}`, notes: [] },
        modelId: "script",
        toolCalls: 2,
    };
}

it("通过 /execute 列出并读取本回合的基线文件，回复不含补丁", async () => {
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe(
            `Bearer ${secret}`,
        );
        if (init?.method === "POST") return new Response(null, { status: 204 });
        expect(String(url)).toBe(
            `${origin}/maker-studio/turns/${turnId}/workspace`,
        );
        return workspace();
    });
    const { executor, registration } = setup(fetcher);
    expect(registration.timeoutMs).toBe(600_000);
    const app = createProcessingApplication({ executor });
    try {
        const { url } = await app.listen();
        const response = await fetch(`${url}/execute`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(request),
        });
        expect(response.status).toBe(200);
        expect((await response.json()).output).toEqual({
            reply: "src/app.ts 包含演示页",
            qaReport: { compilePassed: false, rounds: 0, notes: [] },
            evidence: {
                serviceVersion: expect.any(String),
                skillVersion: "v1",
                modelsUsed: { agent: ["script"] },
                toolCalls: 2,
            },
        });
    } finally {
        await app.close();
    }
});

it.each([
    Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`${i}.ts`, ""])),
    { "a.ts": "汉".repeat(43_691) },
    Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => [`${i}.ts`, "a".repeat(110_000)]),
    ),
])("按实际文件数与 UTF-8 字节拒绝超限基线，模型不会启动", async (files) => {
    const agent = vi.fn(answer);
    const result = await setup(async () => workspace(files), agent).execute();
    expect(result).toMatchObject({
        status: "failed",
        error: { code: "DEPENDENCY_FAILURE" },
    });
    expect(agent).not.toHaveBeenCalled();
});

it.each([401, 409])("基线回调 %s 立即结束，不转发错误正文", async (status) => {
    const fetcher = vi.fn<typeof fetch>(
        async () => new Response("私有响应", { status }),
    );
    expect(await setup(fetcher).execute()).toMatchObject({
        status: "failed",
        error: {
            code: "DEPENDENCY_FAILURE",
            message: "无法读取 Studio 工作区",
        },
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
});

it("工作区读取遇到断网和 503，用相同地址有限重试后完成", async () => {
    const fetcher = vi
        .fn<typeof fetch>(async (_url, init) =>
            init?.method === "POST"
                ? new Response(null, { status: 204 })
                : workspace(),
        )
        .mockRejectedValueOnce(new TypeError("断网"))
        .mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await setup(fetcher).execute()).toMatchObject({
        status: "succeeded",
    });
    expect(fetcher.mock.calls.slice(0, 3).map(([url]) => String(url))).toEqual(
        Array(3).fill(`${origin}/maker-studio/turns/${turnId}/workspace`),
    );
});

it("持续 503 在第三次请求后返回受控错误", async () => {
    const fetcher = vi.fn<typeof fetch>(
        async () => new Response(null, { status: 503 }),
    );
    expect(await setup(fetcher).execute()).toMatchObject({
        status: "failed",
        error: { code: "DEPENDENCY_FAILURE" },
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
});

it("进度只发中文模板，快速读文件合并到下一秒的全量快照", async () => {
    const posts: { at: number; data: unknown }[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        if (init?.method === "GET") return workspace();
        expect(String(url)).toBe(
            `${origin}/maker-studio/turns/${turnId}/progress`,
        );
        posts.push({
            at: performance.now(),
            data: JSON.parse(String(init?.body)),
        });
        return new Response(null, { status: 204 });
    });
    const run = async (request: TooledAgentRequest) => {
        const result = await answer(request);
        await request.tools[1].execute(
            "3",
            { path: "模型自由文本" },
            request.signal,
            undefined,
            {} as never,
        );
        return { ...result, toolCalls: 3 };
    };
    vi.useFakeTimers();
    try {
        const turn = setup(fetcher, run).execute();
        await vi.advanceTimersByTimeAsync(999);
        expect(posts).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(posts).toHaveLength(2);
        expect(await turn).toMatchObject({ status: "succeeded" });
    } finally {
        vi.useRealTimers();
    }
    const list = { key: "list_files-1", label: "查看文件列表", status: "done" };
    expect(posts.map((p) => p.data)).toEqual([
        { seq: 1, steps: [list] },
        {
            seq: 2,
            steps: [
                list,
                { key: "read_file-2", label: "读取文件", status: "done" },
                { key: "read_file-3", label: "读取文件", status: "failed" },
            ],
        },
    ]);
    expect(posts[1].at - posts[0].at).toBe(1000);
});

it.each([401, 409])("进度回调 %s 时丢弃模型答复", async (status) => {
    const fetcher = vi.fn<typeof fetch>(async (_url, init) =>
        init?.method === "POST"
            ? new Response("远端原文", { status })
            : workspace(),
    );
    expect(await setup(fetcher).execute()).toMatchObject({
        status: "failed",
        error: {
            code: "DEPENDENCY_FAILURE",
            message: "无法更新 Studio 回合进度",
        },
    });
    expect(
        fetcher.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(1);
});

it.each([
    { turnId: "../workspace" },
    { turnId: "cshort" },
    { styleReferenceImageUrl: "非网址" },
    {
        styleReferenceImageUrl:
            "https://studio.example/image?x-oss-process=resize",
    },
    { files: {} },
    { callbackUrl: "https://elsewhere.example" },
])("接收阶段拒绝无效回合或调用方注入的配置", (override) => {
    const { registration } = setup(vi.fn());
    expect(
        registration.accept({ ...request.input, ...override }).accepted,
    ).toBe(false);
});

it("进度 503 重试复用完全相同的快照和序号", async () => {
    const posted: (BodyInit | null | undefined)[] = [];
    const fetcher: typeof fetch = async (_url, init) => {
        if (init?.method === "GET") return workspace();
        posted.push(init?.body);
        return new Response(null, { status: posted.length === 1 ? 503 : 204 });
    };
    expect(await setup(fetcher).execute()).toMatchObject({
        status: "succeeded",
    });
    expect(posted).toHaveLength(3);
    expect(posted[0]).toBe(posted[1]);
    expect(posted[1]).not.toBe(posted[2]);
});

it("模型输出带补丁时拒绝整个答复", async () => {
    const run = async () => ({
        output: { reply: "已修改", notes: [], filePatch: { files: {} } },
        toolCalls: 0,
    });
    expect(await setup(async () => workspace(), run).execute()).toMatchObject({
        status: "failed",
        error: { code: "AGENT_FAILURE" },
    });
});

it("已收到 409 后即使丢弃正文时断线也不重试", async () => {
    const fetcher = vi.fn<typeof fetch>(
        async () =>
            new Response(
                new ReadableStream({
                    cancel() {
                        throw new TypeError("断线");
                    },
                }),
                { status: 409 },
            ),
    );
    expect(await setup(fetcher).execute()).toMatchObject({
        status: "failed",
        error: { code: "DEPENDENCY_FAILURE" },
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
});
