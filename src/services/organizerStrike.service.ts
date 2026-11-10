import { getDb } from "../db/client.js";
import type { OrganizerStrikeDoc, CancellationRecord, NotificationDoc } from "../types/models.js";
import { escapeRegex } from "../utils/helpers.js";
import { createUnbanNotification } from "./notificationService.js";
import { logSecurityAudit } from "../utils/auditLogger.js";

const ADMIN_EMAILS = [
  "abirahnafshahriar@gmail.com",
];

export async function getOrganizerStatus(userEmail: string) {
  const normalizedEmail = (userEmail || "").toLowerCase().trim();

  // Platform administrator accounts are always unrestricted
  if (ADMIN_EMAILS.includes(normalizedEmail)) {
    return {
      stage: "normal" as const,
      earlyCancellations: 0,
      probationStrikes: 0,
      remainingStrikes: 3,
      canCreate: true,
      appealRequest: null,
      cancellationHistory: [],
    };
  }

  const db = await getDb();
  const userDoc = await db.collection("user").findOne({ email: normalizedEmail });
  if (userDoc?.isBanned || userDoc?.banned || userDoc?.status === "suspended") {
    return {
      stage: "permanently_banned" as const,
      earlyCancellations: 3,
      probationStrikes: 0,
      remainingStrikes: 0,
      canCreate: false,
      isSuspended: true,
      canAppeal: false,
      appealCooldownDaysRemaining: 0,
      appealCooldownHoursRemaining: 0,
      appealRequest: null,
      cancellationHistory: [],
    };
  }

  const col = db.collection<OrganizerStrikeDoc>("organizer_strikes");
  const doc = await col.findOne({ userEmail: normalizedEmail });

  if (!doc) {
    return {
      stage: "normal" as const,
      earlyCancellations: 0,
      probationStrikes: 0,
      remainingStrikes: 3,
      canCreate: true,
      canAppeal: false,
      appealCooldownDaysRemaining: 0,
      appealCooldownHoursRemaining: 0,
      appealRequest: null,
      cancellationHistory: [],
    };
  }

  // Automatic probation completion:
  // If an organizer was unbanned from a 2-month ban, they start a completely fresh cycle with 3 strikes and zero warning banner!
  if (doc.stage === "probation" && doc.probationBaseRating && doc.probationBaseRating <= 2.5 && doc.probationEarlyApproved) {
    const now = new Date();
    await col.updateOne(
      { userEmail: normalizedEmail },
      {
        $set: {
          stage: "normal",
          earlyCancellations: 0,
          probationStrikes: 0,
          cancellationHistory: [],
          updatedAt: now,
        },
        $unset: {
          probationWaitUntil: "",
        },
      }
    );
    doc.stage = "normal";
    doc.earlyCancellations = 0;
    doc.probationStrikes = 0;
    doc.cancellationHistory = [];
  } else if (doc.stage === "probation") {
    const eventsColl = db.collection("events");
    const probationStartDate = doc.unlockedAt || doc.createdAt;
    const now = new Date();

    const concludedSinceProbation = await eventsColl.countDocuments({
      creatorEmail: normalizedEmail,
      eventDate: { $lte: now, $gte: probationStartDate },
    });

    if (concludedSinceProbation >= 3) {
      await col.updateOne(
        { userEmail: normalizedEmail },
        {
          $set: {
            stage: "normal",
            earlyCancellations: 0,
            probationStrikes: 0,
            updatedAt: now,
          },
        }
      );
      doc.stage = "normal";
      doc.earlyCancellations = 0;
      doc.probationStrikes = 0;
    }
  }

  let remainingStrikes = 3;
  let canCreate = true;

  const ONE_MONTH_MS = 30 * 24 * 60 * 60 * 1000;
  const TWO_MONTHS_MS = 60 * 24 * 60 * 60 * 1000;

  let banEndsAt: Date | undefined;
  let canEarlyAppeal = false;
  let earlyAppealAvailableAt: Date | undefined;

  let isProbationWaiting = false;
  let probationWaitEndsAt: Date | undefined;
  let probationWaitDaysRemaining = 0;

  if (doc.stage === "normal") {
    remainingStrikes = Math.max(0, 3 - doc.earlyCancellations);
    canCreate = doc.earlyCancellations < 3;
  } else if (doc.stage === "suspended") {
    remainingStrikes = 0;
    canCreate = false;
  } else if (doc.stage === "probation") {
    remainingStrikes = Math.max(0, 2 - (doc.probationStrikes || 0));

    // Check 7-day probation waiting period (cooling-off):
    // If not early-approved by administrator, check if 7 days have passed since unlockedAt/probation start
    if (!doc.probationEarlyApproved && doc.probationWaitUntil) {
      const waitTime = new Date(doc.probationWaitUntil).getTime();
      if (Date.now() >= waitTime) {
        // 7 days elapsed -> auto-approved and persist to database!
        const now = new Date();
        await col.updateOne(
          { userEmail: normalizedEmail },
          {
            $set: { probationEarlyApproved: true, updatedAt: now },
            $unset: { probationWaitUntil: "" },
          }
        );
        doc.probationEarlyApproved = true;
        delete (doc as any).probationWaitUntil;
        canCreate = (doc.probationStrikes || 0) < 2;

        try {
          const notifsColl = db.collection<NotificationDoc>("notifications");
          await notifsColl.insertOne({
            userEmail: normalizedEmail,
            userName: doc.userName,
            type: "appeal_approved",
            title: "7-Day Probation Period Completed!",
            message: "Your 7-day cooling-off period has finished. Your event creation privileges are now fully active!",
            eventId: "",
            eventTitle: "Probation Auto-Approved",
            organizerEmail: "System Automation",
            organizerName: "Hatey Hat Platform",
            isRead: false,
            createdAt: now,
          });
        } catch (e) {
          console.error("Failed to send 7-day auto-approval notification:", e);
        }
      } else {
        // Still in 7-day wait
        canCreate = false;
        isProbationWaiting = true;
        probationWaitEndsAt = new Date(waitTime);
        const remMs = waitTime - Date.now();
        probationWaitDaysRemaining = Math.max(1, Math.ceil(remMs / (24 * 60 * 60 * 1000)));
      }
    } else {
      canCreate = (doc.probationStrikes || 0) < 2;
    }
  } else if (doc.stage === "permanently_banned") {
    const bannedDate = doc.bannedAt ? new Date(doc.bannedAt) : new Date(doc.updatedAt || doc.createdAt || new Date());
    const banTime = bannedDate.getTime();
    const elapsed = Date.now() - banTime;

    if (elapsed >= TWO_MONTHS_MS) {
      // 2 Months passed! Automatically remove ban and restore to fresh normal cycle (starts at 2.0 ★ base, 3 strikes)
      const now = new Date();
      await col.updateOne(
        { userEmail: normalizedEmail },
        {
          $set: {
            stage: "normal",
            earlyCancellations: 0,
            probationStrikes: 0,
            probationBaseRating: 2.0, // Resumes at 2.0 ★ after full 2-month ban!
            probationEarlyApproved: false,
            cancellationHistory: [],
            unlockedAt: now,
            unlockedBy: "automation_2_months",
            updatedAt: now,
          },
          $unset: {
            bannedAt: "",
            probationWaitUntil: "",
          },
        }
      );

      await logSecurityAudit({
        action: "organizer_auto_unbanned",
        ip: "127.0.0.1",
        userEmail: normalizedEmail,
        details: {
          reason: "Automatic 2-month ban expiry unban to fresh cycle (starts at 2.0 ★, 3 strikes)",
          unbannedBy: "automation_2_months",
          restoredAt: now,
        },
      });

      try {
        await createUnbanNotification({
          organizerEmail: normalizedEmail,
          organizerName: doc.userName,
          adminEmail: "System Automation",
        });
      } catch (e) {
        console.error("Failed to dispatch auto-unban notification:", e);
      }

      doc.stage = "normal";
      doc.earlyCancellations = 0;
      doc.probationStrikes = 0;
      doc.probationBaseRating = 2.0;
      doc.cancellationHistory = [];
      remainingStrikes = 3;
      canCreate = true;
    } else {
      // Still in 2-month ban window
      remainingStrikes = 0;
      canCreate = false;
      banEndsAt = new Date(banTime + TWO_MONTHS_MS);
      earlyAppealAvailableAt = new Date(banTime + ONE_MONTH_MS);

      // 1 month reached: early appeal unlocked
      if (elapsed >= ONE_MONTH_MS) {
        if (!doc.appealRequest || doc.appealRequest.status !== "pending") {
          canEarlyAppeal = true;
        }
      }
    }
  }

  // Calculate 7-day cooldown after an appeal rejection
  let canAppeal = false;
  let appealCooldownDaysRemaining = 0;
  let appealCooldownHoursRemaining = 0;
  let appealAvailableAt: Date | undefined;

  if (doc.stage === "suspended") {
    if (!doc.appealRequest || doc.appealRequest.status === "rejected") {
      if (doc.appealRequest?.status === "rejected" && doc.appealRequest.reviewedAt) {
        const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
        const reviewedTime = new Date(doc.appealRequest.reviewedAt).getTime();
        const elapsed = Date.now() - reviewedTime;
        if (elapsed < SEVEN_DAYS_MS) {
          canAppeal = false;
          const remainingMs = SEVEN_DAYS_MS - elapsed;
          appealCooldownDaysRemaining = Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
          appealCooldownHoursRemaining = Math.ceil(remainingMs / (60 * 60 * 1000));
          appealAvailableAt = new Date(reviewedTime + SEVEN_DAYS_MS);
        } else {
          canAppeal = true;
        }
      } else {
        canAppeal = true;
      }
    }
  } else if (doc.stage === "permanently_banned") {
    canAppeal = canEarlyAppeal;
  } else if (doc.stage === "probation" && isProbationWaiting) {
    canAppeal = !doc.appealRequest || doc.appealRequest.status !== "pending";
  }

  return {
    stage: doc.stage,
    earlyCancellations: doc.earlyCancellations,
    probationStrikes: doc.probationStrikes || 0,
    remainingStrikes,
    canCreate,
    canAppeal,
    isProbationWaiting,
    probationWaitEndsAt,
    probationWaitDaysRemaining,
    appealCooldownDaysRemaining,
    appealCooldownHoursRemaining,
    appealAvailableAt,
    banEndsAt,
    canEarlyAppeal,
    earlyAppealAvailableAt,
    appealRequest: doc.appealRequest || null,
    cancellationHistory: doc.cancellationHistory || [],
    unlockedAt: doc.unlockedAt,
    bannedAt: doc.bannedAt,
    probationBaseRating: doc.probationBaseRating || 3.0,
  };
}

