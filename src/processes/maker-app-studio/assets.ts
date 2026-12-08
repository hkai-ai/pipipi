/** 在单次 Studio 回合中逐张生成透明素材，将入库回执交给 Agent。 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { PiImage } from "../../agent-runtime/session.js";
import { assertImageBackground } from "../../business-api/image-background.js";
import {
    type GeneratedImage,
    type OpenAIImageGenerationClient,
    OpenAIImageGenerationError,
} from "../../business-api/openai-image-generation.js";
import {
    createCostLedger,
    recordKnownCost,
    recordUnknownCost,
    withCostLedger,
} from "../../process-runtime/cost.js";
import type { StudioBudget } from "./budget.js";
import {
    type AssetReceipt,
    StudioCallbackRejected,
    type StudioCallbacks,
} from "./callbacks.js";
import type { StudioProgress } from "./progress.js";

export type StudioImages = Pick<
    OpenAIImageGenerationClient,
    "generate" | "edit"
>;

export type AssetResult =
    | AssetReceipt
    | {
          status: "rejected";
          reason: "GENERATION_FAILED" | "CALLBACK_UNAVAILABLE";
      };

const imageModel = "gpt-image-2.6-sunburst";
const imageSize = "1024x1024";
const rendering = {
    model: imageModel,
    size: imageSize,
    quality: "medium",
    background: "transparent",
    outputFormat: "png",
} as const;
const imageUnitUsd = 0.04;

const asset = Type.Object(
    {
        label: Type.String({ minLength: 1, maxLength: 60 }),
        group: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
        prompt: Type.String({ minLength: 1, maxLength: 2000 }),
    },
    { additionalProperties: false },
);

export class StudioAssets {
    modelUsed?: string;
    private readonly reference?: {
        bytes: Buffer;
        mimeType: PiImage["mimeType"];
    };

    constructor(
        private readonly options: {
            images: StudioImages;
            callbacks: StudioCallbacks;
            turnId: string;
            progress: StudioProgress;
            budget: StudioBudget;
            reference?: PiImage;
        },
    ) {
        const { reference } = options;
        if (reference)
            this.reference = {
                bytes: Buffer.from(reference.data, "base64"),
                mimeType: reference.mimeType,
            };
    }

    private async generate({
        prompt,
        label,
        group,
    }: Static<typeof asset>): Promise<AssetResult> {
        const { images, callbacks, turnId, progress } = this.options;
        const request = { ...rendering, prompt, signal: progress.signal };
        let dispatched = false;
        const onDispatch = () => {
            dispatched = true;
            this.modelUsed = rendering.model;
        };
        let image: GeneratedImage;
        // 客户端可能记录未知费用。只将实际成图的固定估价记入本次回合。
        try {
            image = await withCostLedger(createCostLedger(), () =>
                this.reference
                    ? images.edit(
                          { ...request, image: this.reference },
                          { onDispatch },
                      )
                    : images.generate(request, { onDispatch }),
            );
        } catch (error) {
            const providerError =
                error instanceof OpenAIImageGenerationError ? error : undefined;
            const status = providerError?.status;
            console.error(
                JSON.stringify({
                    event: "maker_studio_asset_generation_failed",
                    turnId,
                    model: rendering.model,
                    dispatched,
                    status,
                    code: providerError?.code,
                    requestId: providerError?.requestId,
                    message: String(
                        error instanceof Error ? error.message : error,
                    ).slice(0, 300),
                    timestamp: new Date().toISOString(),
                }),
            );
            if (
                !dispatched ||
                (status !== undefined && status >= 400 && status < 500)
            )
                recordKnownCost(0, "estimate");
            else recordUnknownCost();
            progress.signal.throwIfAborted();
            return { status: "rejected", reason: "GENERATION_FAILED" };
        }
        recordKnownCost(imageUnitUsd, "estimate");
        if (
            image.mimeType !== "image/png" ||
            image.bytes.length > 4 * 1024 * 1024
        )
            return { status: "rejected", reason: "INVALID_IMAGE" };
        try {
            await assertImageBackground(image.bytes, "transparent");
        } catch {
            return { status: "rejected", reason: "INVALID_IMAGE" };
        }
        try {
            return await callbacks.asset(
                turnId,
                image.bytes,
                label,
                group,
                progress.signal,
            );
        } catch (error) {
            progress.signal.throwIfAborted();
            if (error instanceof StudioCallbackRejected) {
                progress.close(error);
                throw error;
            }
            return { status: "rejected", reason: "CALLBACK_UNAVAILABLE" };
        }
    }

    tool() {
        return defineTool({
            name: "generate_assets",
            label: "生成素材",
            description:
                "按顺序生成透明 PNG 素材。仅使用 accepted 回执的 manifestEntry；遇到 rejected 可补画或少用。",
            parameters: Type.Object(
                { assets: Type.Array(asset, { minItems: 1, maxItems: 40 }) },
                { additionalProperties: false },
            ),
            executionMode: "sequential",
            execute: async (_id, { assets }) => {
                const { progress, budget } = this.options;
                const signal = progress.signal;
                const results: AssetResult[] = [];
                for (const request of assets) {
                    signal.throwIfAborted();
                    if (!budget.canGenerateAsset(imageUnitUsd))
                        return budget.stopAssets(results);
                    const receipt = await this.generate(request);
                    results.push(receipt);
                    if (receipt.status === "accepted") {
                        budget.recordAcceptedAsset();
                        progress.record(
                            "generate_assets",
                            "done",
                            receipt.assetId,
                        );
                    } else {
                        progress.record("generate_assets", "failed");
                        if (receipt.reason === "LIMIT")
                            return budget.stopAssets(results);
                    }
                }
                if (!budget.canGenerateAsset(imageUnitUsd))
                    return budget.stopAssets(results);
                return {
                    content: [
                        {
                            type: "text" as const,
                            text: JSON.stringify({ ok: true, results }),
                        },
                    ],
                    details: {},
                };
            },
        });
    }
}
