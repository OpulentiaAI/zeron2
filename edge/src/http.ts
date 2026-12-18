/** Small HTTP helpers shared by the Cloud/vault route modules. */
import { readCapped } from "./read-capped";

export const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" }
  });

/** `{error, message}` — the error envelope of the Cloud/vault HTTP contract. */
export const jsonError = (status: number, error: string, message: string): Response =>
  json({ error, message }, status);

/**
 * Parse a JSON body of at most `maxBytes`; `undefined` for oversized or
 * malformed input. Several of these routes are reachable without a bearer
 * (`/runner/*`), so the size cap applies before any parsing.
 *
 * The cap is on the bytes that arrive, not on what `content-length` claims
 * (a body may declare 5 and send 50 MB, or declare nothing at all) and not on
 * the decoded string's `length` (UTF-16 code units, which a body of astral
 * characters halves). `readCapped` stops at `maxBytes` either way.
 */
export const readJsonBody = async (request: Request, maxBytes: number): Promise<unknown> => {
  const bytes = await readCapped(request, maxBytes);
  if (!bytes) return undefined;
  let text: string;
  try {
    text = new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};
