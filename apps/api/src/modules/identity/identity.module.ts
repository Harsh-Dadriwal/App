import { Module } from "@nestjs/common";
import { ThrottlerModule } from "@nestjs/throttler";
import { IdentityController } from "./identity.controller";
import { IdentityService } from "./identity.service";
import { PhoneAuthController } from "./phone-auth.controller";
import { PhoneAuthService } from "./phone-auth.service";
import { TextBeeSmsService } from "./textbee-sms.service";
import { TenantsModule } from "../tenants/tenants.module";
import { QuotationsModule } from "../quotations/quotations.module";
import { AccountDeletionService } from "./account-deletion.service";
import { AccountProfileService } from "./account-profile.service";

@Module({
  imports: [
    TenantsModule,
    QuotationsModule,
    // Per-IP rate limiting for the public OTP routes only (ThrottlerGuard is applied
    // on PhoneAuthController, not globally, so no other route is affected). This is
    // the generous default for those routes; send/verify override it strictly.
    // Storage is in-memory per instance: on Vercel that bounds bursts per warm
    // instance rather than globally, which still complements the per-number limits
    // in PhoneAuthService. Move to a Redis-backed storage if a hard global cap is
    // ever needed.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 30 }])
  ],
  controllers: [IdentityController, PhoneAuthController],
  providers: [IdentityService, PhoneAuthService, TextBeeSmsService, AccountDeletionService, AccountProfileService]
})
export class IdentityModule {}
