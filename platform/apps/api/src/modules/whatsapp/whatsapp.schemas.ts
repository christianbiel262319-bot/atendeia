import { z } from "zod";

export const connectWhatsAppSchema = z.object({
  phoneNumberId: z.string().trim().regex(/^\d{5,80}$/u),
  businessAccountId: z.string().trim().regex(/^\d{5,80}$/u),
  accessToken: z.string().trim().min(20).max(2048),
});

const webhookValueSchema = z.object({
  metadata: z.object({ phone_number_id: z.string().min(1) }),
  messages: z.array(z.object({ id: z.string().min(1).max(120) }).passthrough()).optional(),
  statuses: z
    .array(
      z
        .object({
          id: z.string().min(1).max(120),
          status: z.string().min(1).max(16),
          timestamp: z.string().regex(/^\d{1,14}$/u).optional(),
        })
        .passthrough(),
    )
    .optional(),
}).passthrough();

export const metaWebhookSchema = z.object({
  object: z.literal("whatsapp_business_account"),
  entry: z.array(
    z.object({
      id: z.string(),
      changes: z.array(
        z.object({
          field: z.string(),
          value: webhookValueSchema,
        }),
      ),
    }),
  ),
});
