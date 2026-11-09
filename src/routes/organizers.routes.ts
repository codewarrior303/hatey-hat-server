import { Router } from "express";
import { verifyJwt } from "../middleware/verifyJwt.js";
import { writeLimiter } from "../middleware/rateLimiter.js";
import { ApiError } from "../utils/ApiError.js";
import {
  getOrganizerStatus,
  submitOrganizerAppeal,
} from "../services/organizerStrike.service.js";
import { createAppealNotificationForAdmin } from "../services/notificationService.js";

const router = Router();

/**
 * GET /api/organizers/status
 * Returns current organizer strike status and event creation eligibility.
 */
router.get("/status", verifyJwt, async (req, res) => {
  const user = req.user!;
  const status = await getOrganizerStatus(user.email);
  res.json({ success: true, data: status });
});

/**
 * POST /api/organizers/appeal
 * Submit appeal to admin when suspended from organizing events.
 */
router.post("/appeal", writeLimiter, verifyJwt, async (req, res) => {
  const user = req.user!;
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";

  if (message.length < 10) {
    throw ApiError.badRequest(
      "Please provide an explanation for your appeal (minimum 10 characters)."
    );
  }

  try {
    const updatedStatus = await submitOrganizerAppeal(
      user.email,
      user.name || "Organizer",
      message
    );

    // Notify platform administrator about the newly submitted appeal
    await createAppealNotificationForAdmin({
      organizerEmail: user.email,
      organizerName: user.name || "Organizer",
      appealMessage: message,
    }).catch((notifErr) => {
      console.error("Failed to create admin appeal notification:", notifErr);
    });

    res.json({
      success: true,
      message: "Your appeal has been submitted for administrative review.",
      data: updatedStatus,
    });
  } catch (err: any) {
    throw ApiError.badRequest(err?.message || "Failed to submit appeal.");
  }
});

export default router;