export async function recordOrganizerEarlyCancellation(params: {
  userEmail: string;
  userName?: string;
  eventId: string;
  eventTitle: string;
  eventDate: Date;
  reason: string;
}) {
  const normalizedEmail = params.userEmail.toLowerCase().trim();

  // Platform administrator accounts are exempt from cancellation strikes
  if (ADMIN_EMAILS.includes(normalizedEmail)) {
    return getOrganizerStatus(normalizedEmail);
  }
  const db = await getDb();
  const col = db.collection<OrganizerStrikeDoc>("organizer_strikes");
  const now = new Date();

  const existing = await col.findOne({ userEmail: normalizedEmail });

  const record: CancellationRecord = {
    eventId: params.eventId,
    eventTitle: params.eventTitle,
    eventDate: new Date(params.eventDate),
    cancelledAt: now,
    reason: params.reason.trim(),
  };

  if (!existing) {
    const newDoc: OrganizerStrikeDoc = {
      userEmail: normalizedEmail,
      userName: params.userName || "Organizer",
      stage: "normal",
      earlyCancellations: 1,
      probationStrikes: 0,
      cancellationHistory: [record],
      createdAt: now,
      updatedAt: now,
    };
    await col.insertOne(newDoc);
    return getOrganizerStatus(normalizedEmail);
  }

  const currentStage = existing.stage || "normal";
  const updatedHistory = [...(existing.cancellationHistory || []), record];
  let newStage = currentStage;
  let earlyCancellations = (existing.earlyCancellations || 0) + 1;
  let probationStrikes = existing.probationStrikes || 0;
  let bannedAt = existing.bannedAt;

  if (currentStage === "normal") {
    if (earlyCancellations >= 3) {
      newStage = "suspended";
    }
  } else if (currentStage === "probation") {
    probationStrikes += 1;
    if (probationStrikes >= 2) {
      newStage = "permanently_banned";
      bannedAt = now;
    }
  }

  const updateDoc: any = {
    $set: {
      stage: newStage,
      earlyCancellations,
      probationStrikes,
      cancellationHistory: updatedHistory,
      bannedAt,
      updatedAt: now,
    },
    $setOnInsert: {
      userName: params.userName || existing.userName || "Organizer",
      createdAt: now,
    },
  };

  // If entering a 2-month ban, clear previous old appeal request so it doesn't leak into the 2-month ban
  if (newStage === "permanently_banned") {
    updateDoc.$unset = { appealRequest: "" };
  }

  await col.updateOne({ userEmail: normalizedEmail }, updateDoc, { upsert: true });

  if (newStage === "permanently_banned" && currentStage !== "permanently_banned") {
    await logSecurityAudit({
      action: "organizer_auto_banned",
      ip: "127.0.0.1",
      userEmail: normalizedEmail,
      details: {
        reason: "Exceeded 2 probation cancellation strikes. Automatic 2-month ban enforced.",
        probationStrikes,
        bannedAt: now,
      },
    });
  } else if (newStage === "suspended" && currentStage !== "suspended") {
    await logSecurityAudit({
      action: "forbidden_access_attempt",
      ip: "127.0.0.1",
      userEmail: normalizedEmail,
      details: {
        reason: "Exceeded 3 early event cancellations. Event creation suspended.",
        earlyCancellations,
      },
    });
  }

  return getOrganizerStatus(normalizedEmail);
}

