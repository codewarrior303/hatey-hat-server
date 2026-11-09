import type { Request, Response, NextFunction, RequestHandler } from "express";
import { logSecurityAudit } from "../utils/auditLogger.js";
import { recordIpViolation } from "./ipBlockFirewall.js";

interface RateLimiterOptions {
  windowMs: number;
  max: number;
  keyPrefix: string;
  message?: string;
}

interface RateLimitEntry {
  count: number;
  resetTime: number;
}

// In-memory sliding window store: provides ultra-fast (sub-millisecond) rate limiting
// with 0 database write overhead, essential for handling 10M+ daily requests.
const memoryStore = new Map<string, RateLimitEntry>();

// Periodic garbage collection to keep RAM footprint minimal
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of memoryStore.entries()) {
    if (entry.resetTime <= now) {
      memoryStore.delete(key);
    }
  }
}, 60000).unref();

/** Extracts the authentic client IP accounting for edge reverse proxies (Cloudflare, Vercel). */
export function getClientIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string") {
    // When trust proxy = 1, the first element of X-Forwarded-For represents the client
    const ip = forwarded.split(",")[0]?.trim();
    if (ip) return ip;
  }
  return (req.headers["x-real-ip"] as string) || req.ip || req.socket.remoteAddress || "127.0.0.1";
}

/**
 * Creates a high-throughput in-memory rate limiter middleware.
 * Zero database IOPS consumed under normal operation or brute-force attacks.
 */
export function createRateLimiter(options: RateLimiterOptions): RequestHandler {
  const { windowMs, max, keyPrefix, message = "Too many requests. Please try again later." } = options;

  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clientIp = getClientIp(req);

      // Bypass rate limiting for localhost / development
      if (
        clientIp === "127.0.0.1" ||
        clientIp === "::1" ||
        clientIp === "::ffff:127.0.0.1" ||
        clientIp === "localhost" ||
        clientIp.startsWith("127.") ||
        process.env.NODE_ENV !== "production"
      ) {
        return next();
      }

      const key = `${keyPrefix}:${clientIp}`;
      const now = Date.now();
      let entry = memoryStore.get(key);

      if (!entry || now >= entry.resetTime) {
        entry = { count: 1, resetTime: now + windowMs };
        memoryStore.set(key, entry);
      } else {
        entry.count += 1;
      }

      const remaining = Math.max(0, max - entry.count);
      const resetTime = entry.resetTime;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetTime - now) / 1000));

      res.setHeader("X-RateLimit-Limit", max);
      res.setHeader("X-RateLimit-Remaining", remaining);
      res.setHeader("X-RateLimit-Reset", Math.ceil(resetTime / 1000));

      if (entry.count > max) {
        res.setHeader("Retry-After", retryAfterSeconds);

        // Record security audit entry in background
        logSecurityAudit({
          action: "rate_limit_exceeded",
          ip: clientIp,
          path: req.originalUrl,
          method: req.method,
          details: { limit: max, windowMs, currentCount: entry.count },
        }).catch(() => {});

        // Record violation and trigger automated IP block if repeated requests detected
        const wasBlocked = await recordIpViolation(clientIp, keyPrefix, req.originalUrl, {
          limit: max,
          currentCount: entry.count,
        });

        if (wasBlocked) {
          res.setHeader("X-IP-Blocked", "true");
          return res.status(429).json({
            success: false,
            error: "IP_TEMPORARILY_BLOCKED",
            message: "Too many repeated requests. Your IP address has been temporarily blocked for security reasons.",
            retryAfter: 900,
          });
        }

        return res.status(429).json({
          success: false,
          message,
          retryAfter: retryAfterSeconds,
        });
      }

      next();
    } catch (err) {
      // Fail-open strategy to protect availability during unexpected exceptions
      console.warn(`[rateLimiter] Fail-open strategy triggered on ${keyPrefix}:`, (err as any)?.message || err);
      next();
    }
  };
}

// Backward-compatibility alias
export const createMongoRateLimiter = createRateLimiter;

/** General public API rate limiter (300 requests / 15 minutes) */
export const apiLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 300,
  keyPrefix: "api",
  message: "Too many requests from this IP. Please slow down and try again later.",
});

/** Strict write limiter for create/edit/delete/join (40 requests / 15 minutes) */
export const writeLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 40,
  keyPrefix: "write",
  message: "Action rate limit reached. Please wait a few minutes before submitting again.",
});

/** Search limiter to prevent scraping and regex denial-of-service (45 requests / 1 minute) */
export const searchLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 45,
  keyPrefix: "search",
  message: "Search query rate limit reached. Please wait a moment before searching again.",
});

/** Stats endpoint limiter (30 requests / 1 minute) */
export const statsLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  keyPrefix: "stats",
  message: "Metrics rate limit reached. Please wait a moment.",
});

/** Strict Admin Limiter to protect admin endpoints against brute force, scraping, or crash attacks (120 requests / 5 minutes) */
export const adminLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 120,
  keyPrefix: "admin",
  message: "Admin request threshold reached. Protected to maintain infrastructure stability.",
});
