import type { NextConfig } from "next";

// Baseline security headers for every route. No Content-Security-Policy yet: the app
// loads inline scripts/styles plus Supabase, R2 and Razorpay origins, so a CSP needs a
// nonce setup and a report-only rollout first rather than a guessed allowlist that
// could break checkout or sign-in in production.
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Nothing in the app frames these pages (no <iframe> usage); SAMEORIGIN blocks
  // clickjacking by other sites while leaving same-origin embedding possible.
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // The web app uses none of these; payment is left at its default so a future
  // web Razorpay checkout is not broken.
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), usb=(), bluetooth=()"
  }
];

const nextConfig: NextConfig = {
  // Lets a production build run beside `next dev` without overwriting its cache.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  reactStrictMode: true,
  compress: true,
  transpilePackages: ["@mahalaxmi/core"],
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  }
};

export default nextConfig;
