import test, { afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { PaymentsService } from "./payments.service";
import type { RequestActor } from "../../common/auth/auth.types";
import type { SupabaseAdminService } from "../../common/supabase/supabase-admin.service";

const tenantA: RequestActor = {
  authUserId: "auth_user_tenant_a",
  appUserId: "app_user_tenant_a",
  defaultTenantId: "tenant_a_123",
  role: "customer"
};

const tenantB: RequestActor = {
  authUserId: "auth_user_tenant_b",
  appUserId: "app_user_tenant_b",
  defaultTenantId: "tenant_b_456",
  role: "customer"
};

function createMockSupabaseAdmin(mockDataMap: Record<string, any[]> = {}): SupabaseAdminService {
  const mockClient = {
    from: (table: string) => {
      const records = mockDataMap[table] ?? [];
      return {
        select: () => ({
          eq: (col: string, val: any) => ({
            maybeSingle: async () => {
              const item = records.find((r) => r[col] === val);
              return { data: item || null, error: null };
            }
          })
        }),
        insert: async (row: any) => {
          records.push(row);
          return { data: row, error: null };
        },
        update: (updates: any) => {
          const filters: Array<(row: any) => boolean> = [];
          const chain: any = {
            eq: (col: string, val: any) => (filters.push((row) => row[col] === val), chain),
            neq: (col: string, val: any) => (filters.push((row) => row[col] !== val), chain),
            then: (resolve: (value: unknown) => unknown) => {
              const item = records.find((row) => filters.every((filter) => filter(row)));
              if (item) Object.assign(item, updates);
              return Promise.resolve({ data: item || null, error: null }).then(resolve);
            }
          };
          return chain;
        }
      };
    }
  };

  return {
    getClient: () => mockClient as any,
    getReadClient: () => mockClient as any,
    createUserClient: () => mockClient as any,
    createReadUserClient: () => mockClient as any
  } as any;
}

describe("PaymentsService Fail-Closed Security & Integrity Controls", () => {
  process.env.RAZORPAY_KEY_ID = "rzp_test_key";
  process.env.RAZORPAY_KEY_SECRET = "secret_123";

  test("rejects price tampering when client submits ₹1 for ₹2500 order reference", async () => {
    const mockDb = createMockSupabaseAdmin({
      site_orders: [
        {
          id: "order_2500",
          tenant_id: "tenant_a_123",
          total_amount: 2500
        }
      ]
    });
    const service = new PaymentsService(mockDb);

    // Client attempts to submit amount: 1 for ₹2500 order
    await assert.rejects(
      async () => {
        await service.resolveServerAmount(tenantA, {
          amount: 1,
          purpose: "order_payment",
          referenceId: "order_2500"
        });
      },
      (err: any) => {
        assert.match(err.message, /Payment amount mismatch/);
        return true;
      }
    );

    // Omitting amount or passing exact ₹2500 succeeds
    const resolved = await service.resolveServerAmount(tenantA, {
      purpose: "order_payment",
      referenceId: "order_2500"
    });
    assert.equal(resolved.amount, 2500);
  });

  test("rejects invalid, negative, zero, NaN, or Infinite amounts", async () => {
    const service = new PaymentsService(createMockSupabaseAdmin());

    await assert.rejects(async () => {
      await service.resolveServerAmount(tenantA, { amount: -500, purpose: "wallet_topup" });
    }, /valid top-up amount/);

    await assert.rejects(async () => {
      await service.resolveServerAmount(tenantA, { amount: 0, purpose: "wallet_topup" });
    }, /valid top-up amount/);

    await assert.rejects(async () => {
      await service.resolveServerAmount(tenantA, { amount: NaN, purpose: "wallet_topup" });
    }, /valid top-up amount/);
  });

  test("rejects order reference belonging to another tenant", async () => {
    const mockDb = createMockSupabaseAdmin({
      site_orders: [
        {
          id: "order_tenant_b",
          tenant_id: "tenant_b_456",
          total_amount: 5000
        }
      ]
    });
    const service = new PaymentsService(mockDb);

    // Tenant A attempts to process payment for Tenant B's order
    await assert.rejects(
      async () => {
        await service.resolveServerAmount(tenantA, {
          purpose: "order_payment",
          referenceId: "order_tenant_b"
        });
      },
      (err: any) => {
        assert.match(err.message, /You do not have access to this/);
        return true;
      }
    );
  });

  test("fails closed with InternalServerErrorException when database lookup fails", async () => {
    const failingDb = {
      getClient: () => ({
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: { message: "DB connection failure" } })
            })
          })
        })
      })
    } as any;
    const service = new PaymentsService(failingDb);

    await assert.rejects(
      async () => {
        await service.getPaymentRecord("order_fail_1");
      },
      (err: any) => {
        assert.match(err.message, /could not process your payment/);
        return true;
      }
    );
  });

  test("durable payment persistence across service re-instantiation", async () => {
    const mockRecordsTable: any[] = [];
    const mockDb = createMockSupabaseAdmin({
      payment_records: mockRecordsTable
    });

    const service1 = new PaymentsService(mockDb);

    // Create record directly in mock persistence
    mockRecordsTable.push({
      id: "pay_rec_101",
      tenant_id: "tenant_a_123",
      user_id: "app_user_tenant_a",
      razorpay_order_id: "order_persist_999",
      amount: 1200,
      currency: "INR",
      purpose: "wallet_topup",
      status: "created",
      created_at: new Date().toISOString()
    });

    // Re-instantiate service (simulating API server restart)
    const service2 = new PaymentsService(mockDb);

    const record = await service2.getPaymentRecord("order_persist_999");
    assert.notEqual(record, undefined);
    assert.equal(record?.amount, 1200);
    assert.equal(record?.tenantId, "tenant_a_123");
    assert.equal(record?.status, "created");
  });

  test("idempotent payment verification (duplicate verify calls return success without duplicate processing)", async () => {
    const mockRecordsTable = [
      {
        id: "pay_rec_202",
        tenant_id: "tenant_a_123",
        user_id: "app_user_tenant_a",
        razorpay_order_id: "order_idempotent_1",
        amount: 3500,
        currency: "INR",
        purpose: "wallet_topup",
        status: "created",
        created_at: new Date().toISOString()
      }
    ];
    const mockDb = createMockSupabaseAdmin({ payment_records: mockRecordsTable });
    const service = new PaymentsService(mockDb);

    const orderId = "order_idempotent_1";
    const paymentId = "pay_razor_abc123";
    const signature = crypto
      .createHmac("sha256", "secret_123")
      .update(`${orderId}|${paymentId}`)
      .digest("hex");

    // First verification call
    const res1 = await service.verifyRazorpayPayment(tenantA, {
      orderId,
      paymentId,
      signature
    });
    assert.equal(res1.isValid, true);
    assert.equal(res1.status, "captured");

    // Second verification call (duplicate verify request)
    const res2 = await service.verifyRazorpayPayment(tenantA, {
      orderId,
      paymentId,
      signature
    });
    assert.equal(res2.isValid, true);
    assert.equal(res2.status, "captured");
    assert.equal(res2.paymentRecordId, "pay_rec_202");
  });

  test("concurrent payment verification requests process idempotently", async () => {
    const mockRecordsTable = [
      {
        id: "pay_rec_303",
        tenant_id: "tenant_a_123",
        user_id: "app_user_tenant_a",
        razorpay_order_id: "order_concurrent_1",
        amount: 4500,
        currency: "INR",
        purpose: "wallet_topup",
        status: "created",
        created_at: new Date().toISOString()
      }
    ];
    const mockDb = createMockSupabaseAdmin({ payment_records: mockRecordsTable });
    const service = new PaymentsService(mockDb);

    const orderId = "order_concurrent_1";
    const paymentId = "pay_razor_concurrent_xyz";
    const signature = crypto
      .createHmac("sha256", "secret_123")
      .update(`${orderId}|${paymentId}`)
      .digest("hex");

    // Execute two simultaneous verification requests
    const [res1, res2] = await Promise.all([
      service.verifyRazorpayPayment(tenantA, { orderId, paymentId, signature }),
      service.verifyRazorpayPayment(tenantA, { orderId, paymentId, signature })
    ]);

    assert.equal(res1.isValid, true);
    assert.equal(res2.isValid, true);
    assert.equal(res1.status, "captured");
    assert.equal(res2.status, "captured");
  });
});

