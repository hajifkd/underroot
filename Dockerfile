FROM node:22-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/server/package.json packages/server/package.json
RUN npm ci --workspace=@underroot/server

COPY packages/server packages/server
RUN npm run build -w @underroot/server

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/server/package.json packages/server/package.json
RUN npm ci --omit=dev --workspace=@underroot/server

COPY --from=build /app/packages/server/dist packages/server/dist

EXPOSE 3000
CMD ["npm", "run", "start", "-w", "@underroot/server"]
