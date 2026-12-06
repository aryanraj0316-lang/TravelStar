import { z } from 'zod';

export const upiIdSchema = z.string().trim().regex(/^[a-z0-9._-]{2,256}@[a-z0-9]{2,64}$/i, 'Enter a UPI ID such as name@bank.');
