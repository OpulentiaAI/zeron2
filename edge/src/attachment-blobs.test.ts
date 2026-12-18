import { describe, expect, it } from "vitest";
import { attachmentKey, handleAttachmentBlob } from "./attachment-blobs";
import type { Env } from "./env";

/** An in-memory R2 bucket: what was stored, by key, in real bytes. */
const bucket = () => {
  const objects = new Map<string, Uint8Array>();
  // The route stores a stream today and bytes once the body is measured, so
  // the fake takes either and keeps what actually arrived.
  const bytesOf = async (value: unknown): Promise<Uint8Array> => {
    if (value instanceof ReadableStream) return new Uint8Array(await new Response(value).arrayBuffer());
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    return new Uint8Array(0);
  };
  const r2 = {
    put: async (key: string, value: unknown) => {
      objects.set(key, await bytesOf(value));
      return {};
    },
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, bytes]) => ({ key, size: bytes.byteLength })),
      truncated: false
    }),
    get: async (key: string) => {
      const bytes = objects.get(key);
      if (!bytes) return null;
      return { size: bytes.byteLength, body: new Response(bytes).body };
    },
    head: async (key: string) => {
      const bytes = objects.get(key);
      return bytes ? { size: bytes.byteLength } : null;
    },
    delete: async (key: string) => {
      objects.delete(key);
    }
  };
  return { objects, r2: r2 as unknown as R2Bucket };
};

const store = (quotaBytes: number) => {
  const { objects, r2 } = bucket();
  const env = {
    BLOBS: r2,
    REGISTRY_ROOMS: {} as Env["REGISTRY_ROOMS"],
    ATTACHMENT_QUOTA_BYTES: String(quotaBytes),
    ATTACHMENT_QUOTA_OBJECTS: "10"
  };
  return { objects, env };
};

/** A user bearer: the registry host gate only applies to runners. */
const auth = { userId: "user1", sessionId: "s1" };

const upload = (body: Uint8Array, declared: number): Request =>
  new Request("https://edge/blob/chat1/attachments/upload1", {
    method: "PUT",
    body,
    headers: { "content-length": String(declared) },
    duplex: "half"
  } as RequestInit);

const put = (env: ReturnType<typeof store>["env"], request: Request) =>
  handleAttachmentBlob(request, env, { ...auth, kind: "user" }, "chat1", "upload1");

describe("attachment upload quota", () => {
  it("counts the bytes that arrived, not the length the header promised", async () => {
    const { objects, env } = store(1000);
    const body = new Uint8Array(64 * 1024).fill(7);
    // 64 KiB sent as 4 bytes: under the quota as declared, far over it as sent.
    const reply = await put(env, upload(body, 4));
    expect(reply.status).toBe(507);
    expect(await reply.json()).toMatchObject({ error: "quota_exceeded" });
    expect(objects.size).toBe(0);
  });

  it("stores a body that fits and reports its real size", async () => {
    const { objects, env } = store(1024 * 1024);
    const body = new Uint8Array(300).fill(3);
    const reply = await put(env, upload(body, 10));
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ ok: true, bytes: 300 });
    expect(objects.get(attachmentKey("user1", "chat1", "upload1"))?.byteLength).toBe(300);
  });

  it("refuses a body past the attachment cap whatever it declared", async () => {
    const { objects, env } = store(1024 * 1024 * 1024);
    const body = new Uint8Array(33 * 1024 * 1024).fill(1);
    const reply = await put(env, upload(body, 0));
    expect(reply.status).toBe(413);
    expect(await reply.json()).toMatchObject({ error: "too_large" });
    expect(objects.size).toBe(0);
  });
});
