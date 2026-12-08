import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { StudioCallbacks } from "../src/processes/maker-app-studio/callbacks.js";

vi.mock(import("node:timers/promises"), { spy: true });

function useRetryClock() {
    vi.useFakeTimers();
    vi.mocked(delay).mockImplementation(async (ms = 0) => {
        vi.advanceTimersByTime(ms);
    });
}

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

it.each([409, 503])(
    "素材回调持续 %i 时，同键的最后一次重推跨过 30 秒接管线",
    async (status) => {
        useRetryClock();
        try {
            const start = performance.now();
            const calls: number[] = [];
            const bodies: RequestInit["body"][] = [];
            const result = await upload(async (_url, init) => {
                const elapsed = performance.now() - start;
                calls.push(elapsed);
                bodies.push(init?.body);
                return elapsed > 30_000
                    ? Response.json({
                          status: "rejected",
                          reason: "MODERATION",
                      })
                    : Response.json(
                          { status: "retry-later" },
                          {
                              status,
                              headers: { "Retry-After": "3" },
                          },
                      );
            });
            expect(result).toEqual({
                status: "rejected",
                reason: "MODERATION",
            });
            expect(calls.length).toBeLessThanOrEqual(8);
            expect(calls.at(-1)).toBeGreaterThan(30_000);
            expect(calls.at(-1)).toBeLessThan(60_000);
            expect(calls.slice(1).every((at, i) => at - calls[i] >= 3000)).toBe(
                true,
            );
            expect(new Set(bodies).size).toBe(1);
        } finally {
            vi.mocked(delay).mockReset();
            vi.useRealTimers();
        }
    },
);

it("素材在窗口内持续 503 时最多推送八次", async () => {
    useRetryClock();
    try {
        const uploadAttempt = vi.fn(
            async () =>
                new Response(null, {
                    status: 503,
                    headers: { "Retry-After": "3" },
                }),
        );
        await expect(upload(uploadAttempt)).rejects.toThrow("暂不可用");
        expect(uploadAttempt).toHaveBeenCalledTimes(8);
        expect(performance.now()).toBeLessThan(60_000);
    } finally {
        vi.mocked(delay).mockReset();
        vi.useRealTimers();
    }
});

it("连续请求超时按单次 25 秒重推，最后一次只使用 60 秒窗口的余额", async () => {
    useRetryClock();
    const timeout = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) => {
            const controller = new AbortController();
            setTimeout(
                () =>
                    controller.abort(new DOMException("超时", "TimeoutError")),
                ms,
            );
            return controller.signal;
        });
    try {
        const elapsed: number[] = [];
        const result = upload(async (_url, init) => {
            vi.advanceTimersToNextTimer();
            elapsed.push(performance.now());
            init?.signal?.throwIfAborted();
            throw new Error("请求应被中止");
        });
        await expect(result).rejects.toThrow("暂不可用");
        expect(elapsed[0]).toBe(25_000);
        expect(elapsed.length).toBe(3);
        expect(elapsed.at(-1)).toBe(60_000);
    } finally {
        timeout.mockRestore();
        vi.mocked(delay).mockReset();
        vi.useRealTimers();
    }
});
