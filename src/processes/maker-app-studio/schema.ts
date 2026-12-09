/** 定义 Maker Studio 回合的元数据、模型答复和含编译补丁的正式输出契约。 */
import { z } from "zod";

export const turnIdSchema = z.string().regex(/^c[a-z0-9]{24}$/u);

export const inputSchema = z.strictObject({
    turnId: turnIdSchema,
    app: z.strictObject({
        appId: z.string().min(1),
        slug: z.string().min(1),
        title: z.string().min(1),
        description: z.string().optional(),
        category: z.string().optional(),
    }),
    message: z.string().trim().min(1).max(2000),
    styleReferenceImageUrl: z
        .url({ protocol: /^https$/ })
        .refine(
            (value) =>
                URL.parse(value)?.searchParams.has("x-oss-process") === false,
        )
        .optional(),
    history: z
        .array(
            z.strictObject({
                role: z.enum(["user", "assistant"]),
                text: z.string(),
            }),
        )
        .max(12),
    workspaceSummary: z.strictObject({
        vendorVersion: z.literal("v1.1.0"),
        template: z.string().optional(),
        fileCount: z.int().min(0).max(32),
        totalBytes: z
            .int()
            .min(0)
            .max(512 * 1024),
    }),
    limits: z.strictObject({
        maxNewAssets: z.int().nonnegative().max(40),
        maxCompiles: z.int().nonnegative(),
        maxVisualChecks: z.literal(0),
        maxUsdCents: z.int().nonnegative(),
    }),
});

export const replyMaxLength = 1000;

export const answerSchema = z.strictObject({
    reply: z.string().trim().min(1).max(replyMaxLength),
    notes: z.array(z.string()),
});

export const outputSchema = z.strictObject({
    reply: answerSchema.shape.reply,
    filePatch: z
        .strictObject({
            files: z.record(z.string(), z.string()),
            deleteFiles: z.array(z.string()).optional(),
        })
        .optional(),
    lastCompiledBundleHash: z.string().min(1).optional(),
    qaReport: z.strictObject({
        compilePassed: z.boolean(),
        rounds: z.int().nonnegative(),
        notes: answerSchema.shape.notes,
    }),
    evidence: z.strictObject({
        serviceVersion: z.string().min(1),
        skillVersion: z.string().min(1),
        modelsUsed: z.strictObject({
            agent: z.array(z.string()).optional(),
            image: z.array(z.string()).optional(),
        }),
        toolCalls: z.int().nonnegative(),
        budgetStop: z.enum(["soft", "hard"]).optional(),
    }),
});
