import { Router } from "express";
import { getDb } from "../db/client.js";
import { verifyJwt, optionalVerifyJwt } from "../middleware/verifyJwt.js";
import { invalidateAdminMetricsCache } from "./admin.routes.js";
import { logSecurityAudit } from "../utils/auditLogger.js";

const router = Router();

/**
 * GET /api/subscribers/status
 * Check if a user/email is subscribed to the newsletter.
 * Supports authenticated user (Bearer JWT) OR explicit query `?email=...`.
 * Guaranteed to return 200 with `{ isSubscribed: boolean }` and never throw 401 on status checks.
 */
router.get("/status", optionalVerifyJwt, async (req, res, next) => {
  try {
    const rawEmail =
      req.user?.email ||
      (typeof req.query.email === "string" ? req.query.email : "");
    const userEmail = rawEmail.toLowerCase().trim();

    if (!userEmail) {
      return res.status(200).json({
        success: true,
        data: {
          isSubscribed: false,
          email: null,
        },
        isSubscribed: false,
        email: null,
      });
    }

    const db = await getDb();
    const collection = db.collection("subscribers");

    const existing = await collection.findOne({ email: userEmail });
    const isSubscribed = Boolean(existing && existing.status !== "unsubscribed");
    return res.status(200).json({
      success: true,
      data: {
        isSubscribed,
        email: userEmail,
      },
      isSubscribed,
      email: userEmail,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/subscribers
 * Subscribe the currently authenticated user (or provided email) to the community newsletter.
 */
router.post("/", optionalVerifyJwt, async (req, res, next) => {
  try {
    const rawEmail =
      req.user?.email ||
      (typeof req.body?.email === "string" ? req.body.email : "");
    const userEmail = rawEmail.toLowerCase().trim();

    if (!userEmail || !/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(userEmail)) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid email address with a domain (e.g. name@example.com).",
      });
    }

    const db = await getDb();
    const collection = db.collection("subscribers");

    const existing = await collection.findOne({ email: userEmail });
    if (existing && existing.status !== "unsubscribed") {
      return res.status(200).json({
        success: true,
        message: "You are already subscribed to community updates!",
        data: { email: userEmail, isSubscribed: true },
        isSubscribed: true,
        email: userEmail,
      });
    }

    const isReSubscribing = Boolean(existing && existing.status === "unsubscribed");

    const updateDoc = {
      email: userEmail,
      userId: req.user?.id || existing?.userId || null,
      userName: req.user?.name || existing?.userName || userEmail.split("@")[0],
      status: "subscribed",
      subscribedAt: existing?.subscribedAt || new Date(),
      unsubscribedAt: null,
      ip: req.ip || null,
      userAgent: (req.headers["user-agent"] as string) || null,
    };

    await collection.updateOne(
      { email: userEmail },
      { $set: updateDoc },
      { upsert: true }
    );

    invalidateAdminMetricsCache();

    logSecurityAudit({
      action: "subscriber_added",
      ip: req.ip || "unknown",
      userId: req.user?.id || null,
      userEmail: userEmail,
      path: "/api/subscribers",
      method: "POST",
      details: {
        isRegisteredUser: Boolean(req.user),
        isReSubscribing,
        subscriberName: updateDoc.userName,
      },
    }).catch(() => {});

    return res.status(201).json({
      success: true,
      message: isReSubscribing
        ? "Welcome back! You have successfully re-subscribed to community updates."
        : "Thank you for subscribing to community updates!",
      data: { email: userEmail, isSubscribed: true },
      isSubscribed: true,
      email: userEmail,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/subscribers/unsubscribe
 * Unsubscribe the authenticated user (or provided email) from the community newsletter.
 */
router.post("/unsubscribe", optionalVerifyJwt, async (req, res, next) => {
  try {
    const rawEmail =
      req.user?.email ||
      (typeof req.body?.email === "string" ? req.body.email : "");
    const userEmail = rawEmail.toLowerCase().trim();

    if (!userEmail) {
      return res.status(400).json({
        success: false,
        message: "Email address is required to unsubscribe.",
      });
    }

    const db = await getDb();
    const collection = db.collection("subscribers");

    await collection.updateOne(
      { email: userEmail },
      {
        $set: {
          status: "unsubscribed",
          unsubscribedAt: new Date(),
        },
        $setOnInsert: {
          email: userEmail,
          subscribedAt: new Date(),
        },
      },
      { upsert: true }
    );

    invalidateAdminMetricsCache();

    logSecurityAudit({
      action: "subscriber_unsubscribed",
      ip: req.ip || "unknown",
      userId: req.user?.id || null,
      userEmail: userEmail,
      path: "/api/subscribers/unsubscribe",
      method: "POST",
      details: {
        isRegisteredUser: Boolean(req.user),
      },
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: "You have been unsubscribed from community updates.",
      data: { email: userEmail, isSubscribed: false },
      isSubscribed: false,
      email: userEmail,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/subscribers
 * Also allows DELETE for RESTful unsubscribing.
 */
router.delete("/", optionalVerifyJwt, async (req, res, next) => {
  try {
    const rawEmail =
      req.user?.email ||
      (typeof req.body?.email === "string" ? req.body.email : "");
    const userEmail = rawEmail.toLowerCase().trim();

    if (!userEmail) {
      return res.status(400).json({
        success: false,
        message: "Email address is required to unsubscribe.",
      });
    }

    const db = await getDb();
    const collection = db.collection("subscribers");

    await collection.updateOne(
      { email: userEmail },
      {
        $set: {
          status: "unsubscribed",
          unsubscribedAt: new Date(),
        },
        $setOnInsert: {
          email: userEmail,
          subscribedAt: new Date(),
        },
      },
      { upsert: true }
    );

    invalidateAdminMetricsCache();

    logSecurityAudit({
      action: "subscriber_unsubscribed",
      ip: req.ip || "unknown",
      userId: req.user?.id || null,
      userEmail: userEmail,
      path: "/api/subscribers/unsubscribe",
      method: "POST",
      details: {
        isRegisteredUser: Boolean(req.user),
      },
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: "You have been unsubscribed from community updates.",
      data: { email: userEmail, isSubscribed: false },
      isSubscribed: false,
      email: userEmail,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