export async function submitOrganizerAppeal(
  userEmail: string,
  userName: string,
  message: string
) {
  const normalizedEmail = userEmail.toLowerCase().trim();
  const db = await getDb();
  const userDoc = await db.collection("user").findOne({ email: normalizedEmail });
  if (userDoc?.isBanned || userDoc?.banned || userDoc?.status === "suspended") {
    return {
      stage: "permanently_banned" as const,
      earlyCancellations: 3,
      probationStrikes: 0,
      remainingStrikes: 0,
      canCreate: false,
      isSuspended: true,
      canAppeal: false,
      appealCooldownDaysRemaining: 0,
      appealCooldownHoursRemaining: 0,
      appealRequest: null,
      cancellationHistory: [],
    };
  }

  const col = db.collection<OrganizerStrikeDoc>("organizer_strikes");
  const doc = await col.findOne({ userEmail: normalizedEmail });

  if (!doc) {
    throw new Error("Organizer record not found.");
  }

  const ONE_MONTH_MS = 30 * 24 * 60 * 60 * 1000;

  if (doc.stage === "permanently_banned") {
    const bannedDate = doc.bannedAt ? new Date(doc.bannedAt) : new Date(doc.updatedAt || doc.createdAt);
    const elapsed = Date.now() - bannedDate.getTime();
    if (elapsed < ONE_MONTH_MS) {
      const remainingDays = Math.ceil((ONE_MONTH_MS - elapsed) / (24 * 60 * 60 * 1000));
      throw new Error(
        `Under community charter rules, early appeal to the administrator unlocks after 1 month of the ban duration. Please wait ${remainingDays} day(s) before submitting an appeal.`
      );
    }
  } else if (doc.stage === "probation") {
    if (doc.probationEarlyApproved || !doc.probationWaitUntil || Date.now() >= new Date(doc.probationWaitUntil).getTime()) {
      throw new Error("Your event creation privileges are already active.");
    }
  } else if (doc.stage !== "suspended") {
    throw new Error("You can only submit an appeal if your event creation privileges are currently suspended, under 7-day probation waiting period, or banned.");
  }

  if (doc.appealRequest?.status === "pending") {
    throw new Error("You already have an appeal pending review by the administrator.");
  }

  // 7-day cooldown enforcement if previous appeal was rejected
  if (doc.appealRequest?.status === "rejected" && doc.appealRequest.reviewedAt) {
    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
    const reviewedTime = new Date(doc.appealRequest.reviewedAt).getTime();
    const elapsed = Date.now() - reviewedTime;
    if (elapsed < SEVEN_DAYS_MS) {
      const remainingMs = SEVEN_DAYS_MS - elapsed;
      const remainingDays = Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
      const remainingHours = Math.ceil(remainingMs / (60 * 60 * 1000));
      const timeDesc = remainingDays > 1 ? `${remainingDays} days` : `${remainingHours} hours`;
      throw new Error(
        `Your previous appeal was rejected by the administrator. Under community rules, you must wait 7 days before submitting a new appeal (${timeDesc} remaining).`
      );
    }
  }

  const now = new Date();
  await col.updateOne(
    { userEmail: normalizedEmail },
    {
      $set: {
        userName,
        appealRequest: {
          message: message.trim(),
          requestedAt: now,
          status: "pending",
        },
        updatedAt: now,
      },
    }
  );

  return getOrganizerStatus(normalizedEmail);
}

