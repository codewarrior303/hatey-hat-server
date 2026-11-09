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
  ]);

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
      totalSubscribers: totalActiveSubscribers,
      totalUnsubscribed,
    },
    events: eventBreakdown,
    subscribers: formattedSubscribers,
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

export default router;
