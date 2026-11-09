import type { Request, Response, NextFunction, RequestHandler } from "express";
import { getDb } from "../db/client.js";
import { logSecurityAudit } from "../utils/auditLogger.js";
import { getClientIp } from "./rateLimiter.js";

// Ultra-fast in-memory cache for blocked IPs to reject malicious traffic in 0ms without hitting MongoDB
const blockedIpsMemoryCache = new Map<string, number>();

// Violation tracker (IP -> { count: number, firstViolationTime: number })
const ipViolations = new Map<string, { count: number; firstViolationTime: number }>();

const VIOLATION_WINDOW_MS = 10 * 60 * 1000; // 10 minutes sliding violation window
const DEFAULT_BLOCK_MINUTES = 15; // 15 minutes temporary IP block

/**
 * Loopback / local development and administrator IPs are whitelisted and never blocked.
 */
export function isWhitelistedIp(ip: string): boolean {
  return (
    ip === "127.0.0.1" ||
    ip === "::1" ||
    ip === "::ffff:127.0.0.1" ||
    ip === "localhost" ||
    ip.startsWith("127.") ||
    process.env.NODE_ENV !== "production"
  );
}

// Auto-clean any accidental loopback blocks from DB
getDb()
  .then((db) => {
    db.collection("blocked_ips")
      .deleteMany({
        $or: [
          { _id: { $in: ["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"] as any } },
          { ip: { $in: ["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"] } },
        ],
      })
      .catch(() => {});
  })
  .catch(() => {});

// High-speed synchronized cache: holds active blocked IPs in RAM to avoid 10M+ daily DB queries
let hasInitialSync = false;
async function syncBlockedIpsFromDb() {
  try {
    const db = await getDb();
    const activeBlocks = await db
      .collection("blocked_ips")
      .find({ expiresAt: { $gt: new Date() } })
      .toArray();
    const now = Date.now();
    for (const doc of activeBlocks) {
      if (doc._id && doc.expiresAt) {
        const exp = new Date(doc.expiresAt).getTime();
        if (exp > now) {
          blockedIpsMemoryCache.set(String(doc._id), exp);
        }
      }
    }
    hasInitialSync = true;
  } catch {}
}

// Background sync every 30 seconds
syncBlockedIpsFromDb();
setInterval(syncBlockedIpsFromDb, 30000).unref();

/**
 * Checks whether an IP address is currently blocked.
 * Performs dual-layer check: in-memory fast cache first, avoiding DB reads for non-blocked users.
 */
export async function isIpBlocked(
  ip: string
): Promise<{ blocked: boolean; expiresAt?: Date; remainingSeconds?: number }> {
  // Whitelisted IPs are never blocked
  if (isWhitelistedIp(ip)) {
    return { blocked: false };
  }

  const now = Date.now();

  // 1. Layer 1: In-memory cache (instant 0ms lookup)
  const cachedExpiry = blockedIpsMemoryCache.get(ip);
  if (cachedExpiry) {
    if (cachedExpiry > now) {
      const remainingSeconds = Math.max(1, Math.ceil((cachedExpiry - now) / 1000));
      return { blocked: true, expiresAt: new Date(cachedExpiry), remainingSeconds };
    }
    // Expired in cache, remove
    blockedIpsMemoryCache.delete(ip);
  }

  // Fast path: if sync is active, unblocked IPs exit immediately with 0 DB reads
  if (hasInitialSync) {
    return { blocked: false };
  }

  // 2. Layer 2: MongoDB check (fallback during cold-start before initial sync completes)
  try {
    const db = await getDb();
    const doc = await db.collection("blocked_ips").findOne({ _id: ip as any });
    if (doc?.expiresAt) {
      const dbExpiry = new Date(doc.expiresAt).getTime();
      if (dbExpiry > now) {
        blockedIpsMemoryCache.set(ip, dbExpiry);
        const remainingSeconds = Math.max(1, Math.ceil((dbExpiry - now) / 1000));
        return { blocked: true, expiresAt: new Date(dbExpiry), remainingSeconds };
      }
    }
  } catch (err) {
    // Non-fatal warning if DB check fails during transient network hiccups
    console.warn(`[ipBlockFirewall] DB check warning for ${ip}:`, (err as any)?.message || err);
  }

  return { blocked: false };
}

