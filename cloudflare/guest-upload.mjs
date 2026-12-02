import { createOrder } from "./order-store.mjs";

const MAX_BYTES = 15 * 1024 * 1024;
const PENDING_MS = 15 * 60 * 1000;
const PER_IP_LIMIT = { count: 5, window: 60 * 60 * 1000 };
const TOTAL_LIMIT = { count: 48, window: 24 * 60 * 60 * 1000 };
const ATTEMPT = /^[a-f0-9]{64}$/;
const PNG_HEADER = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
export const GUEST_UPLOAD_PATH = "/api/customer/upload";
export const GUEST_TURNSTILE_ACTION = "beaver-guest-upload";

export function guestUploadReady(env) {
  return env?.BEAVER_GUEST_UPLOAD_ENABLED === "true"
    && /^[a-z0-9_-]{8,100}$/i.test(env?.BEAVER_GUEST_SITE_KEY ?? "")
    && typeof env?.BEAVER_GUEST_TURNSTILE_SECRET === "string"
    && env.BEAVER_GUEST_TURNSTILE_SECRET.trim() !== ""
    && Boolean(env?.UPLOAD_DB && env?.BEAVER_BUCKET);
}

async function sha256(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function verifyGuestChallenge({ secret, token, hostname, ip }) {
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({ secret, response: token, remoteip: ip }),
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
    const data = res.ok ? await res.json() : null;
    return data?.success === true && data?.hostname === hostname && data?.action === GUEST_TURNSTILE_ACTION;
  } catch {
    return false;
  }
}

async function takeQuota(db, bucket, now, limit) {
  const result = await db.prepare(`
    INSERT INTO beaver_rate_limits (bucket, window_start_ms, count) VALUES (?, ?, 1)
    ON CONFLICT(bucket) DO UPDATE SET
      count = CASE WHEN excluded.window_start_ms - window_start_ms >= ? THEN 1 ELSE count + 1 END,
      window_start_ms = CASE WHEN excluded.window_start_ms - window_start_ms >= ? THEN excluded.window_start_ms ELSE window_start_ms END
    WHERE excluded.window_start_ms - window_start_ms >= ? OR count < ?
  `).bind(bucket, now, limit.window, limit.window, limit.window, limit.count).run();
  return result.meta.changes === 1;
}

function imageHeaderStatus(bytes) {
  if (bytes.length < 33 || !PNG_HEADER.every((byte, index) => byte === bytes[index])) return 415;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width < 4 || height < 4) return 422;
  if (width * height > 8_000_000) return 413;
  return 200;
}

export function createGuestUpload({ commit, readBytes, reply, clock, verifyChallenge = verifyGuestChallenge }) {
  const fail = (status, error) => reply(status, {ok: false, error});

  return async (request, env, url) => {
    if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
    if (request.headers.get("Origin") !== url.origin) return fail(403, "ORIGIN_REQUIRED");
    if (request.headers.get("Content-Type") !== "image/png") return fail(415, "PNG_REQUIRED");
    const key = request.headers.get("X-Beaver-Attempt") ?? "";
    const providedSha = request.headers.get("X-Beaver-Sha256") ?? "";
    const ip = request.headers.get("CF-Connecting-IP") || (env.BEAVER_ALLOW_LOCALHOST_ORIGIN === "true" ? "127.0.0.1" : "");
    if (!ATTEMPT.test(key) || !ATTEMPT.test(providedSha) || !ip || ip.length > 45) {
      return fail(400, "INVALID_UPLOAD");
    }

    // The order ID cannot be used to derive the session capability.
    const [orderHash, sessionHash] = await Promise.all([
      sha256("beaver/guest/order/" + key),
      sha256("beaver/guest/session/" + key),
    ]);
    const orderId = "ord_" + orderHash.slice(0, 24);
    const sessionId = "ups_" + sessionHash.slice(0, 32);
    const stagingKey = `staging/guest/${orderId}/${sessionId}.png`;
    const db = env.UPLOAD_DB;
    const getSession = () => db.prepare(
      "SELECT status, sha256, expires_at_ms, staging_key FROM beaver_upload_sessions WHERE session_id = ? AND order_id = ?"
    ).bind(sessionId, orderId).first();
    const timestamp = clock();
    const commitRequest = () => new Request(url.origin + "/api/orders/" + orderId + "/upload-sessions/" + sessionId + "/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
      body: JSON.stringify({ client_sha256: providedSha }),
    });

    try {
      let existing = await getSession();
      if (existing && (existing.sha256 !== providedSha || existing.staging_key !== stagingKey)) {
        return fail(409, "UPLOAD_ATTEMPT_MISMATCH");
      }
      if (existing && existing.status !== "PENDING") return await commit(commitRequest(), env, orderId, sessionId);
      if (existing && existing.expires_at_ms <= timestamp) return fail(410, "SESSION_EXPIRED");

      if (!existing) {
        const token = request.headers.get("X-Beaver-Challenge") ?? "";
        if (!token || token.length > 2048 || !await verifyChallenge({
          secret: env.BEAVER_GUEST_TURNSTILE_SECRET, token, hostname: url.hostname, ip,
        })) return fail(403, "CHECK_REQUIRED");

        const ipBucket = "guest-ip:" + await sha256(ip);
        if (!await takeQuota(db, ipBucket, timestamp, PER_IP_LIMIT) ||
            !await takeQuota(db, "guest-global", timestamp, TOTAL_LIMIT)) return fail(429, "GUEST_LIMIT");
      }

      let upload = await readBytes(request, MAX_BYTES);
      if (upload.error) return fail(upload.error, upload.error === 413 ? "FILE_SIZE_OUT_OF_RANGE" : "PNG_REQUIRED");
      const header = imageHeaderStatus(upload.bytes);
      if (header !== 200) return fail(header, header === 415 ? "PNG_REQUIRED" : "PNG_DIMENSIONS_OUT_OF_RANGE");
      if (await sha256(upload.bytes) !== providedSha) return fail(422, "SHA256_MISMATCH");

      if (!existing) {
        const initialUpload = db.prepare(`
          INSERT INTO beaver_upload_sessions
            (session_id, order_id, target, staging_key, status, max_bytes, expires_at_ms, created_at_ms, updated_at_ms, sha256)
          VALUES (?, ?, 'board', ?, 'PENDING', ?, ?, ?, ?, ?)
        `).bind(sessionId, orderId, stagingKey, upload.bytes.length, timestamp + PENDING_MS, timestamp, timestamp, providedSha);
        try {
          await createOrder(env, { createdBy: "guest", orderId, initialUpload, now: timestamp });
        } catch (error) {
          // The order, slots and session are created together. A lost acknowledgement or
          // concurrent retry can only resume the same attempt with exactly the same bytes.
          existing = await getSession();
          if (!existing) throw error;
          if (existing.sha256 !== providedSha || existing.staging_key !== stagingKey) return fail(409, "UPLOAD_ATTEMPT_MISMATCH");
          if (existing.status !== "PENDING") return await commit(commitRequest(), env, orderId, sessionId);
        }
      }

      await env.BEAVER_BUCKET.put(stagingKey, upload.bytes, {
        onlyIf: new Headers({ "If-None-Match": "*" }),
        httpMetadata: { contentType: "image/png" },
      });
      upload = null;
      return await commit(commitRequest(), env, orderId, sessionId);
    } catch {
      return fail(503, "UPLOAD_RETRY_SAME_FILE");
    }
  };
}
