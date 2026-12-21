import { validateZoomStartup } from "./zoom-oauth";
import { initializeZoomKeys, type ZoomKeyProvider } from "./zoom-vault";
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { Request, Response, NextFunction } from "express";
import { AppModule } from "./app.module";
import { config } from "./config";
import { createPublicRateLimiter } from "./middleware/public-rate-limit";
import { requestIdMiddleware } from "./middleware/request-id.middleware";
import { securityEvent } from "./utils/logger";

@Catch()
export class PublicErrorFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const status = error instanceof HttpException ? error.getStatus() : 500;
    securityEvent(status >= 500 ? "internal_error" : "invalid_request");
    if (ctx.getRequest().path === "/ready") {
      res.status(status).json({ ok: false });
      return;
    }
    const body = error instanceof HttpException ? error.getResponse() : undefined;
    const code = typeof body === "object" && body && "code" in body ? body.code : undefined;
    res.status(status).json({
      statusCode: status,
      message: status >= 500 ? "Internal server error" : "Request rejected",
      ...(["INVALID_TOKEN", "HOLD_EXPIRED", "INTERNAL_ERROR", "INVALID_SLOT", "SLOT_UNAVAILABLE", "CALENDAR_UNAVAILABLE"].includes(String(code)) ? { code } : {}),
    });
  }
}

export async function createApi(keys?: ZoomKeyProvider) {
  validateZoomStartup();
  await initializeZoomKeys(keys);
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false, rawBody: true,
    abortOnError: false,
    logger: config.security.production ? false : undefined,
  });
  app.set("trust proxy", config.security.proxies.length ? config.security.proxies : false);
  app.use(requestIdMiddleware);
  app.use("/v1/customer", (_req:Request,res:Response,next:NextFunction)=>{res.set("Cache-Control","private, no-store");res.set("Referrer-Policy","no-referrer");next();});
  app.use("/v1/public", (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Referrer-Policy", "strict-origin");
    if (req.method === "POST") {
      const origin = req.get("origin");
      if (origin && origin !== config.baseUrl) return res.sendStatus(403);
      if (!req.is("application/json")) return res.sendStatus(415);
    }
    next();
  });
  app.useBodyParser("json", {limit:"100kb"});
  app.useBodyParser("urlencoded", { extended: true });
  app.use(createPublicRateLimiter(config.security.limits));
  if (config.security.production) app.useGlobalFilters(new PublicErrorFilter());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  return app;
}