export async function approveOrganizerAppeal(
  userEmail: string,
  adminEmail: string,
  note?: string
) {
  const normalizedEmail = userEmail.toLowerCase().trim();
  const db = await getDb();
  const col = db.collection<OrganizerStrikeDoc>("organizer_strikes");
  const now = new Date();

  const doc = await col.findOne({ userEmail: normalizedEmail });
  if (!doc) throw new Error("Organizer record not found.");

  // If already on probation (in 7-day wait), approving early grants immediate access:
  if (doc.stage === "probation") {
    await col.updateOne(
      { userEmail: normalizedEmail },
      {
        $set: {
          probationEarlyApproved: true,
          "appealRequest.status": "approved",
          "appealRequest.reviewedAt": now,
          "appealRequest.reviewNote": note?.trim() || "Early approval granted by administrator",
          updatedAt: now,
        },
        $unset: {
          probationWaitUntil: "",
        },
      }
    );
    return getOrganizerStatus(normalizedEmail);
  }

  // From suspension:
  // Starts on probation at 3.0 ★ with 7-day cooling-off timer
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
  await col.updateOne(
    { userEmail: normalizedEmail },
    {
      $set: {
        stage: "probation",
        probationStrikes: 0,
        probationBaseRating: 3.0,
        probationWaitUntil: new Date(now.getTime() + SEVEN_DAYS_MS),
        probationEarlyApproved: false,
        unlockedAt: now,
        unlockedBy: "platform_admin",
        "appealRequest.status": "approved",
        "appealRequest.reviewedAt": now,
        "appealRequest.reviewNote": note?.trim() || "Approved by Platform Administration on probation (7-day cooling-off period)",
        updatedAt: now,
      },
    }
  );

  return getOrganizerStatus(normalizedEmail);
}

