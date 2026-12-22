import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  ServiceUnavailableException,
  UnauthorizedException,
  Logger
} from "@nestjs/common";
import crypto from "node:crypto";
import type {
  RazorpayCreateOrderRequestDto,
  RazorpayCreateOrderResponseDto,
  RazorpayVerifyPaymentRequestDto,
  RazorpayVerifyPaymentResponseDto
} from "../../core";
import type { RequestActor } from "../../common/auth/auth.types";
import { SupabaseAdminService } from "../../common/supabase/supabase-admin.service";

export type PaymentRecord = {
  id: string;
  tenantId?: string;
  userId: string;
  orderId: string;
  paymentId?: string;
  amount: number;
  currency: string;
  purpose: string;
  referenceId?: string;
  status: "created" | "captured" | "failed";
  createdAt: string;
  verifiedAt?: string;
  updatedAt?: string;
};

function getBasicAuthHeader(keyId: string, keySecret: string) {
  return `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`;
}

/** Constant-time comparison; length mismatch is a mismatch, never an exception. */
export function timingSafeEqualString(expected: string, given: unknown): boolean {
  if (typeof given !== "string" || !given) return false;
  const expectedBuffer = Buffer.from(expected);
  const givenBuffer = Buffer.from(given);
  return expectedBuffer.length === givenBuffer.length && crypto.timingSafeEqual(expectedBuffer, givenBuffer);
}

type RazorpayWebhookEntity = {
  id?: string;
  order_id?: string;
  amount?: number;
  amount_paid?: number;
  currency?: string;
  status?: string;
};

type RazorpayWebhookEvent = {
  event?: string;
  payload?: {
    payment?: { entity?: RazorpayWebhookEntity };
    order?: { entity?: RazorpayWebhookEntity };
  };
};

