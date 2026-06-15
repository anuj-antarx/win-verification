FROM node:20-alpine AS builder
RUN apk add --no-cache python3 make g++
WORKDIR /app
COPY package*.json ./
# IMPORTANT: package-lock.json must be generated with this same base image's npm
# (node:20-alpine). A lock authored by a newer host npm (e.g. npm 11 on Node 25)
# is read as out-of-sync here ("Missing <pkg> from lock file") and breaks npm ci.
# To refresh after changing deps:
#   docker run --rm -v "$PWD":/app -w /app node:20-alpine npm install --package-lock-only
RUN npm ci
COPY . .
RUN npm run build:native
RUN npm run build

FROM node:20-alpine
RUN apk add --no-cache libstdc++
WORKDIR /app
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/native/build ./native/build
ENV NODE_OPTIONS=--max-old-space-size=900
CMD ["node", "dist/worker.bootstrap.js"]
