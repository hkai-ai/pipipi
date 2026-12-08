/** 把单回合虚拟工作区绑定为 Pi 可调用的读写、删除与编译工具。 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StudioProgress } from "./progress.js";
import type { StudioWorkspace } from "./workspace.js";

export function workspaceTools(
    workspace: StudioWorkspace,
    progress: StudioProgress,
) {
    const { files } = workspace;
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
        defineTool({
            name: "write_file",
            label: "写入文件",
            description: "替换指定文件的完整文本或新建文件。",
            parameters: Type.Object(
                { path: Type.String(), content: Type.String() },
                { additionalProperties: false },
            ),
            executionMode: "sequential",
            execute: async (_id, { path, content }) => {
                const result = workspace.write(path, content);
                progress.record("write_file", result.ok ? "done" : "failed");
                return text(JSON.stringify(result));
            },
        }),
        defineTool({
            name: "delete_file",
            label: "删除文件",
            description: "删除工作区中给定路径的文件。",
            parameters: Type.Object(
                { path: Type.String() },
                { additionalProperties: false },
            ),
            executionMode: "sequential",
            execute: async (_id, { path }) => {
                const result = workspace.delete(path);
                progress.record("delete_file", result.ok ? "done" : "failed");
                return text(JSON.stringify(result));
            },
        }),
        defineTool({
            name: "compile",
            label: "编译工作区",
            description: "编译当前文件并返回结果。",
            parameters: Type.Object({}, { additionalProperties: false }),
            executionMode: "sequential",
            execute: async () => {
                const result = await workspace.compile();
                return text(JSON.stringify(result));
            },
        }),
    ];
}
function text(value: string) {
    return { content: [{ type: "text" as const, text: value }], details: {} };
}
