/** 照片动图 Process 的生产装配。 */
import { parseCrtBusinessApiBaseUrl } from "../crt/production.js";
import { defineProductionProcess } from "../production.js";
import { HttpPhotoAnimationRenderingCapability } from "./capability.http.js";
import { createPhotoAnimationRegistration } from "./registration.js";

export const photoAnimationProduction = defineProductionProcess({
    id: "photo-animation",
    environment: ["CRT_BUSINESS_API_BASE_URL"],
    build: ({ environment }) =>
        createPhotoAnimationRegistration(
            new HttpPhotoAnimationRenderingCapability(
                parseCrtBusinessApiBaseUrl(environment),
            ),
        ),
});
