FROM node:24-bookworm-slim AS production-dependencies

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:24-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY console ./console
RUN npm run build

FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PORT=4300 \
    ASYNC_PROCESS_RUNS_ENABLED=false
WORKDIR /app

# 加载动图的模型仅在构建时下载，Worker 不接收模型地址或脚本。
COPY renderers/loading-gif/requirements.txt ./renderers/loading-gif/
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv libgomp1 ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv artifacts/loading-gif/venv \
    && artifacts/loading-gif/venv/bin/pip install --only-binary=:all: --no-cache-dir -r renderers/loading-gif/requirements.txt
ADD --checksum=sha256:8f1d774af7212af31a43c6a658660c7beeee89b04bc669bf7583680f97ffc694 --chmod=0444 https://huggingface.co/AXERA-TECH/YOLO11-Seg/resolve/9780eeb1abd166b2950d35d2e208a0d36b3c6963/yolo11s-seg.onnx ./artifacts/loading-gif/model.onnx
COPY renderers/new-year-gif/render.py renderers/new-year-gif/pose.png ./renderers/new-year-gif/
COPY renderers/loading-gif/render.py renderers/loading-gif/MODELS.md ./renderers/loading-gif/
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node llms.txt ./llms.txt
COPY --chown=node:node docs/api.md ./docs/api.md
# Shipped so a release can apply its own schema before the new container serves.
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node .pi/skills/minimal-zine-poster-prompt ./.pi/skills/minimal-zine-poster-prompt
COPY --chown=node:node .pi/skills/tait-crt-interface-prompt ./.pi/skills/tait-crt-interface-prompt
COPY --chown=node:node .pi/skills/news-image-narrative-monument-prompt ./.pi/skills/news-image-narrative-monument-prompt
COPY --chown=node:node .pi/skills/news-image-pale-watercolor-prompt ./.pi/skills/news-image-pale-watercolor-prompt
COPY --chown=node:node .pi/skills/news-image-raw-humanism-prompt ./.pi/skills/news-image-raw-humanism-prompt
COPY --chown=node:node .pi/skills/composed-task-planner ./.pi/skills/composed-task-planner

COPY --chown=node:node .pi/skills/dopamine-photo-poster-prompt ./.pi/skills/dopamine-photo-poster-prompt

COPY --chown=node:node .pi/skills/mono-color-photo-poster-prompt ./.pi/skills/mono-color-photo-poster-prompt

COPY --chown=node:node .pi/skills/travel-abstraction-photo-poster-prompt ./.pi/skills/travel-abstraction-photo-poster-prompt

COPY --chown=node:node .pi/skills/crayon-photo-poster-prompt ./.pi/skills/crayon-photo-poster-prompt

COPY --chown=node:node .pi/skills/monochrome-photo-poster-prompt ./.pi/skills/monochrome-photo-poster-prompt

COPY --chown=node:node .pi/skills/woodcut-photo-poster-prompt ./.pi/skills/woodcut-photo-poster-prompt

COPY --chown=node:node .pi/skills/photo-doodle-collage-prompt ./.pi/skills/photo-doodle-collage-prompt
COPY --chown=node:node .pi/skills/photo-fashion-manga-prompt ./.pi/skills/photo-fashion-manga-prompt
COPY --chown=node:node .pi/skills/manga-panels-prompt ./.pi/skills/manga-panels-prompt
COPY --chown=node:node .pi/skills/memory-checklist-photo-poster-prompt ./.pi/skills/memory-checklist-photo-poster-prompt
COPY --chown=node:node .pi/skills/risograph-album-prompt ./.pi/skills/risograph-album-prompt
COPY --chown=node:node .pi/skills/character-emoji-planner ./.pi/skills/character-emoji-planner
COPY --chown=node:node .pi/skills/character-emoji-single ./.pi/skills/character-emoji-single
COPY --chown=node:node .pi/skills/character-emoji-comic ./.pi/skills/character-emoji-comic
COPY --chown=node:node .pi/skills/meme-template-json-compiler ./.pi/skills/meme-template-json-compiler
COPY --chown=node:node .pi/skills/print-design-template-compiler ./.pi/skills/print-design-template-compiler
COPY --chown=node:node .pi/skills/template-master-method ./.pi/skills/template-master-method
COPY --chown=node:node .pi/skills/product-remix-method ./.pi/skills/product-remix-method

COPY --chown=node:node .pi/skills/maker-app-studio-reader ./.pi/skills/maker-app-studio-reader

USER node
RUN --network=none artifacts/loading-gif/venv/bin/python -I -c "import runpy; runpy.run_path('renderers/new-year-gif/render.py'); runpy.run_path('renderers/loading-gif/render.py')['open_model']()"
# 在成品镜像内校验全部固定 Skill（含可选 Process），不访问外部服务。
RUN --network=none node --input-type=module --eval \
    "import { createProductionSkillBindings } from './dist/app/runtime-skills.js'; createProductionSkillBindings({ COMPOSED_TASK_ENABLED: 'true', MAKER_STUDIO_CALLBACK_BASE_URL: 'https://studio.invalid' });"
EXPOSE 4300

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '4300') + '/healthz').then((response) => { if (!response.ok) process.exit(1); }).catch(() => process.exit(1))"

CMD ["node", "dist/bin/api.js"]
