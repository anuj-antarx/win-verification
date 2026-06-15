FROM node:20-alpine AS builder
RUN apk add --no-cache python3 make g++
WORKDIR /app
# Root manifest + the @rgs/* workspace packages (the rgs-shared submodule) must
# be present before `npm ci` so it can resolve + symlink the workspaces.
COPY package*.json ./
COPY shared ./shared
# IMPORTANT: package-lock.json must be generated with this same base image's npm
# (node:20-alpine). A lock authored by a newer host npm (e.g. npm 11 on Node 25)
# is read as out-of-sync here ("Missing <pkg> from lock file") and breaks npm ci.
# To refresh after changing deps:
#   docker run --rm -v "$PWD":/app -w /app node:20-alpine npm install --package-lock-only
RUN npm ci
COPY . .
RUN npm run build:native
# `npm run build` builds the @rgs/shared-modules `redis` subpath, then the app.
RUN npm run build

FROM node:20-alpine
RUN apk add --no-cache libstdc++
WORKDIR /app
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
# node_modules/@rgs/shared-modules is a workspace symlink into ./shared, so the
# built package must be present for it to resolve at runtime.
COPY --from=builder /app/shared ./shared
COPY --from=builder /app/native/build ./native/build
ENV NODE_OPTIONS=--max-old-space-size=900
CMD ["node", "dist/worker.bootstrap.js"]
