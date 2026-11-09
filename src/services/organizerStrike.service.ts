import { getDb } from "../db/client.js";
import type { OrganizerStrikeDoc, CancellationRecord } from "../types/models.js";

export async function getOrganizerStatus(userEmail: string) {
  const normalizedEmail = userEmail.toLowerCase().trim();
  const db = await getDb();
  const col = db.collection<OrganizerStrikeDoc>("organizer_strikes");
  const doc = await col.findOne({ userEmail: normalizedEmail });

  if (!doc) {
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

  let remainingStrikes = 3;
  let canCreate = true;

  if (doc.stage === "normal") {
    remainingStrikes = Math.max(0, 3 - doc.earlyCancellations);
    canCreate = doc.earlyCancellations < 3;
  } else if (doc.stage === "suspended") {
    remainingStrikes = 0;
    canCreate = false;
  } else if (doc.stage === "probation") {
    remainingStrikes = Math.max(0, 2 - (doc.probationStrikes || 0));
    canCreate = (doc.probationStrikes || 0) < 2;
  } else if (doc.stage === "permanently_banned") {
    remainingStrikes = 0;
    canCreate = false;
  }

  return {
    stage: doc.stage,
    earlyCancellations: doc.earlyCancellations,
    probationStrikes: doc.probationStrikes || 0,
    remainingStrikes,
    canCreate,
    appealRequest: doc.appealRequest || null,
    cancellationHistory: doc.cancellationHistory || [],
    unlockedAt: doc.unlockedAt,
    bannedAt: doc.bannedAt,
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

  await col.updateOne(
    { userEmail: normalizedEmail },
    {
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
    },
    { upsert: true }
  );

  return getOrganizerStatus(normalizedEmail);
}

export async function submitOrganizerAppeal(
  userEmail: string,
  userName: string,
  message: string
) {
  const normalizedEmail = userEmail.toLowerCase().trim();
  const db = await getDb();
  const col = db.collection<OrganizerStrikeDoc>("organizer_strikes");
  const doc = await col.findOne({ userEmail: normalizedEmail });

  if (!doc || doc.stage !== "suspended") {
    throw new Error(
      doc?.stage === "permanently_banned"
        ? "This account has been permanently banned from creating events. Appeals are not accepted."
        : "You can only submit an appeal if your event creation privileges are currently suspended."
    );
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

  await col.updateOne(
    { userEmail: normalizedEmail },
    {
      $set: {
        stage: "probation",
        probationStrikes: 0,
        unlockedAt: now,
        unlockedBy: adminEmail,
        "appealRequest.status": "approved",
        "appealRequest.reviewedAt": now,
        "appealRequest.reviewNote": note?.trim() || "Approved by administrator",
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

export async function getAllOrganizerAppeals() {
  const db = await getDb();
  const col = db.collection<OrganizerStrikeDoc>("organizer_strikes");
  return col
    .find({
      $or: [
        { "appealRequest.status": "pending" },
        { stage: { $in: ["suspended", "probation", "permanently_banned"] } },
      ],
    })
    .sort({ "appealRequest.requestedAt": -1, updatedAt: -1 })
    .toArray();
}
