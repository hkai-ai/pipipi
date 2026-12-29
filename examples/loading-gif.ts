/** 本地验收两个 HTTP 入口和真实分割绘制，加载中动图只有配置了模型网关才请看图模型挑元素，跨年实测须显式开启付费生图。 */
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createProcessingApplication } from "../src/api/application.js";
import { createProductionRuntime } from "../src/app/business-processes.js";
import { startCrtBusinessApi } from "../src/business-api/crt-server.js";
import {
    createElementPicker,
    createGifRenderer,
} from "../src/business-api/loading-gif.js";

import {
    createNewYearRenderer,
    newYearClient,
} from "../src/business-api/new-year-gif.js";

const live = process.argv[2] === "--new-year-live";
const files = process.argv.slice(live ? 3 : 2);
const processId = live ? "new-year-gif" : "loading-gif";
if (!files.length) throw new Error("请提供至少一张照片");
const root = join("artifacts", processId);
await mkdir(root, { recursive: true });
const directory = await mkdtemp(join(root, "run-"));
const inputs = new Map(
    files.map((path, index) => [
        `https://assets.example.com/${index}.jpg`,
        path,
    ]),
);
const loadPhoto = async (url: string) => {
    const file = inputs.get(url);
    if (!file) throw new Error("未知样本");
    return readFile(file);
};
function liveRenderer() {
    const client = newYearClient(process.env, 180000);
    return createNewYearRenderer(
        {
            async edit(request, options) {
                const result = await client.edit(request, options);
                // 仅本地验收保留底图，便于复查自动轮廓。
                await writeFile(
                    join(directory, `${request.idempotencyKey}.png`),
                    result.bytes,
                    { flag: "wx" },
                );
                return result;
            },
        },
        loadPhoto,
    );
}
const business = await startCrtBusinessApi({
    ...(live ? { renderNewYear: liveRenderer() } : {}),
    directory,
    imageClient: {
        async edit() {
            throw new Error("本流程不使用通用图片编辑入口");
        },
    },
    // 配置了模型网关时与线上一致，由看图模型挑元素；否则只用本地模型。
    renderGif: createGifRenderer(
        loadPhoto,
        process.env.MODEL_GATEWAY_API_KEY
            ? createElementPicker(process.env)
            : undefined,
    ),
    storage: {
        provider: "local",
        async upload({ objectKey, bytes, contentType }) {
            const filename = objectKey.split("/").pop();
            if (!filename?.endsWith(".gif") || contentType !== "image/gif")
                throw new Error("格式不符");
            await writeFile(join(directory, filename), bytes, { flag: "wx" });
            return {
                provider: "local",
                bucket: "local",
                objectKey,
                url: `https://outputs.example.com/${filename}`,
                urlAccess: "signed",
                contentType,
                size: bytes.length,
            };
        },
    },
});
try {
    const { executor } = createProductionRuntime({
        CRT_BUSINESS_API_BASE_URL: business.url,
        PROCESS_RUN_LOG_LEVEL: "silent",
        PROCESS_TIMEOUT_MS: "240000",
    });
    const app = createProcessingApplication({ executor });
    const { url } = await app.listen();
    try {
        console.log(directory);
        for (const sourceImageUrl of inputs.keys()) {
            const started = performance.now();
            const response = await fetch(`${url}/execute`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    process: processId,
                    version: "v1",
                    input: { sourceImageUrl },
                }),
            });
            const result = await response.json();
            console.log(
                JSON.stringify({
                    status: response.status,
                    ms: Math.round(performance.now() - started),
                    result,
                }),
            );
            if (result.status !== "succeeded") process.exitCode = 1;
        }
    } finally {
        await app.close();
    }
} finally {
    await business.close();
}
