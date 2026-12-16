import { cloudflare } from "@cloudflare/vite-plugin";
import { reactRouter } from "@react-router/dev/vite";
import { defineConfig, type UserConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

// Shopify CLI may provide HOST during local development. Preserve the existing
// Shopify URL behavior while running the app in the Workers Vite environment.
if (
  process.env.HOST &&
  (!process.env.SHOPIFY_APP_URL ||
    process.env.SHOPIFY_APP_URL === process.env.HOST)
) {
  process.env.SHOPIFY_APP_URL = process.env.HOST;
  delete process.env.HOST;
}

const host = new URL(process.env.SHOPIFY_APP_URL || "http://localhost").hostname;

let hmrConfig;
if (host === "localhost") {
  hmrConfig = {
    protocol: "ws",
    host: "localhost",
    port: 64999,
    clientPort: 64999,
  };
} else {
  hmrConfig = {
    protocol: "wss",
    host,
    port: Number.parseInt(process.env.FRONTEND_PORT || "", 10) || 8002,
    clientPort: 443,
  };
}

export default defineConfig({
  server: {
    allowedHosts: [host],
    cors: { preflightContinue: true },
    port: Number(process.env.PORT || 3000),
    hmr: hmrConfig,
    fs: { allow: ["app", "node_modules"] },
  },
  resolve: {
    // Prisma 6 can otherwise resolve the legacy @prisma/client entrypoint,
    // which expects node_modules/.prisma/client/default. This app generates
    // the Cloudflare-compatible client into app/generated/prisma instead.
    alias: [
      {
        // Also catch Prisma's explicit legacy "/default" entrypoint. If that
        // subpath escapes this alias, the Worker tries to load
        // node_modules/.prisma/client/default at runtime.
        find: /^@prisma\/client(?:\/default(?:\.js)?)?$/,
        replacement: new URL("./app/generated/prisma/client.ts", import.meta.url).pathname,
      },
    ],
  },
  // Keep Prisma package imports inside Vite's Worker bundle instead of
  // leaving a Node-oriented package entrypoint for workerd to resolve.
  ssr: {
    noExternal: ["@prisma/client"],
  },
  plugins: [
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    reactRouter(),
    tsconfigPaths(),
  ],
  build: { assetsInlineLimit: 0 },
  optimizeDeps: {
    include: ["@shopify/app-bridge-react"],
    // The app uses the generated Cloudflare Prisma client via the alias above.
    // Do not let Vite pre-bundle the legacy @prisma/client package entrypoint,
    // which imports the Node-only .prisma/client/default module.
    exclude: ["@prisma/client"],
  },
}) satisfies UserConfig;
