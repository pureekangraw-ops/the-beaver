// Chat-to-R2 upload contract. D1 is the session authority; the R2 staging key is
// writable by anyone holding the presigned PUT URL until that URL expires.
// An immutable accepted key is created only after validating the actual bytes.

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SESSION_RE = /^ups_[0-9a-f]{32}$/;
const SHA_RE = /^[0-9a-f]{64}$/i;
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_BYTES = 15 * 1024 * 1024;
const MAX_TTL = 900;
// The underscore prefix cannot be an order ID in a legacy staging key.
const PRIVATE_STAGING_PREFIX = "staging/_owner/";
export const isPrivateUploadSession = (row) => row.staging_key.startsWith(PRIVATE_STAGING_PREFIX);

function response(data, status = 200, extraHeaders = {}) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function error(status, code, extra = {}) {
  return response({ ok: false, error: code, ...extra }, status);
}

function validInt(n, lo, hi) {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= lo && n <= hi;
}

function validSignature(data) {
  return data.length >= 8 && PNG_MAGIC.every((byte, i) => data[i] === byte);
}

function toHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256(bytes) {
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
}

async function one(db, id) {
  return db.prepare("SELECT * FROM beaver_upload_sessions WHERE session_id = ?").bind(id).first();
}

async function updateRejected(env, id, code, now) {
  await env.UPLOAD_DB.prepare(
    "UPDATE beaver_upload_sessions SET status = 'REJECTED', error_code = ?, updated_at_ms = ? WHERE session_id = ? AND status = 'VERIFYING'"
  ).bind(code, now, id).run();
}

function workspacePath(orderId) {
  return `/o/${encodeURIComponent(orderId)}`;
}