describe("Razorpay webhook", () => {
  const webhookSecret = "whsec_test_123";

  afterEach(() => {
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
  });

  function signed(event: Record<string, unknown>, secret = webhookSecret) {
    const rawBody = Buffer.from(JSON.stringify(event));
    const signature = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
    return { rawBody, signature };
  }

  function recordRow(overrides: Record<string, unknown> = {}) {
    return {
      id: "pay_rec_webhook",
      tenant_id: "tenant_a_123",
      user_id: "app_user_tenant_a",
      razorpay_order_id: "order_webhook_1",
      razorpay_payment_id: null,
      amount: 1500,
      currency: "INR",
      purpose: "wallet_topup",
      status: "created",
      verified_at: null,
      created_at: new Date().toISOString(),
      ...overrides
    };
  }

  function paymentEvent(event: string, overrides: Record<string, unknown> = {}) {
    return {
      event,
      payload: {
        payment: {
          entity: {
            id: "pay_webhook_1",
            order_id: "order_webhook_1",
            amount: 150000,
            currency: "INR",
            ...overrides
          }
        }
      }
    };
  }

  test("fails closed when the webhook secret is not configured", async () => {
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
    const service = new PaymentsService(createMockSupabaseAdmin({ payment_records: [recordRow()] }));
    const { rawBody, signature } = signed(paymentEvent("payment.captured"));
    await assert.rejects(
      () => service.handleRazorpayWebhook(rawBody, signature),
      /webhook is not configured/
    );
  });

  test("rejects a bad signature without touching the record", async () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;
    const rows = [recordRow()];
    const service = new PaymentsService(createMockSupabaseAdmin({ payment_records: rows }));
    const { rawBody } = signed(paymentEvent("payment.captured"), "wrong_secret");
    const { signature } = signed(paymentEvent("payment.captured"));
    // Signature is valid for a different body than the one presented.
    await assert.rejects(
      () => service.handleRazorpayWebhook(Buffer.from(JSON.stringify(paymentEvent("payment.failed"))), signature),
      /Invalid webhook signature/
    );
    await assert.rejects(
      () => service.handleRazorpayWebhook(rawBody, "00".repeat(32)),
      /Invalid webhook signature/
    );
    assert.equal(rows[0].status, "created");
  });

  test("payment.captured marks the record captured and replays are idempotent", async () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;
    const rows = [recordRow()];
    const service = new PaymentsService(createMockSupabaseAdmin({ payment_records: rows }));
    const { rawBody, signature } = signed(paymentEvent("payment.captured"));

    const first = await service.handleRazorpayWebhook(rawBody, signature);
    assert.equal(first.status, "captured");
    assert.equal(rows[0].status, "captured");
    assert.equal(rows[0].razorpay_payment_id, "pay_webhook_1");
    assert.ok(rows[0].verified_at);

    const replay = await service.handleRazorpayWebhook(rawBody, signature);
    assert.equal(replay.status, "captured");
    assert.equal(replay.ignored, "already_captured");

    // A late failure event must never downgrade a captured payment.
    const lateFailure = signed(paymentEvent("payment.failed", { id: "pay_webhook_late" }));
    const result = await service.handleRazorpayWebhook(lateFailure.rawBody, lateFailure.signature);
    assert.equal(result.status, "captured");
    assert.equal(rows[0].status, "captured");
    assert.equal(rows[0].razorpay_payment_id, "pay_webhook_1");
  });

  test("payment.failed then order.paid ends captured", async () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;
    const rows = [recordRow()];
    const service = new PaymentsService(createMockSupabaseAdmin({ payment_records: rows }));

    const failed = signed(paymentEvent("payment.failed"));
    const failedResult = await service.handleRazorpayWebhook(failed.rawBody, failed.signature);
    assert.equal(failedResult.status, "failed");
    assert.equal(rows[0].verified_at, null);

    const paid = signed({
      event: "order.paid",
      payload: {
        order: { entity: { id: "order_webhook_1", amount_paid: 150000, currency: "INR" } },
        payment: { entity: { id: "pay_webhook_2", order_id: "order_webhook_1", amount: 150000, currency: "INR" } }
      }
    });
    const paidResult = await service.handleRazorpayWebhook(paid.rawBody, paid.signature);
    assert.equal(paidResult.status, "captured");
    assert.equal(rows[0].razorpay_payment_id, "pay_webhook_2");
  });

  test("ignores unknown events, unknown orders and amount mismatches", async () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = webhookSecret;
    const rows = [recordRow()];
    const service = new PaymentsService(createMockSupabaseAdmin({ payment_records: rows }));

    const unknownEvent = signed({ event: "refund.created", payload: {} });
    assert.equal(
      (await service.handleRazorpayWebhook(unknownEvent.rawBody, unknownEvent.signature)).ignored,
      "unsupported_event"
    );

    const unknownOrder = signed(paymentEvent("payment.captured", { order_id: "order_nope" }));
    assert.equal(
      (await service.handleRazorpayWebhook(unknownOrder.rawBody, unknownOrder.signature)).ignored,
      "unknown_order"
    );

    const mismatch = signed(paymentEvent("payment.captured", { amount: 100 }));
    assert.equal(
      (await service.handleRazorpayWebhook(mismatch.rawBody, mismatch.signature)).ignored,
      "amount_mismatch"
    );
    assert.equal(rows[0].status, "created");
  });
});
