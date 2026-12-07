/** 将本次回合的内存文件映射绑定为仅可列举和读取的 Pi 工具。 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { StudioProgress } from "./progress.js";

export function workspaceTools(
    files: ReadonlyMap<string, string>,
    progress: StudioProgress,
) {
    return [
        defineTool({
            name: "list_files",
            label: "查看文件列表",
            description: "列出工作区的文件路径。",
            parameters: Type.Object({}, { additionalProperties: false }),
            executionMode: "sequential",
            execute: async () => {
                progress.record("list_files", "done");
                return text(JSON.stringify([...files.keys()]));
            },
        }),
        defineTool({
            name: "read_file",
            label: "读取文件",
            description: "读取工作区中给定路径的文本。",
            parameters: Type.Object(
                { path: Type.String() },
                { additionalProperties: false },
            ),
            executionMode: "sequential",
            execute: async (_id, { path }) => {
                const value = files.get(path);
                progress.record(
                    "read_file",
                    value === undefined ? "failed" : "done",
                );
                return text(value ?? "文件不存在");
            },
        }),
    ];
}
function text(value: string) {
    return { content: [{ type: "text" as const, text: value }], details: {} };
}