export async function rejectOrganizerAppeal(
  userEmail: string,
  adminEmail: string,
  note?: string
) {
  const normalizedEmail = userEmail.toLowerCase().trim();
  const db = await getDb();
  const col = db.collection<OrganizerStrikeDoc>("organizer_strikes");
  const now = new Date();

  await col.updateOne(
    { userEmail: normalizedEmail },
    {
      $set: {
        "appealRequest.status": "rejected",
        "appealRequest.reviewedAt": now,
        "appealRequest.reviewNote": note?.trim() || "Rejected by administrator",
        updatedAt: now,
      },
    }
  );

  return getOrganizerStatus(normalizedEmail);
}

export async function unbanOrganizer(
  userEmail: string,
  adminEmail: string,
  note?: string
) {
  const normalizedEmail = userEmail.toLowerCase().trim();
  const db = await getDb();
  const col = db.collection<OrganizerStrikeDoc>("organizer_strikes");
  const now = new Date();

  await col.updateOne(
    { userEmail: normalizedEmail },
    {
      $set: {
        stage: "normal", // Starts completely fresh with 3 strikes and no probation warning!
        earlyCancellations: 0,
        probationStrikes: 0,
        probationBaseRating: 2.5, // Resumes at 2.5 ★ when unbanned by administrator!
        hasTwoMonthBanHistory: true, // Permanent flag: belongs in 2-Month Ban section in Admin Panel!
        probationEarlyApproved: false,
        cancellationHistory: [],
        unlockedAt: now,
        unlockedBy: "platform_admin",
        "appealRequest.status": "approved",
        "appealRequest.reviewedAt": now,
        "appealRequest.reviewNote": note?.trim() || "Unbanned by Platform Administration (starts at 2.5 ★)",
        updatedAt: now,
      },
      $unset: {
        bannedAt: "",
        probationWaitUntil: "",
      },
    }
  );

  return getOrganizerStatus(normalizedEmail);
}

