import { z } from "zod";

// Node clamps invalid or overflowing deadlines to 1ms.
export function isBridgeTimeout(timeoutMs: number): boolean {
  return Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647;
}

export const CookieSchema = z.object({
  name: z.string(),
  value: z.string(),
  domain: z.string(),
  path: z.string(),
  expires: z.number().optional(),
  httpOnly: z.boolean().optional(),
  secure: z.boolean().optional(),
  sameSite: z.enum(["Lax", "Strict", "None", "unspecified"]).optional(),
});
export type Cookie = z.infer<typeof CookieSchema>;

export const RequestSchema = z.discriminatedUnion("type", [
  z.object({ id: z.string().min(1), type: z.literal("ping") }),
  z.object({ id: z.string().min(1), type: z.literal("cookies.pull"), domain: z.string().min(1) }),
]);
export type Request = z.infer<typeof RequestSchema>;

export const ResponseSchema = z.discriminatedUnion("ok", [
  z.object({ id: z.string(), ok: z.literal(true), result: z.unknown() }),
  z.object({ id: z.string(), ok: z.literal(false), error: z.string() }),
]);
export type Response = z.infer<typeof ResponseSchema>;

// Distributive Omit so the union is preserved (not collapsed into an intersection).
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
export type RequestBody = DistributiveOmit<Request, "id">;

export type BridgeHandlers = {
  ping?: () => Promise<unknown> | unknown;
  cookiesPull?: (domain: string) => Promise<Cookie[]> | Cookie[];
};
