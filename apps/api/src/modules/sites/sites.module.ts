import { Module } from "@nestjs/common";
import { TenancyModule } from "../../common/tenancy/tenancy.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { SitesController } from "./sites.controller";
import { SitesService } from "./sites.service";

@Module({
  imports: [TenancyModule, NotificationsModule],
  controllers: [SitesController],
  providers: [SitesService]
})
export class SitesModule {}
