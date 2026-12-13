FROM node:26.14.0-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM dependencies AS build
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM dependencies AS profiler
ENV NODE_ENV=production
COPY --from=build /app/dist ./dist
COPY scripts ./scripts
RUN mkdir /profiles && chown node:node /profiles /app
USER node
EXPOSE 3000
ENTRYPOINT ["node_modules/.bin/0x", "--collect-only", "--output-dir", "/profiles/{name}-{pid}", "--"]
CMD ["node", "dist/main.js"]

FROM dependencies AS experiments
ENV NODE_ENV=production
COPY tsconfig.json tsconfig.experiments.json ./
COPY src ./src
COPY experiments ./experiments
RUN npx tsc -p tsconfig.experiments.json
USER node
EXPOSE 3000
CMD ["node", "--enable-source-maps", "dist-experiments/src/main.js"]

FROM nginx:1.30.9-alpine AS map
COPY web/nginx.conf /etc/nginx/conf.d/default.conf
COPY web/index.html web/map.js web/map.css /usr/share/nginx/html/
COPY --from=dependencies /app/node_modules/leaflet/dist/leaflet.js /app/node_modules/leaflet/dist/leaflet.css /app/node_modules/leaflet/LICENSE /usr/share/nginx/html/vendor/leaflet/
COPY --from=dependencies /app/node_modules/leaflet/dist/images /usr/share/nginx/html/vendor/leaflet/images

FROM node:26.14.0-bookworm-slim AS service
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY scripts ./scripts
USER node
EXPOSE 3000
CMD ["node", "--enable-source-maps", "dist/main.js"]
