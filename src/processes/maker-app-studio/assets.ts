/** 在单次 Studio 回合中逐张生成透明素材，将入库回执交给 Agent。 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { PiImage } from "../../agent-runtime/session.js";
import { assertImageBackground } from "../../business-api/image-background.js";
import type { OpenAIImageGenerationClient } from "../../business-api/openai-image-generation.js";
import {
    createCostLedger,
    currentCostLedger,
    recordKnownCost,
    recordUnknownCost,
    withCostLedger,
} from "../../process-runtime/cost.js";
import type { AssetReceipt, StudioCallbacks } from "./callbacks.js";
import type { StudioProgress } from "./progress.js";

export type StudioImages = Pick<
    OpenAIImageGenerationClient,
    "generate" | "edit"
>;

const rendering = {
    model: "gpt-image-1.5",
    size: "1024x1024",
    quality: "medium",
    background: "transparent",
    outputFormat: "png",
} as const;
const unitUsd = 0.04;

const asset = Type.Object(
    {
        label: Type.String({ minLength: 1, maxLength: 60 }),
        group: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
        prompt: Type.String({ minLength: 1, maxLength: 2000 }),
    },
    { additionalProperties: false },
);

export class StudioAssets {
    budgetStop = false;
    modelUsed?: string;
    private accepted = 0;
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
            limits: { maxNewAssets: number; maxUsdCents: number };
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

    private reachedLimit() {
        const spent = currentCostLedger()?.summary()?.amount ?? 0;
        const { maxNewAssets, maxUsdCents } = this.options.limits;
        return (
            this.accepted >= maxNewAssets ||
            Number((spent + unitUsd).toFixed(10)) > maxUsdCents / 100
        );
    }

    private async generate({
        prompt,
        label,
        group,
    }: Static<typeof asset>): Promise<AssetReceipt> {
        const { images, callbacks, turnId, progress } = this.options;
        const request = { ...rendering, prompt, signal: progress.signal };
        this.modelUsed = rendering.model;
        // 客户端可能记录未知费用。只将实际成图的固定估价记入本次回合。
        const image = await withCostLedger(createCostLedger(), () =>
            this.reference
                ? images.edit({ ...request, image: this.reference })
                : images.generate(request),
        ).catch((error: unknown) => {
            recordUnknownCost();
            throw error;
        });
        recordKnownCost(unitUsd, "estimate");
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
        return callbacks.asset(
            turnId,
            image.bytes,
            label,
            group,
            progress.signal,
        );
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
                const { progress } = this.options;
                const signal = progress.signal;
                const results: AssetReceipt[] = [];
                try {
                    for (const request of assets) {
                        signal.throwIfAborted();
                        if (this.budgetStop || this.reachedLimit()) break;
                        const receipt = await this.generate(request);
                        if (receipt.status === "accepted") {
                            this.accepted++;
                            progress.record(
                                "generate_assets",
                                "done",
                                receipt.assetId,
                            );
                        } else {
                            if (receipt.reason === "LIMIT")
                                this.budgetStop = true;
                            progress.record("generate_assets", "failed");
                        }
                        results.push(receipt);
                    }
                } catch {
                    signal.throwIfAborted();
                    progress.close();
                    throw new Error("无法生成或推送 Studio 素材");
                }
                this.budgetStop ||= this.reachedLimit();
                const response = this.budgetStop
                    ? {
                          ok: false,
                          code: "BUDGET_REACHED",
                          instruction:
                              "停止调用工具，使用本轮已采纳的素材回执输出答复与说明。",
                          results,
                      }
                    : { ok: true, results };
                return {
                    content: [
                        {
                            type: "text" as const,
                            text: JSON.stringify(response),
                        },
                    ],
                    details: {},
                };
            },
        });
    }
}
