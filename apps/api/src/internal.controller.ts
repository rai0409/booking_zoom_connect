import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Param,
  Post,
  Query,
  NotFoundException,
  UnauthorizedException
} from "@nestjs/common";
import { BookingService } from "./services/booking.service";
import { prisma } from "./prisma";
import { config } from "./config";

@Controller("v1/internal")
export class InternalController {
  constructor(@Inject(BookingService) private readonly bookingService: BookingService) {}

  private assertAdminApiKey(apiKey: string | undefined) {
    if (!config.adminApiKey || config.adminApiKey === "change-me") {
      throw new UnauthorizedException("Admin API key is not configured");
    }
    if (!apiKey || apiKey !== config.adminApiKey) {
      throw new UnauthorizedException("Invalid API key");
    }
  }

  // Log the authorized request before dispatch. Completion is not implied.
  private async recordRequest(action: string, where: { slug: string } | { id: string }, bookingId?: string) {
    const tenant = await prisma.tenant.findUnique({ where, select: { id: true } });
    if (!tenant) throw new NotFoundException();
    if (bookingId !== undefined) {
      if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(bookingId) ||
        !(await prisma.booking.findFirst({where:{tenant_id:tenant.id,id:bookingId},select:{id:true}}))) throw new NotFoundException();
    }
    await prisma.auditLog.create({data:{
      tenant_id:tenant.id, actor_type:"operator", actor_id:"internal-api",
      action:"operator_request_"+action, target_type:bookingId?"booking":"tenant",
      target_id:bookingId??tenant.id, created_at_utc:new Date()
    }});
  }

  @Get(":tenantSlug/bookings")
  async listBookings(
    @Param("tenantSlug") tenantSlug: string,
    @Headers("x-admin-api-key") apiKey: string | undefined,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("limit") limit?: string,
    @Query("include_events") includeEvents?: string
  ) {
    this.assertAdminApiKey(apiKey);
    const parsedLimit = limit !== undefined ? Number(limit) : undefined;
    if (parsedLimit !== undefined && !Number.isFinite(parsedLimit)) {
      throw new BadRequestException("limit must be a number");
    }
    await this.recordRequest("list", {slug:tenantSlug});
    return this.bookingService.listBookingsInternal(tenantSlug, {
      from,
      to,
      limit: parsedLimit,
      includeEvents: includeEvents === "1"
    });
  }
  @Get(":tenantSlug/bookings/:bookingId/links")
  async bookingLinks(
    @Param("tenantSlug") tenantSlug: string,
    @Param("bookingId") bookingId: string,
    @Headers("x-admin-api-key") apiKey: string | undefined
  ) {
    this.assertAdminApiKey(apiKey);
    await this.recordRequest("links", {slug:tenantSlug}, bookingId);
    return this.bookingService.buildCustomerLinksInternal(tenantSlug, bookingId);
  }

  @Post(":tenantSlug/bookings/:bookingId/reinvite")
  async reinvite(
    @Param("tenantSlug") tenantSlug: string,
    @Param("bookingId") bookingId: string,
    @Headers("x-admin-api-key") apiKey: string | undefined
  ) {
    this.assertAdminApiKey(apiKey);
    await this.recordRequest("reinvite", {slug:tenantSlug}, bookingId);
    return this.bookingService.reinviteBookingInternal(tenantSlug, bookingId);
  }

  @Post("attendance/:bookingId")
  async attendance(
    @Param("bookingId") bookingId: string,
    @Headers("x-admin-api-key") apiKey: string | undefined,
    @Headers("X-Tenant-Id") tenantId: string | undefined,
    @Body() body: { status: "attended" | "no_show" }
  ) {
    this.assertAdminApiKey(apiKey);
    if (!tenantId) throw new BadRequestException("X-Tenant-Id required");
    await this.recordRequest("attendance", {id:tenantId}, bookingId);
    return this.bookingService.recordAttendance(bookingId, tenantId, body.status);
  }
}
