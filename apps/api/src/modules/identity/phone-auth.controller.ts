import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from "@nestjs/common";
import { Throttle, ThrottlerGuard } from "@nestjs/throttler";
import { PhoneAuthService, type SignupProfile } from "./phone-auth.service";

/**
 * Phone OTP sign-in and sign-up. Public: these run before the user has a session.
 *
 * Per-IP limits (ThrottlerGuard, configured in IdentityModule) sit on top of the
 * per-number limits in PhoneAuthService (45s resend cooldown, 5 sends/number/day,
 * 5 verify attempts/code). The per-number limits alone let one IP spray codes at
 * many different numbers (SMS cost / SIM abuse) or guess codes across numbers;
 * these cap that by source IP. Limits are per minute and well above a real user's
 * pace (one send, a retry or two), so shared IPs (shop Wi-Fi, carrier NAT) still
 * have headroom. Requires "trust proxy" (set in main.ts/vercel.ts) so req.ip is the
 * client IP behind Vercel, not the proxy's.
 */
@Controller("/api/v1/auth/otp")
@UseGuards(ThrottlerGuard)
export class PhoneAuthController {
  constructor(private readonly phoneAuthService: PhoneAuthService) {}

  /** Body: { phone } */
  @Post("/send")
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  async send(@Body() body: Record<string, unknown>) {
    return { data: await this.phoneAuthService.sendCode(body?.phone) };
  }

  /**
   * Body: { phone, code }. Signs in an existing number, or for a new number returns
   * { status: "needs_profile", signupToken } so the app can ask for name and username.
   */
  @Post("/verify")
  // 10/min/IP: above the 5 attempts allowed per code, so a user mistyping (or a
  // second user on the same IP) is not locked out, while code-guessing across
  // numbers from one IP is capped.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  async verify(@Body() body: Record<string, unknown>) {
    const profile = body?.profile && typeof body.profile === "object" ? (body.profile as SignupProfile) : undefined;
    return { data: await this.phoneAuthService.verifyCode(body?.phone, body?.code, profile) };
  }

  /** Body: { signupToken, profile: { full_name, username, email?, role? } } - creates the account and signs in. */
  @Post("/complete-signup")
  @HttpCode(HttpStatus.OK)
  async completeSignup(@Body() body: Record<string, unknown>) {
    return { data: await this.phoneAuthService.completeSignup(body?.signupToken, body?.profile) };
  }

  /** Body: { username?, email?, phone? } - which of them are still free, for sign-up forms. */
  @Post("/availability")
  @HttpCode(HttpStatus.OK)
  async availability(@Body() body: Record<string, unknown>) {
    return { data: await this.phoneAuthService.checkAvailability(body ?? {}) };
  }
}
