/** 将 Studio 编辑回合绑定到固定本地 Skill、共享 Pi 配置和受信 Memebuy 回调。 */
import { lockedSkill } from "../../agent-runtime/locked-skill.js";
import { PiTooledAgent } from "../../agent-runtime/tooled.js";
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
            agent: new PiTooledAgent({
                ...pi,
                skills,
                instructions: [
                    "按已绑定的 Studio Skill 处理创作者本回合的提问或代码修改要求。",
                ],
            }),
            callbacks: new StudioCallbacks(
                environment.MAKER_STUDIO_CALLBACK_BASE_URL ?? "",
                environment.MAKER_STUDIO_CALLBACK_SHARED_SECRET ?? "",
            ),
            skillVersion: skill.version,
        }),
});