export async function getAllOrganizerAppeals() {
  const db = await getDb();
  const col = db.collection<OrganizerStrikeDoc>("organizer_strikes");
  const now = new Date();
  const TWO_MONTHS_MS = 60 * 24 * 60 * 60 * 1000;

  // Process any expired 2-month bans into automated unban (restoring probation with 0 strikes)
  try {
    const bannedOrganizers = await col.find({ stage: "permanently_banned" }).toArray();
    for (const b of bannedOrganizers) {
      const bannedDate = b.bannedAt ? new Date(b.bannedAt) : new Date(b.updatedAt || b.createdAt || now);
      if (now.getTime() - bannedDate.getTime() >= TWO_MONTHS_MS) {
        await col.updateOne(
          { userEmail: b.userEmail },
          {
            $set: {
              stage: "normal",
              earlyCancellations: 0,
              probationStrikes: 0,
              probationBaseRating: 2.0, // Resumes at 2.0 ★ after full 2-month ban!
              hasTwoMonthBanHistory: true,
              probationEarlyApproved: false,
              cancellationHistory: [],
              unlockedAt: now,
              unlockedBy: "automation_2_months",
              updatedAt: now,
            },
            $unset: {
              bannedAt: "",
              probationWaitUntil: "",
            },
          }
        );
        await logSecurityAudit({
          action: "organizer_auto_unbanned",
          ip: "127.0.0.1",
          userEmail: b.userEmail,
          details: {
            reason: "Automatic 2-month ban expiry unban to probation (starts at 2.0 ★)",
            unbannedBy: "automation_2_months",
            restoredAt: now,
          },
        });
        try {
          await createUnbanNotification({
            organizerEmail: b.userEmail,
            organizerName: b.userName,
            adminEmail: "System Automation",
          });
        } catch (e) {
          console.error("Auto unban notification error:", e);
        }
      }
    }
    // Clean up stale appeals that were submitted before the current 2-month ban occurred
    const currentlyBanned = await col.find({ stage: "permanently_banned" }).toArray();
    for (const b of currentlyBanned) {
      if (b.appealRequest && b.bannedAt) {
        const reqTime = new Date(b.appealRequest.requestedAt).getTime();
        const banTime = new Date(b.bannedAt).getTime();
        if (reqTime < banTime) {
          await col.updateOne({ userEmail: b.userEmail }, { $unset: { appealRequest: "" } });
        }
      }
    }
  } catch (err) {
    console.error("Failed to check auto-unbans in getAllOrganizerAppeals:", err);
  }

  return col
    .find({
      $or: [
        { "appealRequest.status": { $in: ["pending", "approved", "rejected"] } },
        { stage: { $in: ["suspended", "probation", "permanently_banned"] } },
        { earlyCancellations: { $gt: 0 } },
        { hasTwoMonthBanHistory: true },
        { unlockedBy: { $exists: true } },
        { probationBaseRating: { $exists: true } },
      ],
    })
    .sort({ "appealRequest.requestedAt": -1, updatedAt: -1 })
    .toArray();
}

/**
 * Core mathematical engine for the 5-Star Organizer Trust & Reliability Rating.
 * Shared identically across both single-event views and bulk card listings.
 */