export type RazorpayWebhookResult = {
  received: true;
  event: string;
  status?: PaymentRecord["status"];
  ignored?: string;
};

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(private readonly supabaseAdmin: SupabaseAdminService) {}

  private getConfig() {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;

    if (!keyId || !keySecret) {
      throw new Error("Razorpay is not configured on the server.");
    }

    return { keyId, keySecret };
  }

  private requireActor(actor: RequestActor) {
    if (!actor.authUserId || !actor.appUserId) {
      throw new UnauthorizedException("Please sign in to continue.");
    }
  }

  public async resolveServerAmount(
    actor: RequestActor,
    body: RazorpayCreateOrderRequestDto
  ): Promise<{ amount: number; currency: string; purpose: string; referenceId?: string }> {
    const purpose = body.purpose ?? "general_payment";
    const refId = body.referenceId;
    const clientAmount = Number(body.amount ?? 0);

    // Business payment purposes MUST resolve payable amount from authoritative server database
    if (purpose === "order_payment" || purpose === "site_order") {
      if (!refId) {
        throw new BadRequestException("Please select an order to pay.");
      }
      const order = await this.fetchSiteOrder(refId);
      if (!order) {
        throw new BadRequestException("We could not find that order.");
      }
      if (actor.defaultTenantId && order.tenant_id && order.tenant_id !== actor.defaultTenantId) {
        throw new BadRequestException("You do not have access to this order.");
      }
      const dbAmount = Number(order.total_amount ?? 0);
      if (!Number.isFinite(dbAmount) || dbAmount <= 0) {
        throw new BadRequestException("This order amount is not valid. Please contact support.");
      }
      if (body.amount !== undefined && Number(body.amount) !== dbAmount) {
        throw new BadRequestException(
          `Payment amount mismatch. Server authoritative amount is ${dbAmount}, client provided ${body.amount}.`
        );
      }
      return { amount: dbAmount, currency: "INR", purpose, referenceId: refId };
    }

    if (purpose === "savings_installment") {
      if (!refId) {
        throw new BadRequestException("Please select an installment to pay.");
      }
      const installment = await this.fetchSavingsInstallment(refId);
      if (!installment) {
        throw new BadRequestException("We could not find that installment.");
      }
      if (actor.defaultTenantId && installment.tenant_id && installment.tenant_id !== actor.defaultTenantId) {
        throw new BadRequestException("You do not have access to this installment.");
      }
      const dueAmount = Number(installment.expected_amount ?? 0) - Number(installment.paid_amount ?? 0);
      if (!Number.isFinite(dueAmount) || dueAmount <= 0) {
        throw new BadRequestException("Savings installment is already fully paid.");
      }
      if (body.amount !== undefined && Number(body.amount) !== dueAmount) {
        throw new BadRequestException(
          `Payment amount mismatch. Authoritative installment amount is ${dueAmount}.`
        );
      }
      return { amount: dueAmount, currency: "INR", purpose, referenceId: refId };
    }

    if (purpose === "repayment_schedule") {
      if (!refId) {
        throw new BadRequestException("Please select a repayment to pay.");
      }
      const schedule = await this.fetchRepaymentSchedule(refId);
      if (!schedule) {
        throw new BadRequestException("We could not find that repayment.");
      }
      if (actor.defaultTenantId && schedule.tenant_id && schedule.tenant_id !== actor.defaultTenantId) {
        throw new BadRequestException("You do not have access to this repayment.");
      }
      const dueAmount = Number(schedule.installment_amount ?? 0);
      if (!Number.isFinite(dueAmount) || dueAmount <= 0) {
        throw new BadRequestException("This repayment amount is not valid. Please contact support.");
      }
      if (body.amount !== undefined && Number(body.amount) !== dueAmount) {
        throw new BadRequestException(
          `Payment amount mismatch. Authoritative schedule amount is ${dueAmount}.`
        );
      }
      return { amount: dueAmount, currency: "INR", purpose, referenceId: refId };
    }

    if (purpose === "wallet_topup") {
      if (!Number.isFinite(clientAmount) || clientAmount <= 0) {
        throw new BadRequestException("Please enter a valid top-up amount.");
      }
      if (clientAmount > 500000) {
        throw new BadRequestException("Wallet top-up exceeds maximum transaction limit (₹500,000).");
      }
      return { amount: clientAmount, currency: "INR", purpose, referenceId: refId };
    }

    // Default / general purpose: strictly validate non-zero positive numeric input
    if (!Number.isFinite(clientAmount) || clientAmount <= 0) {
      throw new BadRequestException("Please enter a valid amount.");
    }

    return { amount: clientAmount, currency: "INR", purpose, referenceId: refId };
  }

  async createRazorpayOrder(
    actor: RequestActor,
    body: RazorpayCreateOrderRequestDto
  ): Promise<RazorpayCreateOrderResponseDto> {
    this.requireActor(actor);
    const { keyId, keySecret } = this.getConfig();
    const resolved = await this.resolveServerAmount(actor, body);
    const amountInRupees = resolved.amount;

    const response = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        Authorization: getBasicAuthHeader(keyId, keySecret),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        amount: Math.round(amountInRupees * 100),
        currency: resolved.currency,
        receipt: body.receipt ?? `rcpt_${Date.now()}`,
        notes: {
          ...(body.notes ?? {}),
          app_user_id: actor.appUserId,
          auth_user_id: actor.authUserId,
          purpose: resolved.purpose,
          reference_id: resolved.referenceId ?? ""
        }
      }),
      cache: "no-store"
    });

    const result = await response.json();

    if (!response.ok) {
      throw new Error(result?.error?.description ?? "Failed to create Razorpay order.");
    }

    const recordId = `pay_rec_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const record: PaymentRecord = {
      id: recordId,
      tenantId: actor.defaultTenantId ?? undefined,
      userId: actor.appUserId!,
      orderId: result.id,
      amount: amountInRupees,
      currency: result.currency || "INR",
      purpose: resolved.purpose,
      referenceId: resolved.referenceId,
      status: "created",
      createdAt: new Date().toISOString()
    };

    // Strictly fail closed if database insertion fails
    await this.persistPaymentRecord(record);

    return {
      id: result.id,
      amount: result.amount,
      currency: result.currency,
      keyId,
      paymentRecordId: recordId
    };
  }

  async verifyRazorpayPayment(
    actor: RequestActor,
    body: RazorpayVerifyPaymentRequestDto
  ): Promise<RazorpayVerifyPaymentResponseDto> {
    this.requireActor(actor);
    const { keySecret } = this.getConfig();
    const expected = crypto
      .createHmac("sha256", keySecret)
      .update(`${body.orderId}|${body.paymentId}`)
      .digest("hex");

    const isValidSignature = timingSafeEqualString(expected, body.signature?.toLowerCase());
    if (!isValidSignature) {
      return { isValid: false, reason: "Signature mismatch" };
    }

    const record = await this.getPaymentRecord(body.orderId);
    if (record) {
      if (record.tenantId && actor.defaultTenantId && record.tenantId !== actor.defaultTenantId) {
        return { isValid: false, reason: "Payment record belongs to another tenant" };
      }

      // Idempotency: if already captured with the same paymentId, return success without re-processing
      if (record.status === "captured" && record.paymentId === body.paymentId) {
        return {
          isValid: true,
          status: "captured",
          paymentRecordId: record.id
        };
      }

      if (body.expectedAmount && Number(record.amount) !== Number(body.expectedAmount)) {
        return { isValid: false, reason: "Amount mismatch with server record" };
      }
      if (body.currency && record.currency !== body.currency) {
        return { isValid: false, reason: "Currency mismatch" };
      }

      record.status = "captured";
      record.paymentId = body.paymentId;
      record.verifiedAt = new Date().toISOString();
      record.updatedAt = new Date().toISOString();

      // Strictly fail closed if database update fails
      await this.updatePaymentRecord(record);
    }

    return {
      isValid: true,
      status: record?.status ?? "captured",
      paymentRecordId: record?.id
    };
  }

  /**
   * Razorpay webhook (no user session; the HMAC over the exact raw body is the
   * authentication). Fails closed when RAZORPAY_WEBHOOK_SECRET is unset.
   * Idempotent: replays and out-of-order events never downgrade a captured
   * payment, and unknown events/orders are acknowledged so Razorpay stops
   * retrying deliveries we cannot act on.
   */
  async handleRazorpayWebhook(
    rawBody: Buffer | string | undefined,
    signature: string | undefined
  ): Promise<RazorpayWebhookResult> {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      throw new ServiceUnavailableException("Razorpay webhook is not configured on the server.");
    }
    if (!rawBody || rawBody.length === 0) {
      // Missing raw body means server misconfiguration, not a bad sender:
      // 503 lets Razorpay retry once raw-body capture is fixed.
      throw new ServiceUnavailableException("Razorpay webhook raw body is unavailable.");
    }
    const expected = crypto.createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
    if (!timingSafeEqualString(expected, signature?.toLowerCase())) {
      throw new UnauthorizedException("Invalid webhook signature.");
    }

    let event: RazorpayWebhookEvent;
    try {
      event = JSON.parse(rawBody.toString()) as RazorpayWebhookEvent;
    } catch {
      throw new BadRequestException("Invalid webhook payload.");
    }

    const eventName = event.event ?? "";
    const payment = event.payload?.payment?.entity;
    const order = event.payload?.order?.entity;
    const isCapture = eventName === "payment.captured" || eventName === "order.paid";
    const isFailure = eventName === "payment.failed";
    if (!isCapture && !isFailure) {
      return { received: true, event: eventName, ignored: "unsupported_event" };
    }

    const orderId = payment?.order_id ?? order?.id;
    const paymentId = payment?.id;
    if (!orderId) {
      this.logger.warn(`Razorpay webhook ${eventName} without an order id; ignoring.`);
      return { received: true, event: eventName, ignored: "missing_order_id" };
    }

    const record = await this.getPaymentRecord(orderId);
    if (!record) {
      this.logger.warn(`Razorpay webhook ${eventName} for unknown order ${orderId}; ignoring.`);
      return { received: true, event: eventName, ignored: "unknown_order" };
    }

    // The signature proves Razorpay sent this; a mismatch with our record means
    // inconsistent data, so never move the record on it.
    const amountPaise = payment?.amount ?? order?.amount_paid ?? order?.amount;
    if (amountPaise !== undefined && Number(amountPaise) !== Math.round(record.amount * 100)) {
      this.logger.warn(`Razorpay webhook ${eventName} amount mismatch for order ${orderId}; ignoring.`);
      return { received: true, event: eventName, status: record.status, ignored: "amount_mismatch" };
    }
    const currency = payment?.currency ?? order?.currency;
    if (currency && currency !== record.currency) {
      this.logger.warn(`Razorpay webhook ${eventName} currency mismatch for order ${orderId}; ignoring.`);
      return { received: true, event: eventName, status: record.status, ignored: "currency_mismatch" };
    }

    if (record.status === "captured") {
      return { received: true, event: eventName, status: "captured", ignored: "already_captured" };
    }
    if (isFailure && record.status === "failed" && record.paymentId === paymentId) {
      return { received: true, event: eventName, status: "failed", ignored: "already_failed" };
    }

    record.status = isCapture ? "captured" : "failed";
    if (paymentId) record.paymentId = paymentId;
    const now = new Date().toISOString();
    if (isCapture) record.verifiedAt = now;
    record.updatedAt = now;
    // Conditional on not-captured so a racing capture is never overwritten.
    await this.updatePaymentRecord(record, { onlyIfStatusNot: "captured" });
    return { received: true, event: eventName, status: record.status };
  }

  public async getPaymentRecord(orderId: string): Promise<PaymentRecord | undefined> {
    const client = this.supabaseAdmin.getClient();
    const { data, error } = await client
      .from("payment_records")
      .select("*")
      .eq("razorpay_order_id", orderId)
      .maybeSingle();

    if (error) {
      this.logger.error(`Database error fetching payment record for order ${orderId}: ${error.message}`);
      throw new InternalServerErrorException("We could not process your payment right now. Please try again.");
    }

    if (!data) {
      return undefined;
    }

    return {
      id: data.id,
      tenantId: data.tenant_id ?? undefined,
      userId: data.user_id,
      orderId: data.razorpay_order_id,
      paymentId: data.razorpay_payment_id ?? undefined,
      amount: Number(data.amount),
      currency: data.currency,
      purpose: data.purpose,
      referenceId: data.reference_id ?? undefined,
      status: data.status,
      createdAt: data.created_at,
      verifiedAt: data.verified_at ?? undefined,
      updatedAt: data.updated_at ?? undefined
    };
  }

  private async persistPaymentRecord(record: PaymentRecord): Promise<void> {
    const client = this.supabaseAdmin.getClient();
    const { error } = await client.from("payment_records").insert({
      id: record.id.startsWith("pay_rec_") ? undefined : record.id,
      tenant_id: record.tenantId ?? null,
      user_id: record.userId,
      razorpay_order_id: record.orderId,
      razorpay_payment_id: record.paymentId ?? null,
      amount: record.amount,
      currency: record.currency,
      purpose: record.purpose,
      reference_id: record.referenceId ?? null,
      status: record.status,
      created_at: record.createdAt
    });

    if (error) {
      this.logger.error(`Database error inserting payment record for order ${record.orderId}: ${error.message}`);
      throw new InternalServerErrorException("We could not process your payment right now. Please try again.");
    }
  }

  private async updatePaymentRecord(
    record: PaymentRecord,
    options: { onlyIfStatusNot?: PaymentRecord["status"] } = {}
  ): Promise<void> {
    const client = this.supabaseAdmin.getClient();
    let query = client
      .from("payment_records")
      .update({
        status: record.status,
        razorpay_payment_id: record.paymentId ?? null,
        verified_at: record.verifiedAt ?? null,
        updated_at: new Date().toISOString()
      })
      .eq("razorpay_order_id", record.orderId);
    if (options.onlyIfStatusNot) {
      query = query.neq("status", options.onlyIfStatusNot);
    }
    const { error } = await query;

    if (error) {
      this.logger.error(`Database error updating payment record for order ${record.orderId}: ${error.message}`);
      throw new InternalServerErrorException("We could not process your payment right now. Please try again.");
    }
  }

  private async fetchSiteOrder(orderId: string): Promise<any> {
    const client = this.supabaseAdmin.getClient();
    const { data, error } = await client.from("site_orders").select("*").eq("id", orderId).maybeSingle();
    if (error) {
      throw new InternalServerErrorException("We could not find that order right now. Please try again.");
    }
    return data ?? undefined;
  }

  private async fetchSavingsInstallment(installmentId: string): Promise<any> {
    const client = this.supabaseAdmin.getClient();
    const { data, error } = await client
      .from("savings_installments")
      .select("*")
      .eq("id", installmentId)
      .maybeSingle();
    if (error) {
      throw new InternalServerErrorException("We could not find that installment right now. Please try again.");
    }
    return data ?? undefined;
  }

  private async fetchRepaymentSchedule(scheduleId: string): Promise<any> {
    const client = this.supabaseAdmin.getClient();
    const { data, error } = await client
      .from("repayment_schedules")
      .select("*")
      .eq("id", scheduleId)
      .maybeSingle();
    if (error) {
      throw new InternalServerErrorException("We could not find that repayment right now. Please try again.");
    }
    return data ?? undefined;
  }
}
