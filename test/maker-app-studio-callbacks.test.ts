import { expect, it, vi } from "vitest";
import { StudioCallbacks } from "../src/processes/maker-app-studio/callbacks.js";

const turnId = "cm0123456789abcdefghijklm";
function upload(fetcher: typeof fetch) {
    const callbacks = new StudioCallbacks(
        "https://studio.example",
        "x".repeat(32),
        fetcher,
    );
    return callbacks.asset(
        turnId,
        Uint8Array.of(1),
        "汉堡",
        undefined,
        new AbortController().signal,
    );
}

it.each([409, 503])(
    "素材回调 %i 按 Retry-After 等待并原样重发素材",
    async (status) => {
        const calls: {
            at: number;
            ref: FormDataEntryValue | null;
            bytes: ArrayBuffer;
        }[] = [];
        const result = await upload(async (url, init) => {
            const request = new Request(url, init);
            const form = await request.clone().formData();
            calls.push({
                at: Date.now(),
                ref: form.get("clientRef"),
                bytes: await request.arrayBuffer(),
            });
            return calls.length === 1
                ? Response.json(
                      { status: "retry-later" },
                      { status, headers: { "Retry-After": "1" } },
                  )
                : Response.json({ status: "rejected", reason: "MODERATION" });
        });
        expect(result).toEqual({ status: "rejected", reason: "MODERATION" });
        expect(calls).toHaveLength(2);
        expect(calls[0].ref).toEqual(expect.any(String));
        expect(calls[1].ref).toBe(calls[0].ref);
        expect(calls[1].bytes).toEqual(calls[0].bytes);
        expect(calls[1].at - calls[0].at).toBeGreaterThanOrEqual(990);
    },
);

it("Retry-After 超过总时限时直接结束", async () => {
    const fetcher = vi.fn(
        async () =>
            new Response(null, {
                status: 503,
                headers: { "Retry-After": "3600" },
            }),
    );
    await expect(upload(fetcher)).rejects.toThrow("暂不可用");
    expect(fetcher).toHaveBeenCalledTimes(1);
});
