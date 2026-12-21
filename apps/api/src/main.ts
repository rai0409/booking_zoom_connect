import "reflect-metadata";
import * as dotenv from "dotenv";
import { ConfigurationError } from "./security-config";

async function bootstrap() {
  dotenv.config({ path: process.env.ENV_FILE || ".env" });
  // The compiled service defaults to production, including when a local .env is mounted.
  const local = process.argv.includes("--local") || __filename.endsWith(".ts");
  if (!local && process.env.NODE_ENV && process.env.NODE_ENV !== "production") {
    throw new ConfigurationError("NODE_ENV (local runs require --local)");
  }
  process.env.NODE_ENV ??= local ? "development" : "production";
  const { config } = await import("./config");
  const { createApi } = await import("./server");
  const app = await createApi();
  await app.listen(config.security.port);
}

bootstrap().catch((error) => {
  console.error(
    JSON.stringify({
      event: "startup_failed",
      reason: error instanceof ConfigurationError ? error.message : "service initialization failed",
    }),
  );
  process.exit(1);
});
