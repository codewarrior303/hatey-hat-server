import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../db/client.js";
import { verifyJwt } from "../middleware/verifyJwt.js";
import { writeLimiter } from "../middleware/rateLimiter.js";
import { ApiError } from "../utils/ApiError.js";

const router = Router();

interface StoredImageDoc {
  _id?: ObjectId;
  contentType: string;
  data: Buffer;
  size: number;
  uploadedBy?: string;
  name?: string;
  createdAt: Date;
}

/**
 * POST /api/upload/image
 * Uploads an image from device and stores binary in MongoDB.
 * Returns public URL to retrieve the image.
 */
router.post("/image", writeLimiter, verifyJwt, async (req, res) => {
  const { image, contentType = "image/jpeg", name } = req.body || {};

  if (!image || typeof image !== "string") {
    throw ApiError.badRequest("Invalid or missing image payload.");
  }

  // Strip data URL prefix if present (e.g. data:image/png;base64,...)
  const base64Data = image.replace(/^data:image\/[a-zA-Z+]+;base64,/, "");
  const buffer = Buffer.from(base64Data, "base64");

  if (buffer.length === 0) {
    throw ApiError.badRequest("Uploaded image is empty.");
  }

  if (buffer.length > 8 * 1024 * 1024) {
    throw ApiError.badRequest("Image file exceeds the 8MB size limit.");
  }

  const db = await getDb();
  const result = await db.collection<StoredImageDoc>("uploaded_images").insertOne({
    contentType: String(contentType).slice(0, 50),
    data: buffer,
    size: buffer.length,
    uploadedBy: req.user?.email,
    name: typeof name === "string" ? name.slice(0, 100) : undefined,
    createdAt: new Date(),
  });

  const protocol =
    req.protocol === "https" || req.headers["x-forwarded-proto"] === "https"
      ? "https"
      : "http";
  const host = req.get("host");
  const imageUrl = `${protocol}://${host}/api/upload/image/${result.insertedId}`;

  res.status(201).json({
    success: true,
    message: "Image uploaded successfully",
    data: {
      url: imageUrl,
      id: result.insertedId.toString(),
    },
  });
});

/**
 * GET /api/upload/image/:id
 * Streams the stored image directly with caching headers.
 */
router.get("/image/:id", async (req, res) => {
  const rawId = req.params.id;
  let objectId: ObjectId;

  try {
    objectId = new ObjectId(rawId);
  } catch {
    throw ApiError.badRequest("Invalid image ID.");
  }

  const db = await getDb();
  const doc = await db
    .collection<StoredImageDoc>("uploaded_images")
    .findOne({ _id: objectId });

  if (!doc) {
    throw ApiError.notFound("Image not found.");
  }

  let buffer: Buffer;
  if (Buffer.isBuffer(doc.data)) {
    buffer = doc.data;
  } else if ((doc.data as any)?.buffer) {
    buffer = Buffer.from((doc.data as any).buffer);
  } else {
    buffer = Buffer.from(doc.data as any);
  }

  res.setHeader("Content-Type", doc.contentType || "image/jpeg");
  res.setHeader("Content-Length", buffer.length);
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.end(buffer);
});

export default router;
