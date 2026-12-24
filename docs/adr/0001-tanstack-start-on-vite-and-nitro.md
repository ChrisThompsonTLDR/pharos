# TanStack Start on Vite and Nitro

Status: accepted.

## Decision

The app is a TanStack Start app built with Vite and the Nitro Vite plugin, run with `node .output/server/index.mjs` in a `node:26-slim` image. Nitro is pinned to an exact release candidate version because Nitro 3 has no stable release yet.

## Rejected

Rsbuild with srvx. It passed the same checks in the research (`research/tanstack-start-path`) but needs the full `node_modules` in the runtime image (534 MB against 329 MB in the spike), and the Start hosting guide lists Nitro first for Node and Docker.

## The switch, if the Nitro candidate breaks

1. Replace `nitro` and the `nitro()` plugin in `vite.config.ts` with `@rsbuild/core`, `@rsbuild/plugin-react` and `srvx`, using the TanStack Start Rsbuild plugin. The proven setup is in the spike on `research/tanstack-start-path`, `spike/rsbuild/`.
2. Run the build as `rsbuild build` and the server as `srvx --prod -s ../client dist/server/index.js`.
3. Move the startup call in `src/nitro/boot.ts` to the server entry. `src/server` does not change, because it imports no framework.
4. Copy `dist` and `node_modules` into the runtime stage of the `Dockerfile` instead of `.output`.

This path is documented, not built.