// Required adapters must be provided by the host application:
// authorizeCreate({ request, env, orderId, target, assetId }) -> true | false
// verifyImageBytes({ env, bytes, target, assetId, orderId }) -> void (throws { status, code } on invalid PNG)
// registerAcceptedSource({ env, sessionId, orderId, target, assetId,
//   key, sha256, size }) -> { receiptId: string }
// registerAcceptedSource MUST be idempotent by sessionId.
// signPutUrl(env, { key, ttlSeconds }) -> string
export function createUploadRoutes({
  authorizeCreate,
  verifyImageBytes,
  registerAcceptedSource,
  signPutUrl,
  checkRateLimit,
  clock = () => Date.now(),
  newId = () => crypto.randomUUID().replace(/-/g, ""),
}) {
  if (typeof signPutUrl !== "function") throw new TypeError("Missing R2 signing adapter");

  async function enforceLimit(request, env, action, scopeKey) {
    if (typeof checkRateLimit !== "function") return null;
    const result = await checkRateLimit({ request, env, action, scopeKey, now: clock() });
    if (result && result.allowed === false) {
      return error(429, "RATE_LIMITED", { retry_after: result.retryAfter || 60 });
    }
    return null;
  }

  async function create(request, env, orderId, { privateUpload = false } = {}) {
    if (!ID_RE.test(orderId)) return error(400, "INVALID_ORDER_ID");
    const limited = await enforceLimit(request, env, "create_session", orderId);
    if (limited) return limited;

    let body;
    try { body = await request.json(); } catch { return error(400, "INVALID_JSON"); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return error(400, "INVALID_BODY");

    const target = body.target;
    const assetId = target === "asset" ? body.asset_id : null;
    if (!(["board", "asset"].includes(target))) return error(400, "INVALID_TARGET");
    if (target === "asset" && (typeof assetId !== "string" || !ID_RE.test(assetId))) return error(400, "INVALID_ASSET_ID");
    if (target === "board" && body.asset_id != null) return error(400, "UNEXPECTED_ASSET_ID");
    if (body.expected_mime != null && body.expected_mime !== "image/png") return error(400, "INVALID_MIME");

    const maxBytes = body.max_bytes ?? MAX_BYTES;
    const ttlSeconds = body.ttl_seconds ?? MAX_TTL;
    if (!validInt(maxBytes, 1, MAX_BYTES)) return error(400, "INVALID_MAX_BYTES");
    if (!validInt(ttlSeconds, 60, MAX_TTL)) return error(400, "INVALID_TTL");
    if (typeof authorizeCreate !== "function") return error(503, "ORDER_AUTH_ADAPTER_MISSING");

    let authorized = false;
    try { authorized = (await authorizeCreate({ request, env, orderId, target, assetId })) === true; }
    catch { return error(503, "ORDER_AUTH_UNAVAILABLE"); }
    if (!authorized) return error(403, "ORDER_ACCESS_DENIED");

    let origin;
    try {
      const configured = new URL(privateUpload ? env.BEAVER_WEB_ORIGIN : env.BEAVER_UPLOAD_ORIGIN);
      const localhostHttp = configured.protocol === "http:"
        && (configured.hostname === "127.0.0.1" || configured.hostname === "localhost")
        && env.BEAVER_ALLOW_LOCALHOST_ORIGIN === "true";
      if ((configured.protocol !== "https:" && !localhostHttp) || configured.username || configured.password || configured.pathname !== "/") {
        throw new Error("Invalid upload origin");
      }
      origin = configured.origin;
    } catch { return error(503, "UPLOAD_WEB_ORIGIN_NOT_CONFIGURED"); }

    const sessionId = `ups_${newId()}`;
    if (!SESSION_RE.test(sessionId)) return error(500, "SESSION_ID_GENERATION_FAILED");
    const now = clock();
    const expires = now + ttlSeconds * 1000;
    const slot = target === "board" ? "board" : `asset-${assetId}`;
    const stagingPrefix = privateUpload ? PRIVATE_STAGING_PREFIX : "staging/";
    const stagingKey = `${stagingPrefix}${orderId}/${slot}-${sessionId}.png`;
    await env.UPLOAD_DB.prepare(`
      INSERT INTO beaver_upload_sessions
        (session_id, order_id, target, asset_id, staging_key, status,
         max_bytes, expires_at_ms, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?)
    `).bind(sessionId, orderId, target, assetId, stagingKey, maxBytes, expires, now, now).run();

    // Do NOT send the signed R2 PUT URL into the chat or store it in D1.
    return response({
      ok: true, session_id: sessionId, order_id: orderId,
      target, asset_id: assetId,
      upload_page_url: privateUpload ? `${origin}${workspacePath(orderId)}/upload` : `${origin}/u/${sessionId}`,
      expires_at: new Date(expires).toISOString(), status: "PENDING",
    }, 201);
  }

  async function read(request, env, sessionId, { privateAccess = false } = {}) {
    if (!SESSION_RE.test(sessionId)) return error(404, "UNKNOWN_SESSION");
    const limited = await enforceLimit(request, env, "read_session", sessionId);
    if (limited) return limited;

    const row = await one(env.UPLOAD_DB, sessionId);
    if (!row || (isPrivateUploadSession(row) && !privateAccess)) return error(410, "SESSION_NOT_FOUND_OR_EXPIRED");
    const base = {
      ok: true, session_id: row.session_id, order_id: row.order_id,
      target: row.target, asset_id: row.asset_id, max_bytes: row.max_bytes,
      expires_at: new Date(row.expires_at_ms).toISOString(), status: row.status,
    };
    if (row.status === "REJECTED") return error(410, row.error_code || "SESSION_REJECTED");
    if (row.status === "REGISTERED") {
      return response({
        ...base,
        receipt_id: row.receipt_id,
        sha256: row.sha256,
        workspace_path: workspacePath(row.order_id),
      });
    }
    if (row.status !== "PENDING") return response(base);
    const ttl = Math.ceil((row.expires_at_ms - clock()) / 1000);
    if (ttl <= 0) return error(410, "SESSION_EXPIRED");
    if (row.staging_key.startsWith("staging/guest/")) return response(base);
    const url = await signPutUrl(env, { key: row.staging_key, ttlSeconds: Math.min(MAX_TTL, ttl) });
    return response({ ...base, presigned_put_url: url, required_headers: { "Content-Type": "image/png" } });
  }

  async function register(env, row) {
    const now = clock();
    const claimed = await env.UPLOAD_DB.prepare(`
      UPDATE beaver_upload_sessions SET status = 'REGISTERING', updated_at_ms = ?
      WHERE session_id = ? AND status = 'COMMITTED'
    `).bind(now, row.session_id).run();
    if (claimed.meta.changes !== 1) {
      const fresh = await one(env.UPLOAD_DB, row.session_id);
      if (fresh?.status === "REGISTERED") {
        return response({
          ok: true, session_id: row.session_id, order_id: row.order_id,
          status: "REGISTERED", sha256: fresh.sha256, receipt_id: fresh.receipt_id,
          workspace_path: workspacePath(row.order_id),
        });
      }
      return response({ ok: false, status: fresh?.status || "UNKNOWN", error: "REGISTRATION_IN_PROGRESS" }, 202, { "Retry-After": "3" });
    }
    if (typeof registerAcceptedSource !== "function") {
      await env.UPLOAD_DB.prepare("UPDATE beaver_upload_sessions SET status = 'COMMITTED', updated_at_ms = ? WHERE session_id = ? AND status = 'REGISTERING'")
        .bind(clock(), row.session_id).run();
      return error(503, "FACTORY_ADAPTER_MISSING", { status: "COMMITTED", retryable: true });
    }

    try {
      const receipt = await registerAcceptedSource({
        env, sessionId: row.session_id, orderId: row.order_id,
        target: row.target, assetId: row.asset_id,
        key: row.accepted_key, sha256: row.sha256, size: row.size_bytes,
      });
      if (!receipt || typeof receipt.receiptId !== "string" || !receipt.receiptId) {
        throw new Error("Factory did not acknowledge registration");
      }
      await env.UPLOAD_DB.prepare(`
        UPDATE beaver_upload_sessions
        SET status = 'REGISTERED', receipt_id = ?, updated_at_ms = ?
        WHERE session_id = ? AND status = 'REGISTERING'
      `).bind(receipt.receiptId, clock(), row.session_id).run();
      return response({
        ok: true, session_id: row.session_id, order_id: row.order_id,
        status: "REGISTERED", sha256: row.sha256, receipt_id: receipt.receiptId,
        workspace_path: workspacePath(row.order_id),
      });
    } catch {
      // Registration may have succeeded remotely before an ACK was lost.
      // The Factory adapter MUST deduplicate/replay safely by sessionId.
      await env.UPLOAD_DB.prepare("UPDATE beaver_upload_sessions SET status = 'COMMITTED', updated_at_ms = ? WHERE session_id = ? AND status = 'REGISTERING'")
        .bind(clock(), row.session_id).run();
      return error(503, "FACTORY_REGISTRATION_PENDING", { status: "COMMITTED", retryable: true });
    }
  }

  async function commit(request, env, orderId, sessionId, { privateAccess = false } = {}) {
    if (!ID_RE.test(orderId) || !SESSION_RE.test(sessionId)) return error(400, "INVALID_IDENTIFIERS");
    const limited = await enforceLimit(request, env, "commit_session", sessionId);
    if (limited) return limited;

    const row = await one(env.UPLOAD_DB, sessionId);
    if (!row || (isPrivateUploadSession(row) && !privateAccess)) return error(410, "SESSION_NOT_FOUND_OR_EXPIRED");
    if (row.order_id !== orderId) return error(403, "ORDER_MISMATCH");
    if (row.status === "REGISTERED") {
      return response({
        ok: true, session_id: sessionId, order_id: orderId,
        status: "REGISTERED", sha256: row.sha256, receipt_id: row.receipt_id,
        workspace_path: workspacePath(orderId),
      });
    }
    if (row.status === "COMMITTED") return register(env, row);
    if (["VERIFYING", "REGISTERING"].includes(row.status)) {
      return response({ ok: false, status: row.status, error: "SESSION_IN_PROGRESS" }, 202, { "Retry-After": "3" });
    }
    if (row.status !== "PENDING") return error(410, row.error_code || "SESSION_CLOSED");
    if (row.expires_at_ms <= clock()) return error(410, "SESSION_EXPIRED");

    let body;
    try { body = await request.json(); } catch { return error(400, "INVALID_JSON"); }
    const clientSha = body?.client_sha256;
    if (clientSha != null && (typeof clientSha !== "string" || !SHA_RE.test(clientSha))) {
      return error(400, "INVALID_CLIENT_SHA256");
    }

    const now = clock();
    const claimed = await env.UPLOAD_DB.prepare(`
      UPDATE beaver_upload_sessions
      SET status = 'VERIFYING', updated_at_ms = ?
      WHERE session_id = ? AND status = 'PENDING' AND expires_at_ms > ?
    `).bind(now, sessionId, now).run();
    if (claimed.meta.changes !== 1) {
      return response({ ok: false, status: "IN_PROGRESS", error: "SESSION_IN_PROGRESS" }, 202, { "Retry-After": "3" });
    }

    let failCode;
    let failStatus;
    try {
      const objectHead = await env.BEAVER_BUCKET.head(row.staging_key);
      if (!objectHead) { failCode = "OBJECT_NOT_UPLOADED"; failStatus = 400; }
      else if (!validInt(objectHead.size, 1, row.max_bytes)) { failCode = "FILE_SIZE_OUT_OF_RANGE"; failStatus = 413; }
      else {
        const object = await env.BEAVER_BUCKET.get(row.staging_key);
        if (!object) { failCode = "OBJECT_NOT_UPLOADED"; failStatus = 400; }
        else {
          const buffer = await object.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          if (!validInt(buffer.byteLength, 1, row.max_bytes)) { failCode = "FILE_SIZE_OUT_OF_RANGE"; failStatus = 413; }
          else if (!validSignature(bytes.subarray(0, Math.min(8, bytes.length)))) {
            failCode = "INVALID_PNG_SIGNATURE"; failStatus = 415;
          } else {
            const digest = await sha256(buffer);
            if (clientSha && digest !== clientSha.toLowerCase()) {
              failCode = "SHA256_MISMATCH"; failStatus = 422;
            } else {
              let imageCheckFailed = false;
              if (typeof verifyImageBytes === "function") {
                try {
                  await verifyImageBytes({ env, bytes, target: row.target, assetId: row.asset_id, orderId: row.order_id });
                } catch (err) {
                  failCode = err?.code || "INVALID_PNG_IMAGE";
                  failStatus = Number.isInteger(err?.status) ? err.status : 415;
                  imageCheckFailed = true;
                }
              }
              if (!imageCheckFailed) {
                // Distinct from the presigned PUT path: a caller can still PUT to
                // staging until its signature expires, but cannot overwrite this.
                const acceptedKey = `accepted/${row.order_id}/${row.session_id}.png`;
                await env.BEAVER_BUCKET.put(acceptedKey, buffer, {
                  httpMetadata: { contentType: "image/png" },
                  customMetadata: { sessionId: row.session_id, sha256: digest },
                });
                await env.UPLOAD_DB.prepare(`
                  UPDATE beaver_upload_sessions
                  SET status = 'COMMITTED', accepted_key = ?, sha256 = ?, size_bytes = ?, updated_at_ms = ?
                  WHERE session_id = ? AND status = 'VERIFYING'
                `).bind(acceptedKey, digest, buffer.byteLength, clock(), sessionId).run();
                // Deletion is best-effort: a still-valid signed URL can re-upload
                // to staging. Lifecycle must clean staging/ by prefix later.
                try { await env.BEAVER_BUCKET.delete(row.staging_key); } catch {}
                const saved = await one(env.UPLOAD_DB, sessionId);
                return register(env, saved);
              }
            }
          }
        }
      }
    } catch {
      // For unexpected errors, keep the state visible as VERIFYING rather than
      // incorrectly claiming that the file or Factory registration succeeded.
      return error(503, "VERIFY_FAILED_RECONCILE_REQUIRED", { status: "VERIFYING" });
    }
    await updateRejected(env, sessionId, failCode, clock());
    try { await env.BEAVER_BUCKET.delete(row.staging_key); } catch {}
    return error(failStatus, failCode);
  }

  // Operator-only reconciliation for sessions stuck in VERIFYING or REGISTERING
  // after an unexpected Worker termination. Caller MUST enforce operator auth first.
  async function reconcile(request, env, sessionId) {
    if (!SESSION_RE.test(sessionId)) return error(400, "INVALID_SESSION_ID");
    const row = await one(env.UPLOAD_DB, sessionId);
    if (!row) return error(404, "SESSION_NOT_FOUND");
    if (!["VERIFYING", "REGISTERING"].includes(row.status)) {
      return response({ ok: true, session_id: sessionId, status: row.status, action: "NOOP" });
    }

    const receipt = await env.UPLOAD_DB.prepare(
      "SELECT receipt_id, sha256 FROM beaver_intake_receipts WHERE session_id = ?"
    ).bind(sessionId).first();
    const now = clock();

    if (receipt?.receipt_id) {
      await env.UPLOAD_DB.prepare(
        "UPDATE beaver_upload_sessions SET status = 'REGISTERED', receipt_id = ?, sha256 = COALESCE(sha256, ?), updated_at_ms = ? WHERE session_id = ? AND status = ?"
      ).bind(receipt.receipt_id, receipt.sha256, now, sessionId, row.status).run();
      return response({ ok: true, session_id: sessionId, status: "REGISTERED", receipt_id: receipt.receipt_id, action: "RECONCILED_FROM_RECEIPT" });
    }

    const acceptedKey = row.accepted_key || `accepted/${row.order_id}/${row.session_id}.png`;
    const acceptedObj = await env.BEAVER_BUCKET.get(acceptedKey);
    if (acceptedObj) {
      const buffer = await acceptedObj.arrayBuffer();
      const digest = await sha256(buffer);
      if (row.sha256 && row.sha256 !== digest) {
        return error(409, "RECONCILE_SHA256_MISMATCH", { status: row.status });
      }
      await env.UPLOAD_DB.prepare(
        "UPDATE beaver_upload_sessions SET status = 'COMMITTED', accepted_key = ?, sha256 = ?, size_bytes = ?, updated_at_ms = ? WHERE session_id = ? AND status = ?"
      ).bind(acceptedKey, digest, buffer.byteLength, now, sessionId, row.status).run();
      const refreshed = await one(env.UPLOAD_DB, sessionId);
      return register(env, refreshed);
    }

    if (row.status === "REGISTERING") {
      return error(409, "RECONCILE_ACCEPTED_OBJECT_MISSING", { status: row.status });
    }

    if (row.expires_at_ms <= now) {
      await env.UPLOAD_DB.prepare(
        "UPDATE beaver_upload_sessions SET status = 'REJECTED', error_code = 'RECONCILED_EXPIRED_DURING_VERIFY', updated_at_ms = ? WHERE session_id = ? AND status = 'VERIFYING'"
      ).bind(now, sessionId).run();
      return response({ ok: true, session_id: sessionId, status: "REJECTED", action: "EXPIRED_DURING_VERIFY" });
    }

    await env.UPLOAD_DB.prepare(
      "UPDATE beaver_upload_sessions SET status = 'PENDING', updated_at_ms = ? WHERE session_id = ? AND status = 'VERIFYING'"
    ).bind(now, sessionId).run();
    return response({ ok: true, session_id: sessionId, status: "PENDING", action: "RESET_TO_PENDING" });
  }

  return { create, read, commit, reconcile };
}
