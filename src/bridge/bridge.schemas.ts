import { z } from 'zod';

/** Message delivered by wa-bridge. Keep in sync with `inboundMessage` in wa-bridge/whatsapp.go. */
export const inboundMessageSchema = z.object({
  id: z.string().min(1),
  chat: z.string().min(1),
  sender: z.string().regex(/^\d+$/),
  senderName: z.string().max(200).optional(),
  text: z.string().max(20_000),
  kind: z.enum(['text', 'image', 'audio', 'document', 'unknown']),
  timestamp: z.number().int(),
  quotedId: z.string().max(200).optional(),
  /** Text or caption of the quoted message, when the platform sends it along. */
  quotedText: z.string().max(20_000).optional(),
  /** Who wrote the quoted message: "owner", "bot" or a display name. */
  quotedFrom: z.string().max(200).optional(),
  media: z
    .object({
      path: z.string().optional(),
      mime: z.string().max(200),
      fileName: z.string().max(500).optional(),
      seconds: z.number().int().nonnegative().optional(),
      voice: z.boolean().optional(),
      error: z.string().max(200).optional(),
    })
    .optional(),
});

export type InboundMessage = z.infer<typeof inboundMessageSchema>;
