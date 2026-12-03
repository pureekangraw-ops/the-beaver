import { createRemoteJWKSet, jwtVerify } from "jose";
import { signR2PutUrl } from "./r2-presign.mjs";
import { createUploadRoutes } from "./upload-routes.mjs";
import { createGuestUpload, guestUploadReady, GUEST_UPLOAD_PATH } from "./guest-upload.mjs";
import {
  createOrder,
  authorizeOrderCaller,
  authorizeCreateSession,
  verifyBeaverPng,
  registerAcceptedSource,
  listOrderSlots,
  publicOrderView,
  updateOrderSlot,
  setOrderReviewed,
  packOrderZip,
  checkD1RateLimit,
  isValidOctordBearer,
} from "./order-store.mjs";

const STUDIO_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const UPLOAD_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https://*.r2.cloudflarestorage.com; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const CUSTOMER_CSP = "default-src 'none'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const baseHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

const response = (status, body = null, type = "text/plain; charset=utf-8", csp = STUDIO_CSP, extra = {}) =>
  new Response(body, {
    status,
    headers: { ...baseHeaders, "Content-Security-Policy": csp, "Content-Type": type, ...extra },
  });

const jsonResponse = (status, data, extra = {}) =>
  response(status, JSON.stringify(data), "application/json; charset=utf-8", STUDIO_CSP, extra);

const MiB = 1024 * 1024;
const keyCache = new Map();
const SESSION_PATH_RE = /^\/u\/(ups_[0-9a-f]{32})$/;
const ORDER_PAGE_RE = /^\/o\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const OWNER_UPLOAD_PAGE_RE = /^\/o\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/upload$/;
const ORDER_API_RE = /^\/api\/orders\/([^/]+)$/;
const ORDER_SLOT_IMAGE_RE = /^\/api\/orders\/([^/]+)\/slots\/([^/]+)\/image$/;
const ORDER_SLOT_UPDATE_RE = /^\/api\/orders\/([^/]+)\/slots\/([^/]+)$/;
const ORDER_REVIEW_RE = /^\/api\/orders\/([^/]+)\/review$/;
const ORDER_PACK_RE = /^\/api\/orders\/([^/]+)\/pack$/;
const CREATE_SESSION_RE = /^\/api\/orders\/([^/]+)\/upload-sessions$/;
const CREATE_OWNER_SESSION_RE = /^\/api\/orders\/([^/]+)\/owner-upload-sessions$/;
const READ_SESSION_RE = /^\/api\/upload-sessions\/([^/]+)$/;
const COMMIT_SESSION_RE = /^\/api\/orders\/([^/]+)\/upload-sessions\/([^/]+)\/commit$/;
const RECONCILE_SESSION_RE = /^\/api\/operator\/upload-sessions\/([^/]+)\/reconcile$/;

async function readBoundedBytes(req, limit) {
  if (!req.body) return { error: 400 };
  const cl = Number(req.headers.get("content-length"));
  if (Number.isFinite(cl) && cl > limit) return { error: 413 };
  const reader = req.body.getReader();
  let size = 0;
  const parts = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return { error: 413 };
      }
      parts.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    return { bytes };
  } finally {
    reader.releaseLock();
  }
}

