import "reflect-metadata";
import * as dotenv from "dotenv";


function assertApiBaseUrl(): string {
  const apiBaseUrl = String(process.env.API_BASE_URL || "").trim();
  if (!apiBaseUrl) {
    throw new Error("API_BASE_URL is required");
  }

  const lower = apiBaseUrl.toLowerCase();
  if (lower.includes("localhost") || lower.includes("127.0.0.1") || lower.includes("0.0.0.0")) {
    throw new Error("API_BASE_URL must not use localhost/127.0.0.1/0.0.0.0");
  }

  if (!lower.startsWith("https://")) {
    throw new Error("API_BASE_URL must use HTTPS");
  }

  return apiBaseUrl;
}

async function main() {
  dotenv.config({ path: process.env.ENV_FILE || ".env" });

  process.env.NODE_ENV ??= "production";
  assertApiBaseUrl();
  await import("../config");
  const { prisma } = await import("../prisma");
  const { GraphSubscriptionWorker } = await import("../services/graph-subscription.worker");
  const worker = new GraphSubscriptionWorker();
  try {
    const [op,id,...rest]=process.argv.slice(2);
    if(!op) await worker.runOnce();
    else if(op==="--stop" && id && !rest.length)await worker.stop(id);
    else if(op==="--sync" && id && !rest.length)await worker.sync(id);
    else throw new Error("Invalid command");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error("Graph subscription command failed");
  process.exit(1);
});
