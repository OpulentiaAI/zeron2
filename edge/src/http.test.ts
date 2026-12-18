import { describe, expect, it } from "vitest";
import { readJsonBody } from "./http";

/** A body `size` bytes long, a chunk at a time, saying how much was pulled. */
const counted = (size: number, chunk = 64 * 1024) => {
  const seen = { pulled: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (seen.pulled >= size) return controller.close();
      const n = Math.min(chunk, size - seen.pulled);
      seen.pulled += n;
      controller.enqueue(new Uint8Array(n).fill(65));
    }
  });
  return { body, seen };
};

/** A body sent with whatever `content-length` the caller claims (or none). */
const post = (body: BodyInit, length?: number): Request =>
  new Request("https://edge/runner/enroll", {
    method: "POST",
    body,
    headers: length === undefined ? {} : { "content-length": String(length) },
    // (A stream body: Node's fetch asks for this.)
    duplex: "half"
  } as RequestInit);

describe("readJsonBody", () => {
  it("reads no further than the cap, whatever the body declares", async () => {
    // A chunked body names no length at all: the header reads as 0, so only
    // the read itself can stop at the cap.
    const cap = 1024 * 1024;
    const { body, seen } = counted(40 * 1024 * 1024);
    expect(await readJsonBody(post(body), cap)).toBeUndefined();
    expect(seen.pulled).toBeLessThan(cap + 4 * 64 * 1024);
  });

  it("counts bytes, not UTF-16 code units", async () => {
    // 4,000 emoji: 8,000 UTF-16 code units but 16,000 UTF-8 bytes. Declaring
    // the code-unit count (and so claiming half the real size) used to buy a
    // body twice the cap; the second number is the bytes it really sent.
    const body = new TextEncoder().encode(JSON.stringify({ emoji: "😀".repeat(4000) }));
    expect(body.byteLength).toBeGreaterThan(12_000);
    expect(await readJsonBody(post(body, 8_020), 12_000)).toBeUndefined();
  });

  it("reads a body within the cap whole, declared or not", async () => {
    const value = { orgId: "org1", userId: "user1" };
    const body = new TextEncoder().encode(JSON.stringify(value));
    expect(await readJsonBody(post(body, body.byteLength), 4096)).toEqual(value);
    expect(await readJsonBody(post(body), 4096)).toEqual(value);
  });

  it("refuses a malformed body and an empty one", async () => {
    const bad = new TextEncoder().encode("{not json");
    expect(await readJsonBody(post(bad, bad.byteLength), 4096)).toBeUndefined();
    expect(await readJsonBody(post(new Uint8Array(0), 0), 4096)).toBeUndefined();
  });
});
