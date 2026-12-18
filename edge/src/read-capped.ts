/** A request body read no further than a cap: what a route that refuses
 * large bodies reads with, so a refused one costs neither side its bytes. */

/** A request's body, if it's at most `max` bytes (none: past it). A declared
 * length past it is refused before a byte is read; a body of no declared
 * length is read until it passes `max`, and no further. */
export const readCapped = async (request: Request, max: number): Promise<Uint8Array | undefined> => {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > max) {
    request.body?.cancel().catch(() => {});
    return undefined;
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      reader.cancel().catch(() => {});
      return undefined;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
};

/** A capped JSON read's outcome: the value, a body past the cap, or a body
 * that arrived whole and didn't parse. */
export type CappedJson =
  | { ok: true; value: unknown }
  | { ok: false; reason: "too_large" | "bad_json" };

/** A request's JSON body, read under `max` bytes. The cap is on the bytes
 * that arrive — not on what `content-length` claims (a body may declare 5 and
 * send 50 MB, or declare nothing at all) and not on the decoded string's
 * `length` (UTF-16 code units, which a body of astral characters halves). */
export const readJsonCapped = async (request: Request, max: number): Promise<CappedJson> => {
  const bytes = await readCapped(request, max);
  if (!bytes) return { ok: false, reason: "too_large" };
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
  } catch {
    return { ok: false, reason: "bad_json" };
  }
};
