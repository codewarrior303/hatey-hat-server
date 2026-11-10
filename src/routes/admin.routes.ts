import { Router } from "express";
import { getDb } from "../db/client.js";
import { verifyJwt } from "../middleware/verifyJwt.js";
import { adminLimiter, getClientIp } from "../middleware/rateLimiter.js";
import { logSecurityAudit } from "../utils/auditLogger.js";
import { ApiError } from "../utils/ApiError.js";
import { toObjectId } from "../utils/helpers.js";
import {
  createCancellationNotifications,
  createAppealDecisionNotification,
  createUnbanNotification,
} from "../services/notificationService.js";
import type { EventDoc, JoinDoc } from "../types/models.js";
import { invalidatePublicStatsCache } from "./events.routes.js";
import {
  getAllOrganizerAppeals,
  approveOrganizerAppeal,
  rejectOrganizerAppeal,
  unbanOrganizer,
} from "../services/organizerStrike.service.js";
import { performDatabaseBackup, getBackupStatus } from "../services/backupScheduler.js";

export const ADMIN_EMAIL = "abirahnafshahriar@gmail.com";

const router = Router();

// Apply strict rate limiting to protect all administrative operations
router.use(adminLimiter);

// In-memory circuit-level deduplication cache to protect MongoDB from crashing
let cachedAdminMetrics: any = null;
let lastMetricsFetchTime = 0;
const METRICS_CACHE_TTL_MS = 3500; // 3.5 seconds TTL for rapid background polling

export function invalidateAdminMetricsCache() {
  cachedAdminMetrics = null;
  lastMetricsFetchTime = 0;
}

// Middleware strictly verifying the authenticated user is the designated admin
async function requireAdmin(req: any, _res: any, next: any) {
  const email = req.user?.email?.toLowerCase().trim();
  if (!email || email !== ADMIN_EMAIL.toLowerCase()) {
    const clientIp = getClientIp(req);
    await logSecurityAudit({
      action: "forbidden_access_attempt",
      ip: clientIp,
      userId: req.user?.id,
      userEmail: email || "unknown",
      path: req.originalUrl,
      method: req.method,
      details: { attemptedRole: "admin", targetEndpoint: req.originalUrl },
    }).catch(() => {});

    throw ApiError.forbidden("Access denied. Unauthorized identity attempting administrative access.");
  }
  next();
}

