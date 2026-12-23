import { z } from "zod";
import { AppError } from "../../core/errors/app-error.js";

// Preserve case. Parent IDs, usernames, vCards and group IDs are not 1:1 addresses.
const phone = z.string().regex(/^[1-9]\d{4,14}$/u);
const bsuid = z.string().regex(/^[A-Z]{2}\.[A-Za-z0-9]{1,128}$/u);
const hintSchema = z.object({ wa_id: z.unknown().optional(), user_id: z.unknown().optional() });
const providerContact = z.object({
  wa_id: z.string().min(1).max(80).optional(),
  user_id: bsuid.optional(),
  profile: z.object({ name: z.string().optional() }).optional(),
});

export const inboundMessage = z.object({
  id: z.string().min(1).max(120),
  type: z.string().min(1),
  from: phone.optional(),
  from_user_id: bsuid.optional(),
  group_id: z.never().optional(),
  text: z.object({ body: z.string() }).optional(),
  system: z.object({
    type: z.string(), previous_user_id: bsuid.optional(), user_id: bsuid.optional(),
    wa_id: phone.optional(),
  }).optional(),
});

export const receipt = z.object({
  recipient_type: z.literal("individual").optional(),
  recipient_participant_id: z.never().optional(),
  recipient_id: phone.optional(),
  recipient_user_id: bsuid.optional(),
  group_id: z.never().optional(),
});

export type Identity = {
  phone: string | null;
  bsuid: string | null;
  name: string | null;
};

export function identityConflict(): never {
  throw new AppError(409, "WHATSAPP_IDENTITY_CONFLICT", "Não foi possível confirmar o destinatário do WhatsApp");
}

// Bind by a shared identifier, never by array position or profile name.
// A contacts-only BSUID is unambiguous only in a single-event change.
export function readIdentity(
  number: string | undefined,
  userId: string | undefined,
  rawContacts: unknown[],
  singleEvent: boolean,
): Identity {
  const matches: z.infer<typeof providerContact>[] = [];
  for (const raw of rawContacts) {
    const result = hintSchema.safeParse(raw);
    if (!result.success) continue;
    const hint = result.data;
    if ((number && number === hint.wa_id) || (userId && userId === hint.user_id) ||
        (!number && !userId && singleEvent && rawContacts.length === 1)) {
      matches.push(providerContact.parse(raw));
    }
  }
  const contact = matches[0];
  if ((rawContacts.length && matches.length !== 1) ||
      (userId && contact?.user_id && userId !== contact.user_id) ||
      (!number && !userId && !contact?.user_id)) identityConflict();
  const name = contact?.profile?.name?.trim();
  return {
    // wa_id may differ from the phone. Trust only from / recipient_id for E.164.
    phone: number ?? null,
    bsuid: userId ?? contact?.user_id ?? null,
    name: name ? [...name].slice(0, 160).join("") : null,
  };
}

export const addressSelect = {
  whatsappUserId: true, whatsappBsuid: true, whatsappBsuidWabaId: true,
  whatsappIdentityReview: true, phoneE164: true,
} as const;

type Address = {
  whatsappUserId: string | null;
  whatsappBsuid: string | null;
  whatsappBsuidWabaId: string | null;
  whatsappIdentityReview: boolean;
  phoneE164: string | null;
};

export function metaDestination(value: string): { to: string } | { recipient: string } {
  if (bsuid.safeParse(value).success) return { recipient: value };
  if (phone.safeParse(value).success) return { to: value };
  return identityConflict();
}

// Once bound, prefer the portfolio address even if a historical phone is on file.
export function destination(contact: Address, waba: string): string {
  if (contact.whatsappIdentityReview) {
    throw new AppError(409, "WHATSAPP_IDENTITY_REVIEW", "Identidade do WhatsApp em revisão. Envio suspenso.");
  }
  if (contact.phoneE164 && contact.phoneE164 !== "+" + contact.whatsappUserId) identityConflict();
  if (contact.whatsappUserId != null && !phone.safeParse(contact.whatsappUserId).success) identityConflict();
  if (contact.whatsappBsuid != null) {
    if (contact.whatsappBsuidWabaId !== waba || !bsuid.safeParse(contact.whatsappBsuid).success) identityConflict();
    return contact.whatsappBsuid;
  }
  if (contact.whatsappBsuidWabaId != null || !contact.whatsappUserId) identityConflict();
  return contact.whatsappUserId;
}

export function checkIdentity(contact: Address, identity: Identity, waba: string, allowNew = false) {
  const target = destination(contact, waba);
  const { phone: number, bsuid: userId } = identity;
  const samePhone = number !== null && number === contact.whatsappUserId;
  const sameBsuid = userId !== null && userId === contact.whatsappBsuid;
  if ((!samePhone && !sameBsuid) ||
      (number && !samePhone && (!allowNew || contact.whatsappUserId !== null)) ||
      (userId && !sameBsuid && (!allowNew || contact.whatsappBsuid !== null))) {
    identityConflict();
  }
  return target;
}