export function computeOrganizerRatingScore(params: {
  stage: string;
  concludedCount: number;
  activeCount: number;
  cancelledCount: number;
  probationStrikes?: number;
  probationBaseRating?: number;
}): { rating: number; reason: string } {
  const { stage, concludedCount, activeCount, cancelledCount, probationStrikes = 0, probationBaseRating } = params;

  if (stage === "permanently_banned") {
    return {
      rating: 2.0,
      reason: "Account under temporary 2-month ban. Early appeal unlocks after 1 month, or automatic unban activates after 2 months to restore probation and rebuild rating.",
    };
  }

  if (stage === "suspended") {
    return {
      rating: 2.5,
      reason: "Account temporarily suspended after 3 cancellations. Awaiting administrator review to restore probation.",
    };
  }

  if (stage === "probation") {
    // Reinstated on probation:
    // Base rating:
    // - Default reinstatement from suspension: 3.0 ★
    // - If unbanned by admin within 1-2 months: 2.5 ★
    // - If automatically unbanned after 2-month ban: 2.0 ★
    // Each on-time concluded event awards +0.25 stars:
    // 1st: base + 0.25
    // 2nd: base + 0.50
    // 3rd: base + 0.75 (and clears probation to full 5.0 ★ trust rating!)
    // Early cancellation strike during probation: -1.0 ★ penalty per strike.
    // 2nd strike in probation: triggers 2-month ban.
    const base = probationBaseRating ?? 3.0;

    if (concludedCount >= 3 && probationStrikes === 0) {
      return {
        rating: 5.0,
        reason: "Concluded 3 consecutive on-time events! Full 5.0 ★ trust rating restored and probation cleared.",
      };
    }

    const boost = concludedCount * 0.25;
    const penalty = probationStrikes * 1.0;
    const rawScore = base + boost - penalty;
    const score = Math.round(Math.min(5.0, Math.max(0.0, rawScore)) * 100) / 100;

    const needed = Math.max(0, 3 - concludedCount);
    let reason = `Account on probation (${probationStrikes}/2 strikes). Starts at ${base.toFixed(1)} ★ base.`;
    if (concludedCount > 0) {
      reason += ` Earned +${boost.toFixed(2)} ★ from ${concludedCount} event(s) concluded on time.`;
    }
    if (probationStrikes > 0) {
      reason += ` -${penalty.toFixed(1)} ★ penalty from ${probationStrikes} early cancellation strike(s).`;
    }
    if (needed > 0) {
      reason += ` Complete ${needed} more upcoming event(s) on time without cancellation to clear probation and restore your full 5.0 ★ rating.`;
    } else {
      reason += ` Concluded ${concludedCount} on-time event(s).`;
    }

    return { rating: score, reason };
  }

  // Normal stage:
  // Post 2-Month Ban returning organizer: starts at base (2.5 ★ or 2.0 ★), earns +0.3 ★ per concluded event, -0.5 ★ per early cancellation
  if (probationBaseRating !== undefined && probationBaseRating <= 2.5) {
    const base = probationBaseRating;
    const boost = concludedCount * 0.3;
    const penalty = cancelledCount * 0.5;
    const rawScore = base + boost - penalty;
    const clamped = Math.round(Math.min(5.0, Math.max(0.0, rawScore)) * 10) / 10;
    const reason = `Post 2-month ban reliability score: ${base.toFixed(1)} ★ base +${boost.toFixed(1)} ★ (${concludedCount} concluded event${concludedCount === 1 ? "" : "s"} [+0.3 per event]) -${penalty.toFixed(1)} ★ (${cancelledCount} cancellation${cancelledCount === 1 ? "" : "s"} [-0.5 per cancellation]).`;
    return { rating: clamped, reason };
  }

  const totalEvents = concludedCount + activeCount + cancelledCount;
  if (totalEvents === 0 || cancelledCount === 0) {
    return {
      rating: 5.0,
      reason: concludedCount > 0
        ? `Perfect 5.0 ★ reliability score with ${concludedCount} event(s) successfully concluded on schedule.`
        : "Verified organizer with clean community standing (5.0 ★ default rating).",
    };
  }

  // Normal stage with past early cancellations:
  const score = 5.0 - (cancelledCount * 0.5) + (concludedCount * 0.5);
  const clamped = Math.round(Math.min(5.0, Math.max(0.0, score)) * 10) / 10;

  const reason = `Reliability score: 5.0 base -${(cancelledCount * 0.5).toFixed(1)} ★ (${cancelledCount} cancellation${cancelledCount === 1 ? "" : "s"} [-0.5 per cancellation]) +${(concludedCount * 0.5).toFixed(1)} ★ (${concludedCount} concluded event${concludedCount === 1 ? "" : "s"} [+0.5 per event]).`;
  return { rating: clamped, reason };
}

/**
 * Calculates the organizer trust & reliability star rating (scale: 1.0 to 5.0)
 * based on total events created, concluded on-time events, and early cancellation records.
 */
