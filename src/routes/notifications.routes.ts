import { Router } from "express";
import { ObjectId } from "mongodb";
import { verifyJwt } from "../middleware/verifyJwt.js";
import { getDb } from "../db/client.js";
import type { NotificationDoc } from "../types/models.js";
import { checkAndCreateEventReminders } from "../services/notificationService.js";
import { toObjectId } from "../utils/helpers.js";
import { ApiError } from "../utils/ApiError.js";

const router = Router();

/**
 * GET /api/notifications – retrieve current user's notifications.
 * Automatically checks and populates 24h, 12h, and 1h reminders for active joined events.
 */
router.get("/", verifyJwt, async (req, res, next) => {
  try {
    const userEmail = req.user!.email.toLowerCase().trim();
    const userEmailRegex = new RegExp(`^${userEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");

    // Trigger milestone reminder check for user's joined events
    await checkAndCreateEventReminders(userEmail);

    const db = await getDb();
    const notifsColl = db.collection<NotificationDoc>("notifications");

    const [notifications, unreadCount] = await Promise.all([
      notifsColl
        .find({ userEmail: { $regex: userEmailRegex } })
        .sort({ createdAt: -1 })
        .limit(50)
        .toArray(),
      notifsColl.countDocuments({ userEmail: { $regex: userEmailRegex }, isRead: false }),
    ]);

    res.json({
      success: true,
      data: {
        notifications,
        unreadCount,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/notifications/read-all – mark all notifications as read for current user
 */
router.patch("/read-all", verifyJwt, async (req, res, next) => {
  try {
    const userEmail = req.user!.email.toLowerCase().trim();
    const userEmailRegex = new RegExp(`^${userEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
    const db = await getDb();
    const notifsColl = db.collection<NotificationDoc>("notifications");

    await notifsColl.updateMany(
      { userEmail: { $regex: userEmailRegex }, isRead: false },
      { $set: { isRead: true } }
    );

    res.json({ success: true, message: "All notifications marked as read" });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/notifications/:id/read – mark a single notification as read
 */
router.patch("/:id/read", verifyJwt, async (req, res, next) => {
  try {
    const userEmail = req.user!.email.toLowerCase().trim();
    const userEmailRegex = new RegExp(`^${userEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
    const notifId = toObjectId(req.params.id, "notification id");

    const db = await getDb();
    const notifsColl = db.collection<NotificationDoc>("notifications");

    const result = await notifsColl.updateOne(
      { _id: notifId, userEmail: { $regex: userEmailRegex } },
      { $set: { isRead: true } }
    );

    if (result.matchedCount === 0) {
      throw ApiError.notFound("Notification not found");
    }

    res.json({ success: true, message: "Notification marked as read" });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/notifications – delete/clear all notifications for current user
 */
router.delete("/", verifyJwt, async (req, res, next) => {
  try {
    const userEmail = req.user!.email.toLowerCase().trim();
    const userEmailRegex = new RegExp(`^${userEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");

    const db = await getDb();
    const notifsColl = db.collection<NotificationDoc>("notifications");

    const result = await notifsColl.deleteMany({
      userEmail: { $regex: userEmailRegex },
    });

    res.json({
      success: true,
      message: "All notifications deleted",
      deletedCount: result.deletedCount,
    });
  } catch (err) {
    next(err);
  }
});

router.delete("/all", verifyJwt, async (req, res, next) => {
  try {
    const userEmail = req.user!.email.toLowerCase().trim();
    const userEmailRegex = new RegExp(`^${userEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");

    const db = await getDb();
    const notifsColl = db.collection<NotificationDoc>("notifications");

    const result = await notifsColl.deleteMany({
      userEmail: { $regex: userEmailRegex },
    });

    res.json({
      success: true,
      message: "All notifications deleted",
      deletedCount: result.deletedCount,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/notifications/:id – delete/dismiss a single notification
 */
router.delete("/:id", verifyJwt, async (req, res, next) => {
  try {
    const userEmail = req.user!.email.toLowerCase().trim();
    const userEmailRegex = new RegExp(`^${userEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
    const notifId = toObjectId(req.params.id, "notification id");

    const db = await getDb();
    const notifsColl = db.collection<NotificationDoc>("notifications");

    const result = await notifsColl.deleteOne({
      _id: notifId,
      userEmail: { $regex: userEmailRegex },
    });

    if (result.deletedCount === 0) {
      throw ApiError.notFound("Notification not found");
    }

    res.json({ success: true, message: "Notification deleted" });
  } catch (err) {
    next(err);
  }
});

export default router;