/**
 * Manually or automatically blocks an IP address for a given duration.
 */
export async function blockIp(
  ip: string,
  durationMinutes = DEFAULT_BLOCK_MINUTES,
  reason = "Too many requests. Automated security block.",
  details?: Record<string, unknown>
): Promise<void> {
  if (isWhitelistedIp(ip)) {
    return;
  }
  const now = Date.now();
  const expiresAtMs = now + durationMinutes * 60 * 1000;
  const expiresAt = new Date(expiresAtMs);

  // Store in Layer 1 in-memory cache
  blockedIpsMemoryCache.set(ip, expiresAtMs);

  // Store in Layer 2 MongoDB collection with TTL
  try {
    const db = await getDb();
    await db.collection("blocked_ips").updateOne(
      { _id: ip as any },
      {
        $set: {
          ip,
          reason,
          blockedAt: new Date(now),
          expiresAt,
          details: details || null,
        },
        $inc: { blockCount: 1 },
      },
      { upsert: true }
    );
  } catch (err) {
    console.warn(`[ipBlockFirewall] Failed to persist IP block to DB for ${ip}:`, (err as any)?.message || err);
  }

  // Record critical security audit trail
  await logSecurityAudit({
    action: "ip_blocked",
    ip,
    details: {
      reason,
      durationMinutes,
      expiresAt: expiresAt.toISOString(),
      ...(details || {}),
    },
  }).catch(() => {});

  console.warn(`[SECURITY FIREWALL] Blocked IP ${ip} for ${durationMinutes}m. Reason: ${reason}`);
}

/**
 * Records a rate limit or security violation for an IP.
 * Automatically blocks the IP if violation thresholds are breached.
 */
export async function recordIpViolation(
  ip: string,
  category: string,
  path?: string,
  details?: Record<string, unknown>
): Promise<boolean> {
  if (isWhitelistedIp(ip)) {
    return false;
  }
  const now = Date.now();
  const record = ipViolations.get(ip);

  let currentCount = 1;
  if (record && now - record.firstViolationTime < VIOLATION_WINDOW_MS) {
    currentCount = record.count + 1;
    ipViolations.set(ip, { count: currentCount, firstViolationTime: record.firstViolationTime });
  } else {
    ipViolations.set(ip, { count: 1, firstViolationTime: now });
  }

  // Threshold rules:
  // - Admin endpoints: 2 violations within 10 minutes = instant 15-minute block
  // - Write/Auth endpoints: 3 violations within 10 minutes = instant 15-minute block
  // - General API: 4 violations within 10 minutes = instant 15-minute block
  const threshold = category === "admin" ? 2 : category === "write" ? 3 : 4;

  if (currentCount >= threshold) {
    await blockIp(
      ip,
      DEFAULT_BLOCK_MINUTES,
      `Exceeded ${category} threshold (${currentCount}/${threshold} violations). IP temporarily blocked.`,
      { path, category, violationCount: currentCount, ...(details || {}) }
    );
    return true;
  }

  return false;
}

/**
 * Express Middleware: Drops blocked IPs with HTTP 429 Too Many Requests before processing any route.
 */
export const ipBlockGuard: RequestHandler = async (req: Request, res: Response, next: NextFunction) => {
  const clientIp = getClientIp(req);

  if (isWhitelistedIp(clientIp)) {
    return next();
  }

  const status = await isIpBlocked(clientIp);
  if (status.blocked) {
    const retryAfter = status.remainingSeconds || 900;
    res.setHeader("Retry-After", retryAfter);
    res.setHeader("X-IP-Blocked", "true");

    // Log the rejected attempt occasionally
    logSecurityAudit({
      action: "ip_blocked_rejected",
      ip: clientIp,
      path: req.originalUrl,
      method: req.method,
      details: { remainingSeconds: retryAfter },
    }).catch(() => {});

    return res.status(429).json({
      success: false,
      error: "IP_TEMPORARILY_BLOCKED",
      message: "Too many requests from this IP address. Access has been temporarily blocked for security reasons.",
      retryAfter,
      blockedUntil: status.expiresAt?.toISOString(),
    });
  }

  next();
};
