import { Body, Controller, Get, Param, Post, Req, UseGuards } from "@nestjs/common";
import { SupabaseAuthGuard } from "../../common/auth/supabase-auth.guard";
import type { AuthenticatedRequest } from "../../common/auth/authenticated-request";
import { SitesService } from "./sites.service";

@Controller("/api/v1/sites")
@UseGuards(SupabaseAuthGuard)
export class SitesController {
  constructor(private readonly sites: SitesService) {}

  @Get()
  async list(@Req() request: AuthenticatedRequest) {
    return { data: await this.sites.list(request.actor!) };
  }

  @Get("/professionals")
  async professionals(@Req() request: AuthenticatedRequest) {
    return { data: await this.sites.listProfessionals(request.actor!) };
  }

  @Post(":id/verify")
  async verify(@Req() request: AuthenticatedRequest, @Param("id") id: string, @Body() body: Record<string, unknown>) {
    return { data: await this.sites.verify(request.actor!, id, body ?? {}) };
  }

  @Post(":id/assign")
  async assign(@Req() request: AuthenticatedRequest, @Param("id") id: string, @Body() body: Record<string, unknown>) {
    return { data: await this.sites.assign(request.actor!, id, body ?? {}) };
  }

  @Post(":id/unassign")
  async unassign(@Req() request: AuthenticatedRequest, @Param("id") id: string, @Body() body: Record<string, unknown>) {
    return { data: await this.sites.unassign(request.actor!, id, body ?? {}) };
  }
}
