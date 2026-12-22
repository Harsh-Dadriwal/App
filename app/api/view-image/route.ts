import { NextRequest, NextResponse } from "next/server";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getS3Client, getS3BucketName } from "@/lib/s3";

// The bucket also holds customers' private photos. Those are only ever shown through short
// signed links from the API, never through this public image proxy.
const PRIVATE_PREFIXES = ["quotations/", "project-media/", "uploads/"];

// Only inert raster image types are ever served from our origin. Anything else stored
// in the bucket (SVG/HTML would be active content; a wrong or missing Content-Type
// could be sniffed as such) gets the same 404 as a missing/private object, rather
// than being proxied through with a client-influenced type.
const ALLOWED_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/gif",
  "image/avif"
]);

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const key = searchParams.get("key");

    if (!key || key.includes("..") || key.includes("\0")) {
      return NextResponse.json({ error: "Invalid or missing image key." }, { status: 400 });
    }

    const normalized = key.replace(/^\/+/, "").toLowerCase();
    if (PRIVATE_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
      return NextResponse.json({ error: "Image not found." }, { status: 404 });
    }

    const s3Client = getS3Client();
    const bucketName = getS3BucketName();

    let response;

    try {
      const command = new GetObjectCommand({
        Bucket: bucketName,
        Key: key,
      });
      response = await s3Client.send(command);
    } catch (err: any) {
      if (err.name === "NoSuchKey") {
        return NextResponse.json({ error: "Image not found." }, { status: 404 });
      }
      throw err;
    }

    if (!response.Body) {
      return NextResponse.json({ error: "Image body empty." }, { status: 404 });
    }

    const contentType = (response.ContentType || "").split(";")[0].trim().toLowerCase();
    if (!ALLOWED_CONTENT_TYPES.has(contentType)) {
      return NextResponse.json({ error: "Image not found." }, { status: 404 });
    }

    const bytes = await response.Body.transformToByteArray();

    return new NextResponse(bytes, {
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": "inline",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  } catch (error: any) {
    console.error("View image error:", error);
    return NextResponse.json({ error: error.message || "Failed to load image." }, { status: 500 });
  }
}
