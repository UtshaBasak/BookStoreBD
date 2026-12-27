# syntax=docker/dockerfile:1

FROM node:24-alpine AS base
WORKDIR /app

# ---------------------------------------------------------------------------
# Development: the Vite dev server, so hot reload works in the container
# ---------------------------------------------------------------------------
FROM base AS development
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
EXPOSE 5173
# --host binds to every interface; without it the dev server is unreachable
# from outside the container.
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0"]

# ---------------------------------------------------------------------------
# Production: build the bundle, then serve it as static files
# ---------------------------------------------------------------------------
FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
# Baked into the bundle at build time, so it must be supplied here rather than
# at run time.
# Empty means same-origin; nginx proxies the API in front of this.
ARG VITE_API_URL=
ENV VITE_API_URL=$VITE_API_URL
RUN npm run build

# The unprivileged build of nginx, from the nginx team: it never runs as root, so
# it listens on 8080, a port that needs no special rights.
FROM nginxinc/nginx-unprivileged:alpine AS production
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
# The image's `nginx` user, by number so any host can tell it is not root.
USER 101
EXPOSE 8080
# The page itself, not the API: this container is healthy when nginx serves.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/"]
