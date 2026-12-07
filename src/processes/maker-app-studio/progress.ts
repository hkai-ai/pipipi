/** 在单回合内将工具操作汇成单调递增的中文步骤快照，并串行节流发送。 */

import pino from "pino";
import { StudioCallbackRejected } from "./callbacks.js";

const logger = pino({ name: "maker-app-studio-progress" });
const labels = {
    list_files: "查看文件列表",
    read_file: "读取文件",
    write_file: "写入文件",
    delete_file: "删除文件",
    compile: "编译工作区",
    generate_assets: "生成素材",
};
export type Step = {
    key: string;
    label: string;
    status: "done" | "failed";
    assetIds?: string[];
};

export class StudioProgress {
    readonly #steps: Step[] = [];
    readonly #stop = new AbortController();
    readonly signal: AbortSignal;
    #sent = 0;
    #seq = 0;
    #nextAt = 0;
    #pending?: Promise<void>;
    failed = false;

    constructor(
        signal: AbortSignal,
        private readonly send: (
            seq: number,
            steps: Step[],
            signal: AbortSignal,
        ) => Promise<void>,
    ) {
        this.signal = AbortSignal.any([signal, this.#stop.signal]);
    }

    record(
        tool: keyof typeof labels,
        status: Step["status"],
        assetId?: string,
    ) {
        this.signal.throwIfAborted();
        this.#steps.push({
            key: `${tool}-${this.#steps.length + 1}`,
            label: labels[tool],
            status,
            ...(assetId ? { assetIds: [assetId] } : {}),
        });
        // 等待中的多次操作共享下一份全量快照，模型读取内存文件无需等限速窗口。
        const send = this.#pending
            ? this.#pending.then(() => this.#publish())
            : this.#publish();
        this.#pending = send.catch(() => {
            if (!this.signal.aborted) this.failed = true;
            this.close();
        });
    }

    async #publish() {
        if (this.signal.aborted || this.#sent === this.#steps.length) return;
        const wait = this.#nextAt - performance.now();
        if (wait > 0) {
            await new Promise((resolve) =>
                setTimeout(resolve, Math.ceil(wait)),
            );
            this.signal.throwIfAborted();
        }
        const snapshot = this.#steps.slice();
        this.#nextAt = performance.now() + 1000;
        try {
            await this.send(++this.#seq, snapshot, this.signal);
        } catch (error) {
            this.signal.throwIfAborted();
            if (error instanceof StudioCallbackRejected) throw error;
            logger.warn({ seq: this.#seq }, "Studio 进度上报失败");
        }
        this.#sent = snapshot.length;
    }

    async flush() {
        await this.#pending;
    }

    close() {
        this.#stop.abort();
    }
}
