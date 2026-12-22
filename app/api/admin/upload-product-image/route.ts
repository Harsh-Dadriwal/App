import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { getS3BucketName, getS3Client, getS3PublicBaseUrl } from "@/lib/s3";
import { requireShopAdmin } from "@/lib/server-auth";

const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

// The stored extension and Content-Type come only from this allowlist, never from the
// client-supplied filename, and the file's magic bytes must match the claimed type.
// That stops e.g. an HTML/SVG payload uploaded as "photo.jpg" (or with no MIME type)
// being stored and later served as active content from our own origin.
const ALLOWED_IMAGE_TYPES: Record<string, { extension: string; matchesMagicBytes: (bytes: Buffer) => boolean }> = {
  "image/jpeg": {
    extension: "jpg",
    matchesMagicBytes: (bytes) => bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  },
  "image/png": {
    extension: "png",
    matchesMagicBytes: (bytes) =>
      bytes.length >= 8 &&
      bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  },
  "image/webp": {
    extension: "webp",
    matchesMagicBytes: (bytes) =>
      bytes.length >= 12 &&
      bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
      bytes.subarray(8, 12).toString("ascii") === "WEBP"
  },
  "image/heic": {
    extension: "heic",
    // ISO-BMFF: a "ftyp" box at offset 4 whose major brand is a HEIC/HEIF brand.
    matchesMagicBytes: (bytes) =>
      bytes.length >= 12 &&
      bytes.subarray(4, 8).toString("ascii") === "ftyp" &&
      ["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1"].includes(
        bytes.subarray(8, 12).toString("ascii")
      )
  }
};

function sanitizeSegment(value: string) {
  return value.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
}

export async function POST(request: NextRequest) {
  const denied = await requireShopAdmin(request);
  if (denied) return denied;

  try {
    const formData = await request.formData();
    const file = formData.get("file");
    const productId = String(formData.get("productId") ?? "");
    const productSku = String(formData.get("productSku") ?? "");

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Image file is required." }, { status: 400 });
    }

    // An empty/missing MIME type is rejected too: it used to slip past this check and
    // be stored as application/octet-stream under a filename-derived extension.
    const imageType = ALLOWED_IMAGE_TYPES[file.type];
    if (!imageType) {
      return NextResponse.json(
        { error: "Invalid product image type. Only JPEG, PNG, WebP, and HEIC images are allowed." },
        { status: 400 }
      );
    }

    if (file.size > MAX_FILE_SIZE_BYTES) {
      return NextResponse.json({ error: "Product image exceeds the 10 MB size limit." }, { status: 400 });
    }

    if (!productId && !productSku) {
      return NextResponse.json(
        { error: "Product reference is required for upload." },
        { status: 400 }
      );
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    if (!imageType.matchesMagicBytes(bytes)) {
      return NextResponse.json(
        { error: "Invalid product image type. Only JPEG, PNG, WebP, and HEIC images are allowed." },
        { status: 400 }
      );
    }

    const objectKey = [
      "products",
      sanitizeSegment(productId || productSku || "catalog"),
      `${Date.now()}-${randomUUID()}.${imageType.extension}`
    ].join("/");

    const s3Client = getS3Client();

    await s3Client.send(
      new PutObjectCommand({
        Bucket: getS3BucketName(),
        Key: objectKey,
        Body: bytes,
        ContentType: file.type,
        CacheControl: "public, max-age=31536000, immutable"
      })
    );

    return NextResponse.json({
      url: `${getS3PublicBaseUrl()}/${objectKey}`
    });
  } catch (error: any) {
    console.error("Product image upload error:", error);
    return NextResponse.json(
      { error: error?.message ?? "Failed to upload product image." },
      { status: 500 }
    );
  }
}
