/** 在 Studio 工具执行前检查本轮预算，并向模型返回统一的收尾指令。 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import { currentCostLedger } from "../../process-runtime/cost.js";

import type { AssetReceipt } from "./callbacks.js";

export class StudioBudget {
    private stopped = false;
    private acceptedAssets = 0;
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
            !this.reached &&
            this.limits.maxNewAssets > 0 &&
            Number((this.spentUsd + unitUsd).toFixed(10)) <=
                this.limits.maxUsdCents / 100
        );
    }

    stop(results?: AssetReceipt[]) {
        this.stopped = true;
        return {
            content: [
                {
                    type: "text" as const,
                    text: JSON.stringify({
                        ok: false,
                        code: "BUDGET_REACHED",
                        instruction:
                            "停止调用工具，基于最后一次编译通过的版本输出 { reply, notes }。",
                        ...(results ? { results } : {}),
                    }),
                },
            ],
            details: {},
        };
    }

    get reached() {
        return (
            this.stopped ||
            this.toolCalls >= 36 ||
            this.compileLimitReached() ||
            (this.acceptedAssets > 0 &&
                this.acceptedAssets >= this.limits.maxNewAssets) ||
            this.spentUsd * 100 >= this.limits.maxUsdCents * 0.9
        );
    }

    wrap(tools: ToolDefinition[]): ToolDefinition[] {
        return tools.map((tool) => ({
            ...tool,
            execute: async (...args) => {
                this.toolCalls++;
                if (
                    this.reached ||
                    (tool.name === "generate_assets" &&
                        this.limits.maxNewAssets === 0)
                ) {
                    return this.stop(
                        tool.name === "generate_assets" ? [] : undefined,
                    );
                }
                return tool.execute(...args);
            },
        }));
    }
}