/** GET /api/admin/metrics – comprehensive admin analytics */
router.get("/metrics", verifyJwt, requireAdmin, async (_req, res) => {
  const currentTime = Date.now();
  if (cachedAdminMetrics && currentTime - lastMetricsFetchTime < METRICS_CACHE_TTL_MS) {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("X-Metrics-Cache", "HIT");
    return res.json({ success: true, data: cachedAdminMetrics });
  }

  const db = await getDb();
  const now = new Date();

  const eventsColl = db.collection<EventDoc>("events");
  const joinsColl = db.collection<JoinDoc>("joins");
  const metricsColl = db.collection("metrics");
  const auditColl = db.collection("security_audit");
  const subscribersColl = db.collection("subscribers");
  const usersColl = db.collection("user");
  const accountsColl = db.collection("account");
  const sessionsColl = db.collection("session");

  const [
    currentEvents,
    upcomingEventsCount,
    concludedEventsCount,
    liveJoinsCount,
    metricJoins,
    metricDeleted,
    metricCreated,
    auditDeletedCount,
    auditCreatedCount,
    recentAudits,
    subscribersList,
    usersList,
    accountsList,
    activeSessionsList,
  ] = await Promise.all([
    eventsColl.find({}).sort({ eventDate: -1 }).toArray(),
    eventsColl.countDocuments({ eventDate: { $gt: now } }),
    eventsColl.countDocuments({ eventDate: { $lte: now } }),
    joinsColl.countDocuments({}),
    metricsColl.findOne({ _id: "all_time_joins" as any }),
    metricsColl.findOne({ _id: "deleted_events" as any }),
    metricsColl.findOne({ _id: "created_events" as any }),
    auditColl.countDocuments({ action: "event_deleted" }),
    auditColl.countDocuments({ action: "event_created" }),
    auditColl.find({}).sort({ timestamp: -1 }).limit(100).toArray(),
    subscribersColl.find({}).sort({ subscribedAt: -1, unsubscribedAt: -1, _id: -1 }).toArray(),
    usersColl.find({}).sort({ createdAt: -1 }).toArray(),
    accountsColl.find({}).toArray(),
    sessionsColl.find({ expiresAt: { $gt: now } }).toArray(),
  ]);

  // Purge any legacy dummy / test accounts ending in @example.com or @test.com
  const realUsersList = usersList.filter(
    (u: any) => !/@(example\.com|test\.com)$/i.test(u.email || "")
  );

  if (usersList.length !== realUsersList.length) {
    usersColl.deleteMany({ email: { $regex: /@(example\.com|test\.com)$/i } }).catch(() => {});
    accountsColl.deleteMany({ email: { $regex: /@(example\.com|test\.com)$/i } }).catch(() => {});
  }

  // Automatically upgrade any low-res =s96-c Google avatars in the database to 4K Ultra HD =s2560-p
  for (const u of realUsersList) {
    if (u.image && typeof u.image === "string" && (u.image.includes("=s96") || u.image.includes("=s800"))) {
      const upgradedUrl = u.image.replace(/=s\d+[^?#]*/i, "=s2560-p");
      usersColl.updateOne({ _id: u._id }, { $set: { image: upgradedUrl } }).catch(() => {});
      u.image = upgradedUrl;
    }
  }

  const activeUserIds = new Set(
    activeSessionsList.map((s: any) => String(s.userId))
  );

  const formattedUsers = realUsersList.map((u: any) => {
    const matchingAccounts = accountsList.filter(
      (a: any) =>
        String(a.userId) === String(u._id) ||
        String(a.userId) === String(u.id) ||
        a.userId === u._id
    );
    const providerIds = matchingAccounts.map((a: any) => a.providerId);
    const provider = providerIds.includes("google") ? "google" : "email";

    const userIdStr = u._id?.toString() || String(u.id);
    const isOnline = activeUserIds.has(userIdStr) || activeUserIds.has(String(u.id));
    const isBanned = Boolean(u.isBanned || u.banned || u.status === "suspended");
    const status: "suspended" | "active" | "inactive" = isBanned
      ? "suspended"
      : isOnline
      ? "active"
      : "inactive";

    // Upgrade Google profile avatar directly to =s2560-p (4K Ultra HD resolution with portrait face crop)
    let finalImage = u.image || u.photoURL || u.avatar || null;
    if (finalImage && typeof finalImage === "string") {
      if (
        finalImage.includes("googleusercontent.com") ||
        finalImage.includes("ggpht.com") ||
        finalImage.includes("bp.blogspot.com")
      ) {
        finalImage = finalImage.replace(/=s\d+[^?#]*/i, "=s2560-p");
      }
    }

    return {
      _id: u._id?.toString() || u.id,
      name: u.name || "Volunteer",
      email: u.email,
      image: finalImage,
      provider,
      status,
      isBanned,
      bannedAt: u.bannedAt || null,
      createdAt: u.createdAt || u._id?.getTimestamp?.() || new Date(),
    };
  });

  const totalActiveSubscribers = subscribersList.filter(
    (s: any) => s.status !== "unsubscribed"
  ).length;
  const totalUnsubscribed = subscribersList.filter(
    (s: any) => s.status === "unsubscribed"
  ).length;

  const formattedSubscribers = subscribersList.map((s: any) => ({
    _id: s._id?.toString(),
    email: s.email,
    userName: s.userName || s.email?.split("@")[0] || "Supporter",
    status: s.status === "unsubscribed" ? "unsubscribed" : "subscribed",
    subscribedAt: s.subscribedAt || s._id?.getTimestamp?.() || new Date(),
    unsubscribedAt: s.unsubscribedAt || null,
  }));

  // Deleted events count (highest of metric vs audit count)
  const totalEventsDeleted = Math.max(
    typeof metricDeleted?.count === "number" ? metricDeleted.count : 0,
    auditDeletedCount
  );

  // Total events ever created (live events + deleted events, or audit/metric count)
  const totalEventsCreated = Math.max(
    currentEvents.length + totalEventsDeleted,
    typeof metricCreated?.count === "number" ? metricCreated.count : 0,
    auditCreatedCount
  );

  // Total joins ever made
  const totalJoins = Math.max(
    typeof metricJoins?.count === "number" ? metricJoins.count : 0,
    liveJoinsCount
  );

  // Event participant counts mapping
  const eventIds = currentEvents.map((e) => e._id);
  const participantsAgg = await joinsColl
    .aggregate([
      { $match: { eventId: { $in: eventIds } } },
      { $group: { _id: "$eventId", count: { $sum: 1 } } },
    ])
    .toArray();

  const participantMap = new Map(
    participantsAgg.map((p) => [p._id.toString(), p.count])
  );

  const eventBreakdown = currentEvents.map((e) => ({
    _id: e._id,
    title: e.title,
    eventType: e.eventType,
    creatorName: e.creatorName,
    creatorEmail: e.creatorEmail,
    location: e.location,
    eventDate: e.eventDate,
    isConcluded: new Date(e.eventDate).getTime() <= now.getTime(),
    participants: participantMap.get(e._id.toString()) || 0,
    createdAt: e.createdAt,
  }));

  const responseData = {
    stats: {
      totalEventsCreated,
      totalEventsDeleted,
      upcomingEvents: upcomingEventsCount,
      concludedEvents: concludedEventsCount,
      currentEventsCount: currentEvents.length,
      totalJoins,
      liveJoins: liveJoinsCount,
      totalSubscribers: subscribersList.length,
      activeSubscribers: totalActiveSubscribers,
      totalUnsubscribed,
      totalUsers: formattedUsers.length,
      activeUsers: formattedUsers.filter((u) => u.status === "active").length,
      inactiveUsers: formattedUsers.filter((u) => u.status === "inactive").length,
      googleUsers: formattedUsers.filter((u) => u.provider === "google").length,
      emailUsers: formattedUsers.filter((u) => u.provider === "email").length,
    },
    events: eventBreakdown,
    subscribers: formattedSubscribers,
    users: formattedUsers,
    recentActivity: recentAudits,
  };

  cachedAdminMetrics = responseData;
  lastMetricsFetchTime = Date.now();

  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("X-Metrics-Cache", "MISS");
  res.json({
    success: true,
    data: responseData,
  });
});

/** DELETE /api/admin/events/concluded/all – permanently delete all concluded events from database */
router.delete("/events/concluded/all", verifyJwt, requireAdmin, async (_req, res) => {
  const db = await getDb();
  const now = new Date();
  const eventsColl = db.collection<EventDoc>("events");
  const joinsColl = db.collection<JoinDoc>("joins");
  const metricsColl = db.collection("metrics");

  const concludedEvents = await eventsColl.find({ eventDate: { $lte: now } }).toArray();
  if (concludedEvents.length === 0) {
    return res.json({ success: true, message: "No concluded events to remove", deletedCount: 0 });
  }

  const concludedIds = concludedEvents.map((e) => e._id);
  const deleteEventsResult = await eventsColl.deleteMany({ _id: { $in: concludedIds } });
  const deleteJoinsResult = await joinsColl.deleteMany({
    $or: [{ eventId: { $in: concludedIds } }, { eventId: { $in: concludedIds.map((id) => id.toString() as any) } }],
  });

  await metricsColl
    .updateOne(
      { _id: "deleted_events" as any },
      { $inc: { count: deleteEventsResult.deletedCount } },
      { upsert: true }
    )
    .catch(() => {});

  invalidateAdminMetricsCache();
  invalidatePublicStatsCache();

  res.json({
    success: true,
    message: `Successfully removed ${deleteEventsResult.deletedCount} concluded event(s) from database`,
    deletedCount: deleteEventsResult.deletedCount,
  });
});

/** DELETE /api/admin/events/:id – administrator event deletion */
router.delete("/events/:id", verifyJwt, requireAdmin, async (req, res) => {
  const db = await getDb();
  const eventsColl = db.collection<EventDoc>("events");
  const joinsColl = db.collection<JoinDoc>("joins");
  const metricsColl = db.collection("metrics");

  const _id = toObjectId(req.params.id, "event id");
  const event = await eventsColl.findOne({ _id });
  if (!event) throw ApiError.notFound("Event not found");

  // Notify registered participants of administrative event deletion
  await createCancellationNotifications({
    event,
    reason: "Initiative cancelled by platform administration.",
    cancelledByEmail: req.user!.email,
  });

  await eventsColl.deleteOne({ _id });
  const removedJoins = await joinsColl.deleteMany({
    $or: [{ eventId: _id }, { eventId: _id.toString() as any }],
  });

  await metricsColl
    .updateOne(
      { _id: "deleted_events" as any },
      { $inc: { count: 1 } },
      { upsert: true }
    )
    .catch(() => {});

  invalidateAdminMetricsCache();
  invalidatePublicStatsCache();

  res.json({
    success: true,
    message: "Event permanently removed from database",
    data: { _id, removedJoins: removedJoins.deletedCount },
  });
});

/** GET /api/admin/appeals - list all organizer appeals & strike records */
router.get("/appeals", verifyJwt, requireAdmin, async (_req, res) => {
  const appeals = await getAllOrganizerAppeals();
  res.json({ success: true, count: appeals.length, data: appeals });
});

/** POST /api/admin/appeals/:email/approve - reinstate organizer into probation */
router.post("/appeals/:email/approve", verifyJwt, requireAdmin, async (req, res) => {
  const paramEmail = String(req.params.email || "");
  const targetEmail = decodeURIComponent(paramEmail);
  const note = typeof req.body?.note === "string" ? req.body.note : undefined;
  const adminEmail = req.user!.email;

  const result = await approveOrganizerAppeal(targetEmail, adminEmail, note);
  await logSecurityAudit({
    action: "organizer_appeal_approved",
    ip: getClientIp(req),
    userId: req.user!.id,
    userEmail: adminEmail,
    path: req.originalUrl,
    method: req.method,
    details: { targetEmail, note },
  });

  // Notify organizer about reinstatement into probation
  await createAppealDecisionNotification({
    organizerEmail: targetEmail,
    organizerName: (result as any)?.userName || targetEmail.split("@")[0],
    decision: "approved",
    adminEmail,
  }).catch((notifErr) => {
    console.error("Failed to create appeal approval notification:", notifErr);
  });

  res.json({
    success: true,
    message: `Organizer ${targetEmail} reinstated on probation (2 strikes before permanent ban).`,
    data: result,
  });
});

/** POST /api/admin/appeals/:email/reject - reject appeal */
router.post("/appeals/:email/reject", verifyJwt, requireAdmin, async (req, res) => {
  const paramEmail = String(req.params.email || "");
  const targetEmail = decodeURIComponent(paramEmail);
  const note = typeof req.body?.note === "string" ? req.body.note : undefined;
  const adminEmail = req.user!.email;

  const result = await rejectOrganizerAppeal(targetEmail, adminEmail, note);
  await logSecurityAudit({
    action: "organizer_appeal_rejected",
    ip: getClientIp(req),
    userId: req.user!.id,
    userEmail: adminEmail,
    path: req.originalUrl,
    method: req.method,
    details: { targetEmail, note },
  });

  // Notify organizer about appeal rejection
  await createAppealDecisionNotification({
    organizerEmail: targetEmail,
    organizerName: (result as any)?.userName || targetEmail.split("@")[0],
    decision: "rejected",
    adminEmail,
  }).catch((notifErr) => {
    console.error("Failed to create appeal rejection notification:", notifErr);
  });

  res.json({
    success: true,
    message: `Organizer ${targetEmail} appeal marked as rejected.`,
    data: result,
  });
});

/** POST /api/admin/appeals/:email/unban - unban a permanently banned organizer */
router.post("/appeals/:email/unban", verifyJwt, requireAdmin, async (req, res) => {
  const paramEmail = String(req.params.email || "");
  const targetEmail = decodeURIComponent(paramEmail);
  const note = typeof req.body?.note === "string" ? req.body.note : undefined;
  const adminEmail = req.user!.email;

  const result = await unbanOrganizer(targetEmail, adminEmail, note);
  await logSecurityAudit({
    action: "organizer_unbanned",
    ip: getClientIp(req),
    userId: req.user!.id,
    userEmail: adminEmail,
    path: req.originalUrl,
    method: req.method,
    details: { targetEmail, note },
  });

  // Notify organizer about account unban
  await createUnbanNotification({
    organizerEmail: targetEmail,
    organizerName: (result as any)?.userName || targetEmail.split("@")[0],
    adminEmail,
  }).catch((notifErr) => {
    console.error("Failed to create unban notification:", notifErr);
  });

  res.json({
    success: true,
    message: `Organizer ${targetEmail} has been unbanned and restored on probation.`,
    data: result,
  });
});

/** POST /api/admin/users/:id/toggle-ban – suspend or unban a user account */
router.post("/users/:id/toggle-ban", verifyJwt, requireAdmin, async (req, res) => {
  const db = await getDb();
  const usersColl = db.collection("user");
  const strikesColl = db.collection("organizer_strikes");
  const sessionsColl = db.collection("session");

  const userIdParam = String(req.params.id || "");
  let targetUser: any = null;

  try {
    const objId = toObjectId(userIdParam, "user id");
    targetUser = await usersColl.findOne({ _id: objId });
  } catch {
    // fallback lookup by id string or email
    targetUser = await usersColl.findOne({
      $or: [{ id: userIdParam }, { email: userIdParam.toLowerCase().trim() }],
    });
  }

  if (!targetUser) {
    throw ApiError.notFound("User account not found");
  }

  const userEmail = targetUser.email.toLowerCase().trim();
  const adminEmail = req.user!.email;

  // Protect admin account from accidental self-ban
  if (userEmail === adminEmail.toLowerCase().trim()) {
    throw ApiError.badRequest("You cannot ban your own administrator account.");
  }

  const currentlyBanned = Boolean(
    targetUser.isBanned || targetUser.banned || targetUser.status === "suspended"
  );
  const nextBanState = !currentlyBanned;

  if (nextBanState) {
    // 1. Suspend User Account
    await usersColl.updateOne(
      { _id: targetUser._id },
      {
        $set: {
          isBanned: true,
          banned: true,
          status: "suspended",
          bannedAt: new Date(),
          bannedBy: adminEmail,
          updatedAt: new Date(),
        },
      }
    );

    // 2. Invalidate active sessions to immediately log out suspended user
    await sessionsColl
      .deleteMany({
        $or: [
          { userId: targetUser._id },
          { userId: String(targetUser._id) },
          ...(targetUser.id ? [{ userId: targetUser.id }] : []),
        ],
      })
      .catch(() => {});

    // 3. Prevent user from creating any events
    await strikesColl.updateOne(
      { userEmail },
      {
        $set: {
          stage: "permanently_banned",
          bannedAt: new Date(),
          updatedAt: new Date(),
        },
        $setOnInsert: {
          userEmail,
          earlyCancellations: 3,
          probationStrikes: 0,
          cancellationHistory: [],
        },
      },
      { upsert: true }
    );

    await logSecurityAudit({
      action: "organizer_auto_banned",
      ip: getClientIp(req),
      userId: req.user!.id,
      userEmail: adminEmail,
      path: req.originalUrl,
      method: req.method,
      details: { targetEmail: userEmail, suspended: true },
    });

    invalidateAdminMetricsCache();

    return res.json({
      success: true,
      message: `User account for ${userEmail} has been suspended.`,
      isBanned: true,
    });
  } else {
    // 1. Unban User Account
    await usersColl.updateOne(
      { _id: targetUser._id },
      {
        $set: {
          isBanned: false,
          banned: false,
          status: "active",
          updatedAt: new Date(),
        },
        $unset: {
          bannedAt: "",
          bannedBy: "",
        },
      }
    );

    // 2. Restore normal event creation eligibility
    await strikesColl.updateOne(
      { userEmail },
      {
        $set: {
          stage: "normal",
          earlyCancellations: 0,
          probationStrikes: 0,
          updatedAt: new Date(),
        },
      }
    );

    await logSecurityAudit({
      action: "organizer_unbanned",
      ip: getClientIp(req),
      userId: req.user!.id,
      userEmail: adminEmail,
      path: req.originalUrl,
      method: req.method,
      details: { targetEmail: userEmail, unbanned: true },
    });

    invalidateAdminMetricsCache();

    return res.json({
      success: true,
      message: `User account for ${userEmail} has been unbanned.`,
      isBanned: false,
    });
  }
});

/** GET /api/admin/backup/status – get current backup health, retention, and next scheduled Bangladesh midnight run */
router.get("/backup/status", verifyJwt, requireAdmin, async (_req, res) => {
  const status = await getBackupStatus();
  res.json({
    success: true,
    data: status,
  });
});

/** POST /api/admin/backup/trigger – trigger on-demand snapshot backup with full verification */
router.post("/backup/trigger", verifyJwt, requireAdmin, async (req, res) => {
  const result = await performDatabaseBackup("manual");
  if (!result.success) {
    throw new ApiError(500, result.error || "Manual backup failed.");
  }
  res.json({
    success: true,
    message: "Manual database snapshot and health verification completed successfully.",
    data: result.manifest,
  });
});

/** DELETE /api/admin/users/:id – permanently remove a user account from database */
router.delete("/users/:id", verifyJwt, requireAdmin, async (req, res) => {
  const db = await getDb();
  const targetId = req.params.id;
  const usersColl = db.collection("user");
  const accountsColl = db.collection("account");
  const sessionsColl = db.collection("session");

  let userDoc: any = null;
  const objId = toObjectId(targetId);
  if (objId) {
    userDoc = await usersColl.findOne({ _id: objId as any });
  }
  if (!userDoc) {
    userDoc = await usersColl.findOne({ id: targetId });
  }

  if (!userDoc) {
    throw ApiError.notFound("User account not found in database.");
  }

  const userEmail = (userDoc.email || "").toLowerCase().trim();
  if (userEmail === ADMIN_EMAIL.toLowerCase().trim()) {
    throw ApiError.badRequest("Primary administrator account cannot be deleted.");
  }

  const query = userDoc._id ? { $or: [{ _id: userDoc._id }, { id: targetId }] } : { id: targetId };
  await usersColl.deleteOne(query);
  await accountsColl.deleteMany({ $or: [{ userId: String(userDoc._id) }, { userId: targetId }] });
  await sessionsColl.deleteMany({ $or: [{ userId: String(userDoc._id) }, { userId: targetId }] });

  await logSecurityAudit({
    action: "user_deleted",
    ip: getClientIp(req),
    userId: req.user!.id,
    userEmail: req.user!.email,
    path: req.originalUrl,
    method: req.method,
    details: { deletedEmail: userEmail, deletedName: userDoc.name },
  });

  invalidateAdminMetricsCache();

  res.json({
    success: true,
    message: `Account for ${userDoc.name || userEmail} has been permanently deleted from the database.`,
  });
});

export default router;
