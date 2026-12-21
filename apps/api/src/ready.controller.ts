import { Controller, Get, Inject, ServiceUnavailableException } from "@nestjs/common";
import { ReadyService } from "./ready.service";

@Controller("/ready")
export class ReadyController {
  constructor(@Inject(ReadyService) private readonly ready: ReadyService) {}
  @Get()
  async getReady() {
    if (await this.ready.check().then(result => result.ok, () => false)) return { ok: true };
    throw new ServiceUnavailableException({ ok: false });
  }
}
