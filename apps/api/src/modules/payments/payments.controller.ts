import { Body, Controller, Headers, HttpCode, Post, Req, UseGuards } from "@nestjs/common";
import type {
  RazorpayCreateOrderRequestDto,
  RazorpayVerifyPaymentRequestDto
} from "../../core";
import { SupabaseAuthGuard } from "../../common/auth/supabase-auth.guard";
import type { AuthenticatedRequest } from "../../common/auth/authenticated-request";
import { PaymentsService } from "./payments.service";

type RawBodyRequest = {
  rawBody?: Buffer;
};

@Controller("/api/v1/payments")
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post("/razorpay/orders")
  @UseGuards(SupabaseAuthGuard)
  async createOrder(
    @Req() request: AuthenticatedRequest,
    @Body() body: RazorpayCreateOrderRequestDto
  ) {
    return {
      data: await this.paymentsService.createRazorpayOrder(request.actor!, body)
    };
  }

  @Post("/razorpay/verify")
  @UseGuards(SupabaseAuthGuard)
  async verifyPayment(
    @Req() request: AuthenticatedRequest,
    @Body() body: RazorpayVerifyPaymentRequestDto
  ) {
    return {
      data: await this.paymentsService.verifyRazorpayPayment(request.actor!, body)
    };
  }

  /**
   * Razorpay server-to-server webhook. This is the only payments route without
   * the Supabase auth guard: Razorpay has no user session, so the request is
   * authenticated by the x-razorpay-signature HMAC over the raw body instead
   * (verified in PaymentsService, failing closed if the secret is unset).
   * Requires `rawBody: true` where the Nest app is created.
   */
  @Post("/razorpay/webhook")
  @HttpCode(200)
  async razorpayWebhook(
    @Req() request: RawBodyRequest,
    @Headers("x-razorpay-signature") signature: string | undefined
  ) {
    return {
      data: await this.paymentsService.handleRazorpayWebhook(request.rawBody, signature)
    };
  }
}
