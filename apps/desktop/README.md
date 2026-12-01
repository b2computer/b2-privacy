# apps/desktop (Electron shell, shared renderer)

Status: **desktop shell, not the main client.** The main wallet client is the web application in [`apps/web/`](../web/).

This directory remains in the repository because `apps/web/` directly imports its shared renderer markup, stylesheets, bridge types, and SIL OFL-1.1 font assets from `apps/desktop/src/renderer/` (`apps/web/vite.config.ts` and `apps/web/src/boot.ts`), and `pnpm test:quick` runs `build-desktop` along with `apps/desktop/tests/amounts.test.ts` and `apps/desktop/tests/restyle.test.ts`.
