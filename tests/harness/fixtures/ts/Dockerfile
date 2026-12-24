FROM node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc
ARG DBOS_VERSION
WORKDIR /app
COPY locks/${DBOS_VERSION}/package.json locks/${DBOS_VERSION}/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY app.mjs ./
ENTRYPOINT ["node", "/app/app.mjs"]
