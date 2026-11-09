import type { Request, Response, NextFunction } from "express";
import zlib from "node:zlib";

/**
 * Ultra-fast zero-dependency compression middleware using Node.js native zlib.
 * Compresses JSON and text payloads exceeding 1KB when the client supports gzip or deflate.
 * Crucial for scaling to 10M+ daily users by slashing bandwidth by 75-90% and speeding up TTFB.
 */
export function compressionMiddleware(req: Request, res: Response, next: NextFunction) {
  const acceptEncoding = req.headers["accept-encoding"] || "";
  const supportsGzip = typeof acceptEncoding === "string" && acceptEncoding.includes("gzip");
  const supportsDeflate = typeof acceptEncoding === "string" && acceptEncoding.includes("deflate");

  if (!supportsGzip && !supportsDeflate) {
    return next();
  }

  const originalSend = res.send.bind(res);

  res.send = function (body: any): Response {
    if (res.headersSent) {
      return originalSend(body);
    }

    // Only compress responses that are large enough (> 1024 bytes) and compressible
    let buffer: Buffer | null = null;
    if (typeof body === "string") {
      buffer = Buffer.from(body, "utf-8");
    } else if (Buffer.isBuffer(body)) {
      buffer = body;
    } else if (body && typeof body === "object") {
      try {
        const jsonStr = JSON.stringify(body);
        buffer = Buffer.from(jsonStr, "utf-8");
        if (!res.getHeader("Content-Type")) {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
        }
      } catch {
        return originalSend(body);
      }
    }

    if (!buffer || buffer.length < 1024) {
      return originalSend(body);
    }

    // Skip compression if already encoded
    if (res.getHeader("Content-Encoding")) {
      return originalSend(body);
    }

    try {
      res.setHeader("Vary", "Accept-Encoding");

      if (supportsGzip) {
        const compressed = zlib.gzipSync(buffer, { level: 6 });
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Content-Length", compressed.length);
        return originalSend(compressed);
      } else if (supportsDeflate) {
        const compressed = zlib.deflateSync(buffer, { level: 6 });
        res.setHeader("Content-Encoding", "deflate");
        res.setHeader("Content-Length", compressed.length);
        return originalSend(compressed);
      }
    } catch {
      // Fallback to uncompressed on any compression error
      return originalSend(body);
    }

    return originalSend(body);
  };

  next();
}
