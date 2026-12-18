/**
 * Every route that reads a request body must cap it by the bytes that arrive.
 * `content-length` is the caller's to choose: it can be absent, or lie. A body
 * of no declared length used to be read to the end whatever the route
 * intended, and inside a Durable Object that body is also what lands in
 * SQLite.
 *
 * The observation is the stream itself: a body the route refuses should not be
 * pulled past its cap, so `seen.pulled` stays near the cap instead of running
 * to the whole body.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { handleAuthRoute } from "../../src/auth-routes";
import type { Env } from "../../src/env";

const AUTH_USER_HEADER = "x-zeron-auth-user";
const edgeEnv = { ...(env as unknown as Env), WORKOS_API_KEY: "sk_test" };

/** A JSON body of `filler` bytes between `prefix` and `suffix`, streamed a
 * chunk at a time, saying how many bytes were actually pulled. No
 * `content-length`: this is the chunked case a caller picks for free. */
const streamed = (prefix: string, filler: number, suffix: string, chunk = 64 * 1024) => {
  const seen = { pulled: 0 };
  const encode = (s: string) => new TextEncoder().encode(s);
  const head = encode(prefix);
  const tail = encode(suffix);
  let stage: "head" | "filler" | "tail" | "done" = "head";
  let left = filler;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (stage === "head") {
        stage = "filler";
        seen.pulled += head.byteLength;
        controller.enqueue(head);
        return;
      }
      if (stage === "filler" && left > 0) {
        const n = Math.min(chunk, left);
        left -= n;
        seen.pulled += n;
        controller.enqueue(new Uint8Array(n).fill(0x61));
        return;
      }
      if (stage === "filler") stage = "tail";
      if (stage === "tail") {
        stage = "done";
        seen.pulled += tail.byteLength;
        controller.enqueue(tail);
        return;
      }
      controller.close();
    }
  });
  return { seen, body };
};

const post = (url: string, body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
    duplex: "half"
  } as RequestInit);

const MIB = 1024 * 1024;

describe("pre-bearer auth routes cap their body", () => {
  /** `/auth/exchange` and `/auth/refresh` run before any bearer exists, so an
   * anonymous caller reaches them. */
  const cases = [
    { path: "/auth/exchange", field: "code" },
    { path: "/auth/refresh", field: "refreshToken" }
  ];

  for (const { path, field } of cases) {
    it(`${path} refuses a body past its cap without reading it`, async () => {
      const { seen, body } = streamed(`{"${field}":"`, 8 * MIB, `"}`);
      const url = new URL(`https://edge.test${path}`);
      const answer = (await handleAuthRoute(post(url.toString(), body), edgeEnv, url))!;
      expect(answer.status).toBe(413);
      expect(await answer.json()).toMatchObject({ error: "too_large" });
      // The cap is 64 KiB: nowhere near the 8 MiB that was on offer.
      expect(seen.pulled).toBeLessThan(MIB);
    });
  }
});

const registry = (name: string) => env.REGISTRY_ROOMS.get(env.REGISTRY_ROOMS.idFromName(name));
const device = (name: string) => env.DEVICE_ROOMS.get(env.DEVICE_ROOMS.idFromName(name));
const H = { [AUTH_USER_HEADER]: "owner" };

/** A device room claimed by `owner`, which is what every sidecar and nudge
 * write asks for first. */
const claimedDevice = async (name: string) => {
  const room = device(name);
  const claim = await room.fetch("https://device/claim", { method: "POST", headers: H });
  expect(claim.status).toBe(200);
  return room;
};

describe("a Durable Object route caps its body", () => {
  it("/push-target takes a token, not a payload", async () => {
    const room = registry(`reg1/org/${crypto.randomUUID()}`);
    const { seen, body } = streamed(`{"token":"`, 8 * MIB, `","environment":"production"}`);
    const answer = await room.fetch(
      post("https://registry/push-target?device=ios-1", body, H)
    );
    expect(answer.status).toBe(413);
    expect(seen.pulled).toBeLessThan(MIB);
  });

  it("/push caps at the frame budget the socket path already enforces", async () => {
    const room = registry(`reg1/org/${crypto.randomUUID()}`);
    const { seen, body } = streamed(`{"batch":"b","ops":["`, 8 * MIB, `"]}`);
    const answer = await room.fetch(post("https://registry/push?device=mac", body, H));
    expect(answer.status).toBe(413);
    // The 2 MiB cap plus at most the one chunk that was in flight over it —
    // nowhere near the 8 MiB on offer.
    expect(seen.pulled).toBeLessThan(2 * MIB + 128 * 1024);
  });

  it("/sidecar/{name} refuses a slot bigger than its cap", async () => {
    const room = await claimedDevice(`d2/${crypto.randomUUID()}`);
    const { seen, body } = streamed(`{"repos":["`, 8 * MIB, `"]}`);
    const answer = await room.fetch(post("https://device/sidecar/repos", body, H));
    expect(answer.status).toBe(413);
    // (A JSON string of 8 MiB is legal input; only its size is wrong.)
    expect(seen.pulled).toBeLessThan(5 * MIB);
  });

  it("/nudge takes a chat id, not a payload", async () => {
    const room = await claimedDevice(`d2/${crypto.randomUUID()}`);
    const { seen, body } = streamed(`{"chatId":"`, 8 * MIB, `"}`);
    const answer = await room.fetch(post("https://device/nudge", body, H));
    expect(answer.status).toBe(413);
    expect(seen.pulled).toBeLessThan(MIB);
  });
});
