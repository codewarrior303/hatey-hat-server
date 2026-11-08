import { Router } from "express";
import { getDb } from "../db/client.js";
import { verifyJwt } from "../middleware/verifyJwt.js";
import { ApiError } from "../utils/ApiError.js";
import type { EventDoc, JoinDoc } from "../types/models.js";

export const ADMIN_EMAIL = "abirahnafshahriar@gmail.com";

const router = Router();

// Middleware strictly verifying the authenticated user is the designated admin
function requireAdmin(req: any, _res: any, next: any) {
  const email = req.user?.email?.toLowerCase().trim();
  if (!email || email !== ADMIN_EMAIL.toLowerCase()) {
    throw ApiError.forbidden("Access denied. Administrator privileges required.");
  }
  next();
}

/** GET /api/admin/metrics – comprehensive admin analytics */
router.get("/metrics", verifyJwt, requireAdmin, async (_req, res) => {
  const db = await getDb();
  const now = new Date();

  const eventsColl = db.collection<EventDoc>("events");
  const joinsColl = db.collection<JoinDoc>("joins");
  const metricsColl = db.collection("metrics");
  const auditColl = db.collection("security_audit");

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
    auditColl.find({}).sort({ timestamp: -1 }).limit(15).toArray(),
  ]);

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

  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.json({
    success: true,
    data: {
      stats: {
        totalEventsCreated,
        totalEventsDeleted,
        upcomingEvents: upcomingEventsCount,
        concludedEvents: concludedEventsCount,
        currentEventsCount: currentEvents.length,
        totalJoins,
        liveJoins: liveJoinsCount,
      },
      events: eventBreakdown,
      recentActivity: recentAudits,
    },
  });
});

export default router;