export function createHandler({
  pages,
  engine,
  cut,
  pack,
  testKey = null,
  signPutUrl = signR2PutUrl,
  clock = () => Date.now(),
  newId = () => crypto.randomUUID().replace(/-/g, ""),
  rateLimiter = checkD1RateLimit,
  verifyGuestChallenge,
} = {}) {
  async function verifyAccessJwt(req, env) {
    const token = req.headers.get("cf-access-jwt-assertion");
    if (!token || !env?.BEAVER_ACCESS_ISSUER || !env?.BEAVER_ACCESS_AUD || !env?.BEAVER_ALLOWED_EMAIL) {
      return { ok: false, status: 401 };
    }
    try {
      const issuer = env.BEAVER_ACCESS_ISSUER;
      if (!keyCache.has(issuer) && !testKey) {
        keyCache.set(issuer, createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer)));
      }
      const claim = (
        await jwtVerify(token, testKey ?? keyCache.get(issuer), {
          issuer,
          audience: env.BEAVER_ACCESS_AUD,
          algorithms: ["RS256"],
          requiredClaims: ["email", "exp"],
        })
      ).payload;
      if (typeof claim.email !== "string" || claim.email.toLowerCase() !== env.BEAVER_ALLOWED_EMAIL.toLowerCase()) {
        return { ok: false, status: 403 };
      }
      return { ok: true, email: claim.email };
    } catch {
      return { ok: false, status: 401 };
    }
  }

  const uploadRoutes = createUploadRoutes({
    signPutUrl,
    clock,
    newId,
    checkRateLimit: rateLimiter,
    authorizeCreate: ({ request, env, orderId, target, assetId }) =>
      authorizeCreateSession({ request, env, orderId, target, assetId, verifyAccessJwt }),
    verifyImageBytes: ({ bytes, target }) => verifyBeaverPng({ bytes, target }, engine),
    registerAcceptedSource: (ctx) => registerAcceptedSource(ctx, engine, clock()),
  });
  const guestUpload = createGuestUpload({
    commit: uploadRoutes.commit,
    readBytes: readBoundedBytes,
    reply: jsonResponse,
    clock,
    verifyChallenge: verifyGuestChallenge,
  });

  function safeDecode(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return null;
    }
  }

  function uploadPage(req, env) {
    if (req.method !== "GET" && req.method !== "HEAD") return response(405);
    const csp = env?.BEAVER_ALLOW_LOCALHOST_ORIGIN === "true" && env?.BEAVER_TEST_R2_ORIGIN
      ? UPLOAD_CSP.replace("https://*.r2.cloudflarestorage.com", `https://*.r2.cloudflarestorage.com ${env.BEAVER_TEST_R2_ORIGIN}`)
      : UPLOAD_CSP;
    return response(200, req.method === "HEAD" ? null : pages["/upload.html"], "text/html; charset=utf-8", csp);
  }

  function studioPage(ownerAccess) {
    const page = pages["/"];
    return ownerAccess ? page.replace('data-owner-studio="false"', 'data-owner-studio="true"') : page;
  }

  return async (req, env) => {
    const url = new URL(req.url);
    const path = url.pathname;
    const isStudioOrigin = Boolean(env?.BEAVER_WEB_ORIGIN && url.origin === env.BEAVER_WEB_ORIGIN);
    const isUploadOrigin = Boolean(env?.BEAVER_UPLOAD_ORIGIN && url.origin === env.BEAVER_UPLOAD_ORIGIN);
    if (!isStudioOrigin && !isUploadOrigin) return response(404);
    const allowPublicUploadRoutes = isUploadOrigin && env?.BEAVER_PUBLIC_UPLOAD_ENABLED === "true"
      && (!isStudioOrigin || env?.BEAVER_ALLOW_LOCALHOST_ORIGIN === "true" && ["localhost", "127.0.0.1"].includes(url.hostname));
    if (!isStudioOrigin && !allowPublicUploadRoutes) return response(404);

    // Prevent cross-origin browser requests to API endpoints.
    const originHeader = req.headers.get("origin");
    if (path.startsWith("/api/") && originHeader && originHeader !== url.origin) {
      return response(403);
    }

    if (allowPublicUploadRoutes && guestUploadReady(env)) {
      if (path === GUEST_UPLOAD_PATH) return guestUpload(req, env, url);
      if (path === "/" || path === "/customer.mjs") {
        if (req.method !== "GET" && req.method !== "HEAD") return response(405);
        const isPage = path === "/";
        const content = isPage
          ? pages["/customer.html"].replace("__BEAVER_GUEST_SITE_KEY__", env.BEAVER_GUEST_SITE_KEY)
          : pages[path];
        return response(200, req.method === "HEAD" ? null : content,
          isPage ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8", CUSTOMER_CSP);
      }
    }

    const ownerUploadMatch = OWNER_UPLOAD_PAGE_RE.exec(path);
    const ownerSessionMatch = CREATE_OWNER_SESSION_RE.exec(path);
    if (ownerUploadMatch || ownerSessionMatch) {
      if (!isStudioOrigin) return response(404);
      const access = await verifyAccessJwt(req, env);
      if (!access.ok) return response(access.status);
      if (ownerUploadMatch) {
        const auth = await authorizeOrderCaller({
          request: req, env, orderId: ownerUploadMatch[1], verifyAccessJwt: async () => access,
        });
        return auth.ok ? uploadPage(req, env) : response(404);
      }
      if (req.method !== "POST") return response(405);
      if (originHeader !== url.origin) return response(403);
      const orderId = safeDecode(ownerSessionMatch[1]);
      if (!orderId) return jsonResponse(400, { ok: false, error: "INVALID_ORDER_ID" });
      return uploadRoutes.create(req, env, orderId, { privateUpload: true });
    }

    // Upload session routes (token/capability protected; Access-enforced if on Access-only origin)
    const sessionPageMatch = SESSION_PATH_RE.exec(path);
    if (sessionPageMatch) {
      if (!allowPublicUploadRoutes) {
        const access = await verifyAccessJwt(req, env);
        if (!access.ok) return response(access.status);
      }
      return uploadPage(req, env);
    }

    const readSessionMatch = READ_SESSION_RE.exec(path);
    if (readSessionMatch) {
      if (req.method !== "GET") return response(405);
      const access = isStudioOrigin ? await verifyAccessJwt(req, env) : null;
      if (!allowPublicUploadRoutes && !access?.ok) return response(access?.status ?? 401);
      const sid = safeDecode(readSessionMatch[1]);
      if (!sid) return jsonResponse(400, { ok: false, error: "INVALID_SESSION_ID" });
      return uploadRoutes.read(req, env, sid, { privateAccess: access?.ok === true });
    }

    const commitSessionMatch = COMMIT_SESSION_RE.exec(path);
    if (commitSessionMatch) {
      if (req.method !== "POST") return response(405);
      const access = isStudioOrigin ? await verifyAccessJwt(req, env) : null;
      if (!allowPublicUploadRoutes && !access?.ok) return response(access?.status ?? 401);
      const orderId = safeDecode(commitSessionMatch[1]);
      const sid = safeDecode(commitSessionMatch[2]);
      if (!orderId || !sid) return jsonResponse(400, { ok: false, error: "INVALID_IDENTIFIERS" });
      return uploadRoutes.commit(req, env, orderId, sid, { privateAccess: access?.ok === true });
    }

    const createSessionMatch = CREATE_SESSION_RE.exec(path);
    if (createSessionMatch) {
      if (req.method !== "POST") return response(405);
      const orderId = safeDecode(createSessionMatch[1]);
      if (!orderId) return jsonResponse(400, { ok: false, error: "INVALID_ORDER_ID" });
      return uploadRoutes.create(req, env, orderId);
    }

    const reconcileMatch = RECONCILE_SESSION_RE.exec(path);
    if (reconcileMatch) {
      if (req.method !== "POST") return response(405);
      const isOctord = await isValidOctordBearer(req, env);
      const access = isOctord ? { ok: true } : await verifyAccessJwt(req, env);
      if (!access.ok) return response(isOctord ? 401 : access.status);
      const sid = safeDecode(reconcileMatch[1]);
      if (!sid) return jsonResponse(400, { ok: false, error: "INVALID_SESSION_ID" });
      return uploadRoutes.reconcile(req, env, sid);
    }

    // Order creation (requires Access JWT or Octord Service Bearer Token; never anonymous)
    if (path === "/api/orders") {
      if (req.method !== "POST") return response(405);
      const isOctord = await isValidOctordBearer(req, env);
      const access = isOctord ? { ok: true, actor: "octord" } : await verifyAccessJwt(req, env);
      if (!access.ok) return response(access.status || 401);
      if (typeof rateLimiter === "function") {
        const lim = await rateLimiter({ request: req, env, action: "create_order", scopeKey: isOctord ? "octord" : "access", now: clock() });
        if (lim && lim.allowed === false) return jsonResponse(429, { ok: false, error: "RATE_LIMITED" });
      }
      let body = {};
      if (req.headers.get("content-type")?.includes("application/json")) {
        const raw = await readBoundedBytes(req, 32768);
        if (raw.error) return jsonResponse(raw.error, { ok: false, error: "REQUEST_BODY_INVALID" });
        try {
          body = JSON.parse(new TextDecoder().decode(raw.bytes));
        } catch {
          return jsonResponse(400, { ok: false, error: "INVALID_JSON" });
        }
      }
      try {
        const created = await createOrder(env, {
          createdBy: isOctord ? "octord" : access.email || "access",
          productType: body?.product_type || "stickers",
          orderId: body?.order_id || null,
          now: clock(),
        });
        return jsonResponse(201, {
          ok: true,
          order_id: created.order.order_id,
          order_token: created.orderToken,
          order: created.order,
        });
      } catch (err) {
        const code = err?.message || "ORDER_CREATE_FAILED";
        const status = code === "ORDER_ALREADY_EXISTS" ? 409 : 400;
        return jsonResponse(status, { ok: false, error: code });
      }
    }

    // Customer order review page /o/:order_id (loads shell; API calls below still require session/order token/Access)
    const orderPageMatch = ORDER_PAGE_RE.exec(path);
    if (orderPageMatch) {
      const access = isStudioOrigin ? await verifyAccessJwt(req, env) : null;
      if (!allowPublicUploadRoutes && !access?.ok) return response(access?.status ?? 401);
      if (req.method !== "GET" && req.method !== "HEAD") return response(405);
      return response(200, req.method === "HEAD" ? null : studioPage(access?.ok), "text/html; charset=utf-8");
    }

    if (path === "/beaver-image.mjs" && allowPublicUploadRoutes) {
      if (req.method !== "GET" && req.method !== "HEAD") return response(405);
      return response(200, req.method === "HEAD" ? null : pages["/beaver-image.mjs"], "text/javascript; charset=utf-8");
    }

    // Order APIs (require Access JWT, Octord Bearer, X-Beaver-Order-Token, or REGISTERED X-Beaver-Session-Id)
    const orderApiMatch = ORDER_API_RE.exec(path);
    if (orderApiMatch) {
      if (req.method !== "GET") return response(405);
      const orderId = safeDecode(orderApiMatch[1]);
      if (!orderId) return jsonResponse(400, { ok: false, error: "INVALID_ORDER_ID" });
      const auth = await authorizeOrderCaller({
        request: req, env, orderId, allowRegisteredSession: true, verifyAccessJwt,
      });
      if (!auth.order) return jsonResponse(404, { ok: false, error: "ORDER_NOT_FOUND" });
      if (!auth.ok) return jsonResponse(403, { ok: false, error: "ORDER_ACCESS_DENIED" });
      const slots = await listOrderSlots(env, orderId);
      return jsonResponse(200, { ok: true, order: publicOrderView(auth.order, slots) });
    }

    const slotImageMatch = ORDER_SLOT_IMAGE_RE.exec(path);
    if (slotImageMatch) {
      if (req.method !== "GET") return response(405);
      const orderId = safeDecode(slotImageMatch[1]);
      const slotId = safeDecode(slotImageMatch[2]);
      if (!orderId || !slotId) return response(400);
      const auth = await authorizeOrderCaller({
        request: req, env, orderId, allowRegisteredSession: true, verifyAccessJwt,
      });
      if (!auth.order) return response(404);
      if (!auth.ok) return response(403);
      const slots = await listOrderSlots(env, orderId);
      const slot = slots.find((s) => s.slot_id === slotId);
      if (!slot || !slot.source_key) return response(404);
      const obj = await env.BEAVER_BUCKET.get(slot.source_key);
      if (!obj) return response(404);
      const buf = await obj.arrayBuffer();
      return response(200, buf, "image/png");
    }

    const slotUpdateMatch = ORDER_SLOT_UPDATE_RE.exec(path);
    if (slotUpdateMatch) {
      if (req.method !== "POST") return response(405);
      const orderId = safeDecode(slotUpdateMatch[1]);
      const slotId = safeDecode(slotUpdateMatch[2]);
      if (!orderId || !slotId) return jsonResponse(400, { ok: false, error: "INVALID_IDENTIFIERS" });
      const auth = await authorizeOrderCaller({
        request: req, env, orderId, allowRegisteredSession: true, verifyAccessJwt,
      });
      if (!auth.order) return jsonResponse(404, { ok: false, error: "ORDER_NOT_FOUND" });
      if (!auth.ok) return jsonResponse(403, { ok: false, error: "ORDER_ACCESS_DENIED" });
      const raw = await readBoundedBytes(req, 32768);
      if (raw.error) return jsonResponse(raw.error, { ok: false, error: "REQUEST_BODY_INVALID" });
      let body;
      try { body = JSON.parse(new TextDecoder().decode(raw.bytes)); } catch { return jsonResponse(400, { ok: false, error: "INVALID_JSON" }); }
      const updated = await updateOrderSlot(env, orderId, slotId, body || {}, clock());
      if (!updated.ok) return jsonResponse(updated.status, { ok: false, error: updated.error });
      return jsonResponse(200, { ok: true, order: updated.order });
    }

    const reviewMatch = ORDER_REVIEW_RE.exec(path);
    if (reviewMatch) {
      if (req.method !== "POST") return response(405);
      const orderId = safeDecode(reviewMatch[1]);
      if (!orderId) return jsonResponse(400, { ok: false, error: "INVALID_ORDER_ID" });
      const auth = await authorizeOrderCaller({
        request: req, env, orderId, allowRegisteredSession: true, verifyAccessJwt,
      });
      if (!auth.order) return jsonResponse(404, { ok: false, error: "ORDER_NOT_FOUND" });
      if (!auth.ok) return jsonResponse(403, { ok: false, error: "ORDER_ACCESS_DENIED" });
      const raw = await readBoundedBytes(req, 8192);
      if (raw.error) return jsonResponse(raw.error, { ok: false, error: "REQUEST_BODY_INVALID" });
      let body;
      try { body = JSON.parse(new TextDecoder().decode(raw.bytes)); } catch { return jsonResponse(400, { ok: false, error: "INVALID_JSON" }); }
      if (typeof body?.reviewed !== "boolean") return jsonResponse(400, { ok: false, error: "INVALID_REVIEW" });
      const updated = await setOrderReviewed(env, orderId, body.reviewed, clock());
      if (!updated.ok) return jsonResponse(updated.status, { ok: false, error: updated.error });
      return jsonResponse(200, { ok: true, order: updated.order });
    }

    const packMatch = ORDER_PACK_RE.exec(path);
    if (packMatch) {
      if (req.method !== "POST") return response(405);
      const orderId = safeDecode(packMatch[1]);
      if (!orderId) return jsonResponse(400, { ok: false, error: "INVALID_ORDER_ID" });
      const auth = await authorizeOrderCaller({
        request: req, env, orderId, allowRegisteredSession: true, verifyAccessJwt,
      });
      if (!auth.order) return jsonResponse(404, { ok: false, error: "ORDER_NOT_FOUND" });
      if (!auth.ok) return jsonResponse(403, { ok: false, error: "ORDER_ACCESS_DENIED" });
      const raw = await readBoundedBytes(req, 25 * MiB);
      if (raw.error) return jsonResponse(raw.error, { ok: false, error: "REQUEST_BODY_INVALID" });
      let body;
      try { body = JSON.parse(new TextDecoder().decode(raw.bytes)); } catch { return jsonResponse(400, { ok: false, error: "INVALID_JSON" }); }
      try {
        const packed = await packOrderZip(env, orderId, engine, {
          entries: Array.isArray(body?.entries) ? body.entries : null,
          now: clock(),
        });
        if (!packed.ok) return jsonResponse(packed.status, { ok: false, error: packed.error });
        return response(200, packed.zipBytes, "application/zip", STUDIO_CSP, {
          "X-Beaver-Package-Sha256": packed.packageSha,
          "Content-Disposition": 'attachment; filename="the-beaver-line-stickers.zip"',
        });
      } catch (err) {
        return jsonResponse(400, { ok: false, error: "PACK_FAILED", message: err?.message || "Beaver pack failed" });
      }
    }

    // Legacy / Private Studio routes on BEAVER_WEB_ORIGIN (strict Cloudflare Access required)
    if (!isStudioOrigin) return response(404);
    const access = await verifyAccessJwt(req, env);
    if (!access.ok) return response(access.status);

    if (Object.hasOwn(pages, path) && path !== "/upload.html") {
      if (req.method !== "GET" && req.method !== "HEAD") return response(405);
      return response(
        200,
        req.method === "HEAD" ? null : path === "/" ? studioPage(true) : pages[path],
        path === "/" ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8"
      );
    }

    const isCut = path === "/api/images/cut";
    if (!isCut && path !== "/api/images/zip") return response(404);
    if (req.method !== "POST") return response(405);
    if (req.headers.get("origin") !== url.origin) return response(403);
    if (req.headers.get("content-type") !== (isCut ? "image/png" : "application/json")) return response(415);
    const limit = (isCut ? 10 : 25) * MiB;
    const raw = await readBoundedBytes(req, limit);
    if (raw.error) return response(raw.error);
    try {
      const result = isCut
        ? JSON.stringify(await cut(raw.bytes))
        : await pack(JSON.parse(new TextDecoder().decode(raw.bytes)));
      return response(200, result, isCut ? "application/json" : "application/zip");
    } catch {
      return response(
        400,
        JSON.stringify({ message: "Beaver อ่านภาพไม่สำเร็จ ตรวจ PNG และขนาดของทั้ง 18 ช่อง" }),
        "application/json"
      );
    }
  };
}
