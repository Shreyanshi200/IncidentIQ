FROM node:24-alpine

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps apps
COPY packages packages
COPY integrations integrations
COPY infrastructure infrastructure

RUN pnpm install --frozen-lockfile
RUN pnpm --filter @incidentiqhq/event-schema build && pnpm --filter @incidentiqhq/correlation build && pnpm --filter @incidentiqhq/cli build && pnpm --filter @incidentiqhq/api build

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

USER node
CMD ["node", "apps/api/dist/src/main.js"]
