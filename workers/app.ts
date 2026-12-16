import { createRequestHandler } from "react-router";

type WorkerEnv = Record<string, unknown>;
type WorkerExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
};

declare module "react-router" {
  interface AppLoadContext {
    cloudflare: { env: WorkerEnv; ctx: WorkerExecutionContext };
  }
}

const requestHandler = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

export default {
  fetch(request: Request, env: WorkerEnv, ctx: WorkerExecutionContext) {
    // Cloudflare bindings are provided on the env argument. Copy string
    // bindings into process.env before importing the server build, because
    // server modules (including Prisma and Shopify) read configuration at
    // module initialization time.
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === "string") {
        process.env[key] = value;
      }
    }

    return requestHandler(request, { cloudflare: { env, ctx } });
  },
};
