/** 为 Studio 回合绑定固定 Skill、共享模型网关和受信 Memebuy 回调。 */
import { lockedSkill } from "../../agent-runtime/locked-skill.js";
import { PiTooledAgent } from "../../agent-runtime/tooled.js";
import { OpenAIImageGenerationClient } from "../../business-api/openai-image-generation.js";
import { defineProductionProcess } from "../production.js";
import { StudioCallbacks } from "./callbacks.js";
import { createStudioRegistration } from "./registration.js";

const skill = lockedSkill("maker-app-studio-reader");

export const studioProduction = defineProductionProcess({
    id: "maker-app-studio-turn",
    environment: [
        "MAKER_STUDIO_CALLBACK_BASE_URL",
        "MAKER_STUDIO_CALLBACK_SHARED_SECRET",
    ],
    enabled: (env) =>
        Boolean(
            env.MAKER_STUDIO_CALLBACK_BASE_URL ||
                env.MAKER_STUDIO_CALLBACK_SHARED_SECRET,
        ),
    installedSkills: () => [skill],
    build: ({ environment, pi, skills }) =>
        createStudioRegistration({
            images: pi.gateway?.apiKey
                ? new OpenAIImageGenerationClient({
                      apiKey: pi.gateway.apiKey,
                      baseUrl: pi.gateway.baseUrl,
                  })
                : undefined,
            agent: new PiTooledAgent({
                ...pi,
                skills,
                instructions: [
                    "按已绑定的 Studio Skill 和本轮工具处理创作者请求。",
                ],
            }),
            callbacks: new StudioCallbacks(
                environment.MAKER_STUDIO_CALLBACK_BASE_URL ?? "",
                environment.MAKER_STUDIO_CALLBACK_SHARED_SECRET ?? "",
            ),
            skillVersion: skill.version,
        }),
});