export async function calculateOrganizerRating(userEmail: string): Promise<{
  rating: number;
  totalCreated: number;
  concludedCount: number;
  cancelledCount: number;
  activeCount: number;
  stage: string;
  reason: string;
}> {
  const normalizedEmail = (userEmail || "").toLowerCase().trim();
  const db = await getDb();
  const strikeCol = db.collection<OrganizerStrikeDoc>("organizer_strikes");
  const eventsCol = db.collection("events");
  const now = new Date();

  const emailRegex = new RegExp(`^${escapeRegex(normalizedEmail)}$`, "i");
  const [strikeDoc, liveEvents] = await Promise.all([
    strikeCol.findOne({ userEmail: { $regex: emailRegex } }),
    eventsCol.find({ creatorEmail: { $regex: emailRegex } }).toArray(),
  ]);

  const cancelledCount = strikeDoc?.cancellationHistory?.length || strikeDoc?.earlyCancellations || 0;
  const probationStrikes = strikeDoc?.probationStrikes || 0;
  const stage = strikeDoc?.stage || "normal";

  const concludedLive = liveEvents.filter((e) => new Date(e.eventDate).getTime() <= now.getTime()).length;
  const activeCount = liveEvents.filter((e) => new Date(e.eventDate).getTime() > now.getTime()).length;
  const concludedCount = Math.max(strikeDoc?.allTimeConcluded || 0, concludedLive);
  const totalCreated = liveEvents.length + cancelledCount;

  const scoreResult = computeOrganizerRatingScore({
    stage,
    concludedCount,
    activeCount,
    cancelledCount,
    probationStrikes,
    probationBaseRating: strikeDoc?.probationBaseRating,
  });

  return {
    rating: scoreResult.rating,
    reason: scoreResult.reason,
    totalCreated,
    concludedCount,
    cancelledCount,
    activeCount,
    stage,
  };
}

/**
 * Attaches real-time 5-star organizer trust ratings and completed event counts
 * to an array of event documents in a single fast MongoDB query.
 */
export async function attachOrganizerRatings(eventList: any[]) {
  if (!eventList || !eventList.length) return eventList;
  const emails = Array.from(
    new Set(
      eventList
        .map((e) => e.creatorEmail?.toLowerCase().trim())
        .filter(Boolean)
    )
  );

  if (emails.length === 0) return eventList;

  try {
    const db = await getDb();
    const strikeCol = db.collection<OrganizerStrikeDoc>("organizer_strikes");
    const eventsCol = db.collection("events");
    const now = new Date();

    const emailRegexes = emails.map((em) => new RegExp(`^${escapeRegex(em)}$`, "i"));
    const [strikes, allCreatorEvents] = await Promise.all([
      strikeCol.find({ userEmail: { $in: emailRegexes } }).toArray(),
      eventsCol.find({ creatorEmail: { $in: emailRegexes } }).toArray(),
    ]);

    const strikeMap = new Map<string, OrganizerStrikeDoc>();
    for (const s of strikes) {
      strikeMap.set(s.userEmail.toLowerCase().trim(), s);
    }

    const eventsByCreator = new Map<string, any[]>();
    for (const ev of allCreatorEvents) {
      const em = ev.creatorEmail?.toLowerCase().trim();
      if (!eventsByCreator.has(em)) eventsByCreator.set(em, []);
      eventsByCreator.get(em)!.push(ev);
    }

    const ratingMap = new Map<string, { rating: number; concludedCount: number; reason: string }>();

    for (const email of emails) {
      const sDoc = strikeMap.get(email);
      const creatorEvs = eventsByCreator.get(email) || [];
      const cancelledCount = sDoc?.cancellationHistory?.length || sDoc?.earlyCancellations || 0;
      const probationStrikes = sDoc?.probationStrikes || 0;
      const stage = sDoc?.stage || "normal";

      const concludedLive = creatorEvs.filter(
        (e) => new Date(e.eventDate).getTime() <= now.getTime()
      ).length;
      const activeCount = creatorEvs.filter(
        (e) => new Date(e.eventDate).getTime() > now.getTime()
      ).length;
      const concludedCount = Math.max(sDoc?.allTimeConcluded || 0, concludedLive);

      const scoreResult = computeOrganizerRatingScore({
        stage,
        concludedCount,
        activeCount,
        cancelledCount,
        probationStrikes,
        probationBaseRating: sDoc?.probationBaseRating,
      });

      ratingMap.set(email, {
        rating: scoreResult.rating,
        concludedCount,
        reason: scoreResult.reason,
      });
    }

    return eventList.map((e) => {
      const r = ratingMap.get(e.creatorEmail?.toLowerCase().trim());
      return {
        ...e,
        organizerRating: r?.rating ?? 5.0,
        organizerConcludedEvents: r?.concludedCount ?? 0,
        organizerRatingReason: r?.reason,
      };
    });
  } catch (err) {
    console.error("Failed to attach organizer ratings:", err);
    return eventList.map((e) => ({
      ...e,
      organizerRating: 5.0,
      organizerConcludedEvents: 0,
    }));
  }
}
