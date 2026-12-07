/** 在 Studio 工具执行前检查本轮预算，并向模型提示已达到的上限。 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import { currentCostLedger } from "../../process-runtime/cost.js";

import type { AssetResult } from "./assets.js";

const softToolCallLimit = 36;
export const hardToolCallLimit = 44;
const spendingThreshold = 0.9;

export class StudioBudget {
    notified = false;
    private acceptedAssets = 0;
    private assetLimitReported = false;
    private readonly ledger = currentCostLedger();
    constructor(
        private readonly compileLimitReached: () => boolean,
        private readonly limits: { maxUsdCents: number; maxNewAssets: number },
    ) {}

    toolCalls = 0;
    recordAcceptedAsset() {
        this.acceptedAssets++;
    }

    private get spentUsd() {
        return this.ledger?.summary()?.amount ?? 0;
    }

    canGenerateAsset(unitUsd: number) {
        return (
            !this.globalLimitReached &&
            !this.assetLimitReached &&
            Number((this.spentUsd + unitUsd).toFixed(10)) <=
                this.limits.maxUsdCents / 100
        );
    }

    stopAssets(results: AssetResult[]) {
        this.assetLimitReported = true;
        return this.stop("generate_assets", results);
    }

    private stop(tool: string, results?: AssetResult[]) {
        this.notified = true;
        return {
            content: [
                {
                    type: "text" as const,
                    text: JSON.stringify({
                        ok: false,
                        code: "BUDGET_REACHED",
                        instruction: this.globalLimitReached
                            ? "停止调用工具，基于最后一次编译通过的版本输出 { reply, notes }。"
                            : tool === "compile"
                              ? "本轮编译次数已用尽。"
                              : "本轮无法继续生成素材，请使用已采纳的素材。",
                        ...(results ? { results } : {}),
                    }),
                },
            ],
            details: {},
        };
    }

    private get assetLimitReached() {
        return (
            this.assetLimitReported ||
            this.acceptedAssets >= this.limits.maxNewAssets
        );
    }

    private get globalLimitReached() {
        return (
            this.toolCalls > softToolCallLimit ||
            this.spentUsd * 100 >= this.limits.maxUsdCents * spendingThreshold
        );
    }

    wrap(tools: ToolDefinition[]): ToolDefinition[] {
        return tools.map((tool) => ({
            ...tool,
            execute: async (...args) => {
                this.toolCalls++;
                if (
                    this.globalLimitReached ||
                    (tool.name === "compile" && this.compileLimitReached()) ||
                    (tool.name === "generate_assets" && this.assetLimitReached)
                ) {
                    return this.stop(
                        tool.name,
                        tool.name === "generate_assets" ? [] : undefined,
                    );
                }
                return tool.execute(...args);
            },
        }));
    }
}
