FROM node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# A release sets the version in the build tree before this build. A build from the source of main, whose package.json
# keeps 0.0.0, takes it from this argument.
ARG PHAROS_VERSION
RUN if [ -n "$PHAROS_VERSION" ]; then \
      node scripts/set-release-version.ts set "v$PHAROS_VERSION" && node scripts/set-release-version.ts check "v$PHAROS_VERSION"; \
    fi
RUN npm run build && node scripts/third-party-notices.ts .output/THIRD-PARTY-NOTICES.txt

FROM node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc
WORKDIR /app
COPY --from=build /app/.output ./.output
COPY --from=build /app/migrations ./migrations
USER node
ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", ".output/server/index.mjs"]
