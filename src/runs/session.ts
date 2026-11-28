import { z } from 'zod';

/** Host identity, not a process ancestor: desktop chats can share every ancestor. */
export const codexSessionSchema = z.object({ host: z.literal('codex'), id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) }).strict();
