# syntax=docker/dockerfile:1

# Node 24, the Active LTS, so the runtime receives security updates.
FROM node:24-alpine AS base
WORKDIR /app
# NODE_ENV is set by each final stage, not here: in the base it would reach the
# dependency stages and make `npm ci` skip devDependencies (nodemon, TypeScript).

# ---------------------------------------------------------------------------
# Dependencies, cached independently of the source
# ---------------------------------------------------------------------------
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM base AS deps-dev
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# ---------------------------------------------------------------------------
# Development: nodemon running the sources through tsx, with the source
# bind-mounted over /app at run time
# ---------------------------------------------------------------------------
FROM base AS development
ENV NODE_ENV=development
COPY --from=deps-dev /app/node_modules ./node_modules
COPY . .
EXPOSE 4000
CMD ["npm", "run", "dev"]

# ---------------------------------------------------------------------------
# Compile TypeScript to dist/
#
# A separate stage so the compiler and its declarations stay out of the image
# that ships: production only needs the emitted JavaScript.
# ---------------------------------------------------------------------------
FROM base AS build
COPY --from=deps-dev /app/node_modules ./node_modules
COPY . .
RUN npm run build

# ---------------------------------------------------------------------------
# Production
# ---------------------------------------------------------------------------
FROM base AS production
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
# package.json comes along for its "type": "module", and because the app finds
# its own root by looking for it.
COPY package.json ./
COPY --from=build /app/dist ./dist

# Run unprivileged, as the `node` user the image already ships. By number, so any
# host can tell it is not root.
USER 1000
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/index.js"]
