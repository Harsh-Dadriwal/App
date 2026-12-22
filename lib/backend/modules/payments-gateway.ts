import { createPaymentsGateway } from "@mahalaxmi/core/gateway/payments-gateway";
import { backendRequest } from "@/lib/backend/http";

// Authenticated Nest API only (/api/v1/payments/razorpay/*); there is no
// Next.js payment route, so Razorpay secrets never reach the web app.
const paymentsGateway = createPaymentsGateway({ backendRequest });

export const createRazorpayOrder = paymentsGateway.createRazorpayOrder;
export const verifyRazorpayPayment = paymentsGateway.verifyRazorpayPayment;
