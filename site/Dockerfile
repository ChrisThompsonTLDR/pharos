# Build from the repository root: docker build -f site/Dockerfile -t pharos-site .
# The page is plain files. The documentation bundle is built from README.md and docs/ and served under /docs/.
FROM node:26-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc AS docs
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY README.md CONTRIBUTING.md SECURITY.md ./
COPY site/img ./site/img
COPY docs ./docs
COPY public ./public
COPY scripts/build-docs.ts ./scripts/build-docs.ts
COPY scripts/docs-site ./scripts/docs-site
RUN node scripts/build-docs.ts

FROM nginx:1.31.11-alpine@sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8
COPY site/nginx.conf /etc/nginx/conf.d/default.conf
COPY site/index.html site/styles.css /usr/share/nginx/html/
COPY site/img /usr/share/nginx/html/img
# The logo files have one copy in the repository (docs/brand.md); the image takes them from public/.
COPY public/pharos-mark.svg public/pharos-mark-dark.svg /usr/share/nginx/html/img/
COPY --from=docs /app/.docs-site /usr/share/nginx/html/docs
EXPOSE 80
