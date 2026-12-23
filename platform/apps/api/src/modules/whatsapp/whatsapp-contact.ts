import type { Prisma } from "../../generated/prisma/client.js";
import {
  addressSelect, checkIdentity, identityConflict, type Identity, type inboundMessage,
} from "./whatsapp-identity.js";
import type { z } from "zod";

type Tx = Prisma.TransactionClient;
const select = { id: true, ...addressSelect } as const;

// Must run under the existing tenant lock, after verifying the WABA and number.
async function lookup(tx: Tx, tenantId: string, identity: Identity) {
  const OR: Prisma.ContactWhereInput[] = [];
  if (identity.phone) OR.push({ whatsappUserId: identity.phone });
  if (identity.bsuid) OR.push({ whatsappBsuid: identity.bsuid });
  if (!OR.length) identityConflict();
  const hits = await tx.contact.findMany({ where: { tenantId, OR }, select, take: 2 });
  if (hits.length > 1) identityConflict();
  return hits[0];
}

function fields(identity: Identity, waba: string) {
  return {
    ...(identity.phone ? { whatsappUserId: identity.phone, phoneE164: "+" + identity.phone } : {}),
    ...(identity.bsuid ? { whatsappBsuid: identity.bsuid, whatsappBsuidWabaId: waba } : {}),
  };
}

export async function syncContact(tx: Tx, tenantId: string, waba: string, identity: Identity) {
  const existing = await lookup(tx, tenantId, identity);
  const data = {
    ...fields(identity, waba),
    ...(identity.name ? { displayName: identity.name } : {}),
    source: "WHATSAPP" as const, lastInteractionAt: new Date(), archivedAt: null,
  };
  if (!existing) return tx.contact.create({ data: { tenantId, ...data }, select });
  checkIdentity(existing, identity, waba, true);
  // A manual edit outside the WhatsApp lock must not silently change this link.
  return tx.contact.update({
    where: { id: existing.id, tenantId, whatsappUserId: existing.whatsappUserId,
      whatsappBsuid: existing.whatsappBsuid, whatsappIdentityReview: false },
    data, select,
  });
}

export async function confirmReceiptIdentity(
  tx: Tx, tenantId: string, waba: string, contact: Prisma.ContactGetPayload<{ select: typeof select }>, identity: Identity,
  status: string,
) {
  checkIdentity(contact, identity, waba, true);
  if (!["sent", "delivered", "read"].includes(status)) return;
  if ((!identity.bsuid || contact.whatsappBsuid) && (!identity.phone || contact.whatsappUserId)) return;
  // A provider receipt can be the first signed pairing. Never merge contacts.
  if ((await lookup(tx, tenantId, identity))?.id !== contact.id) identityConflict();
  await tx.contact.update({
    where: { id: contact.id, tenantId, whatsappUserId: contact.whatsappUserId,
      whatsappBsuid: contact.whatsappBsuid, whatsappIdentityReview: false },
    data: { ...fields(identity, waba), source: "WHATSAPP" }, select: { id: true },
  });
}

// A number change can invalidate both addresses. Do not transfer history based
// on free text, or let a system notification trigger an automatic reply.
export async function reviewIdentityChange(
  tx: Tx, tenantId: string, waba: string, eventId: string, message: z.infer<typeof inboundMessage>,
) {
  const system = message.system;
  if (!system || !["user_changed_number", "user_changed_user_id"].includes(system.type)) return;
  const oldId = system.previous_user_id;
  const oldPhone = system.type === "user_changed_number" && message.from !== system.wa_id ? message.from : undefined;
  // Prefer the previous BSUID. An older phone-only contact may not yet
  // have this identifier. Do not freeze an unrelated, already re-bound phone.
  let previous = oldId
    ? await lookup(tx, tenantId, { phone: null, bsuid: oldId, name: null })
    : undefined;
  if (!previous && oldPhone) {
    const legacy = await lookup(tx, tenantId, { phone: oldPhone, bsuid: null, name: null });
    if (!oldId || !legacy?.whatsappBsuid) previous = legacy;
  }
  if (previous) {
    if (previous.whatsappBsuid && previous.whatsappBsuidWabaId !== waba) identityConflict();
    await tx.contact.update({
      where: { id: previous.id, tenantId, whatsappUserId: previous.whatsappUserId, whatsappBsuid: previous.whatsappBsuid },
      data: { whatsappIdentityReview: true }, select: { id: true },
    });
  }
  await tx.auditLog.create({ data: {
    tenantId, action: "whatsapp.identity_review_required", resourceType: "webhook_event",
    resourceId: eventId, metadata: { reason: system.type, matched: Boolean(previous) },
  } });
}
