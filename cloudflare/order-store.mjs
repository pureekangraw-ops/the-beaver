import { isPrivateUploadSession } from "./upload-routes.mjs";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SESSION_RE = /^ups_[0-9a-f]{32}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const STICKER_SLOTS = Object.freeze([
  ...Array.from({ length: 16 }, (_, i) => {
    const n = String(i + 1).padStart(2, "0");
    return Object.freeze({
      slotId: `stickers-${n}`,
      slotIndex: i,
      filename: `${n}.png`,
      role: "sticker",
      width: 370,
      height: 320,
    });
  }),
  Object.freeze({ slotId: "main", slotIndex: 16, filename: "main.png", role: "main", width: 240, height: 240 }),
  Object.freeze({ slotId: "tab", slotIndex: 17, filename: "tab.png", role: "chat_tab", width: 96, height: 74 }),
]);

const EXPECTED_ZIP_FILENAMES = Object.freeze(STICKER_SLOTS.map((s) => s.filename));

async function sha256HexBytes(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Text(text) {
  return sha256HexBytes(new TextEncoder().encode(text));
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function isValidOctordBearer(request, env) {
  const expected = env?.BEAVER_OCTORD_TOKEN;
  if (typeof expected !== "string" || !expected.trim()) return false;
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  const presented = auth.slice(7).trim();
  if (!presented) return false;
  const [a, b] = await Promise.all([sha256Text(presented), sha256Text(expected.trim())]);
  return timingSafeEqualHex(a, b);
}

function extractOrderToken(request) {
  const explicit = request.headers.get("X-Beaver-Order-Token");
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer btk_")) return auth.slice(7).trim();
  return null;
}

export async function checkD1RateLimit({ request, env, action, scopeKey, now = Date.now(), limit = 60, windowMs = 60_000 }) {
  if (!env?.UPLOAD_DB) return { allowed: true };
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const bucket = `${action}:${ip}:${scopeKey}`;
  const row = await env.UPLOAD_DB.prepare("SELECT window_start_ms, count FROM beaver_rate_limits WHERE bucket = ?").bind(bucket).first();
  if (!row || now - row.window_start_ms >= windowMs) {
    await env.UPLOAD_DB.prepare(
      "INSERT INTO beaver_rate_limits (bucket, window_start_ms, count) VALUES (?, ?, 1) ON CONFLICT(bucket) DO UPDATE SET window_start_ms = excluded.window_start_ms, count = 1"
    ).bind(bucket, now).run();
    return { allowed: true };
  }
  if (row.count >= limit) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((row.window_start_ms + windowMs - now) / 1000)) };
  }
  await env.UPLOAD_DB.prepare(
    "UPDATE beaver_rate_limits SET count = count + 1 WHERE bucket = ? AND window_start_ms = ?"
  ).bind(bucket, row.window_start_ms).run();
  return { allowed: true };
}

export async function createOrder(env, { createdBy, productType = "stickers", orderId = null, now = Date.now(), initialUpload = null }) {
  if (productType !== "stickers") throw new Error("UNSUPPORTED_PRODUCT_TYPE");
  const id = orderId || `ord_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  if (!ID_RE.test(id)) throw new Error("INVALID_ORDER_ID");
  const existing = await env.UPLOAD_DB.prepare("SELECT order_id FROM beaver_orders WHERE order_id = ?").bind(id).first();
  if (existing) throw new Error("ORDER_ALREADY_EXISTS");

  const orderToken = `btk_${crypto.randomUUID().replace(/-/g, "")}`;
  const tokenHash = await sha256Text(orderToken);

  const insertOrder = env.UPLOAD_DB.prepare(`
    INSERT INTO beaver_orders
      (order_id, product_type, status, order_token_hash, created_by, reviewed, created_at_ms, updated_at_ms)
    VALUES (?, 'stickers', 'CREATED', ?, ?, 0, ?, ?)
  `).bind(id, tokenHash, String(createdBy || "api").slice(0, 64), now, now);

  const insertSlots = STICKER_SLOTS.map((slot) =>
    env.UPLOAD_DB.prepare(`
      INSERT INTO beaver_order_slots
        (order_id, slot_id, slot_index, filename, role, width, height, layout_json, note, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, '{"scale":100,"x":50,"y":50}', '', ?)
    `).bind(id, slot.slotId, slot.slotIndex, slot.filename, slot.role, slot.width, slot.height, now)
  );

  const statements = [insertOrder, ...insertSlots];
  if (initialUpload) statements.push(initialUpload);
  await env.UPLOAD_DB.batch(statements);
  const order = await env.UPLOAD_DB.prepare("SELECT * FROM beaver_orders WHERE order_id = ?").bind(id).first();
  const slots = await listOrderSlots(env, id);
  return { order: publicOrderView(order, slots), orderToken };
}

export async function listOrderSlots(env, orderId) {
  const res = await env.UPLOAD_DB.prepare(
    "SELECT * FROM beaver_order_slots WHERE order_id = ? ORDER BY slot_index ASC"
  ).bind(orderId).all();
  return res.results || [];
}

export function publicOrderView(order, slots) {
  return {
    order_id: order.order_id,
    product_type: order.product_type,
    status: order.status,
    board_session_id: order.board_session_id || null,
    board_sha256: order.board_sha256 || null,
    board_width: order.board_width || null,
    board_height: order.board_height || null,
    reviewed: Boolean(order.reviewed),
    package_sha256: order.package_sha256 || null,
    package_bytes: order.package_bytes || null,
    slots: slots.map((s) => ({
      slot_id: s.slot_id,
      slot_index: s.slot_index,
      filename: s.filename,
      role: s.role,
      width: s.width,
      height: s.height,
      has_art: Boolean(s.source_key),
      source_sha256: s.source_sha256 || null,
      layout: JSON.parse(s.layout_json || '{"scale":100,"x":50,"y":50}'),
      note: s.note || "",
      receipt_id: s.receipt_id || null,
    })),
  };
}

export async function authorizeOrderCaller({ request, env, orderId, allowRegisteredSession = false, verifyAccessJwt }) {
  if (!ID_RE.test(orderId || "") || !env?.UPLOAD_DB) return { ok: false, order: null };
  const order = await env.UPLOAD_DB.prepare("SELECT * FROM beaver_orders WHERE order_id = ?").bind(orderId).first();
  if (!order) return { ok: false, order: null };

  if (await isValidOctordBearer(request, env)) {
    return { ok: true, actor: "octord", order };
  }
  if (typeof verifyAccessJwt === "function") {
    const access = await verifyAccessJwt(request, env).catch(() => null);
    if (access?.ok) return { ok: true, actor: "access", order, email: access.email };
  }
  const orderToken = extractOrderToken(request);
  if (orderToken) {
    const hash = await sha256Text(orderToken);
    if (timingSafeEqualHex(hash, order.order_token_hash)) {
      return { ok: true, actor: "order_token", order };
    }
  }
  if (allowRegisteredSession) {
    const sessionId = request.headers.get("X-Beaver-Session-Id")?.trim();
    if (sessionId && SESSION_RE.test(sessionId)) {
      const session = await env.UPLOAD_DB.prepare(
        "SELECT session_id, order_id, status, staging_key FROM beaver_upload_sessions WHERE session_id = ?"
      ).bind(sessionId).first();
      if (session && session.order_id === orderId && session.status === "REGISTERED" && !isPrivateUploadSession(session)) {
        return { ok: true, actor: "session", order, sessionId };
      }
    }
  }
  return { ok: false, order };
}

export async function authorizeCreateSession({ request, env, orderId, target, assetId, verifyAccessJwt }) {
  const auth = await authorizeOrderCaller({
    request, env, orderId, allowRegisteredSession: false, verifyAccessJwt,
  });
  if (!auth.ok || !auth.order) return false;
  if (target === "asset") {
    const slot = await env.UPLOAD_DB.prepare(
      "SELECT slot_id FROM beaver_order_slots WHERE order_id = ? AND slot_id = ?"
    ).bind(orderId, assetId).first();
    return Boolean(slot);
  }
  return target === "board";
}

export async function verifyBeaverPng({ bytes, target }, engine) {
  let decoded;
  try {
    decoded = await engine.decodePng(bytes, { maxPixels: 8_000_000 });
  } catch (err) {
    const msg = String(err?.message || "");
    if (/pixel|size|limit|large/i.test(msg)) {
      throw Object.assign(new Error("PNG_PIXELS_OUT_OF_RANGE"), { status: 413, code: "PNG_PIXELS_OUT_OF_RANGE" });
    }
    throw Object.assign(new Error("INVALID_PNG_DECODE"), { status: 415, code: "INVALID_PNG_DECODE" });
  }
  if (target === "board" && (decoded.width < 4 || decoded.height < 4)) {
    throw Object.assign(new Error("BOARD_TOO_SMALL_FOR_4X4_GRID"), { status: 422, code: "BOARD_TOO_SMALL_FOR_4X4_GRID" });
  }
  if (target === "asset" && (decoded.width < 2 || decoded.height < 2)) {
    throw Object.assign(new Error("ASSET_IMAGE_TOO_SMALL"), { status: 422, code: "ASSET_IMAGE_TOO_SMALL" });
  }
}

export async function registerAcceptedSource({ env, sessionId, orderId, target, assetId, key, sha256, size }, engine, now = Date.now()) {
  const existingReceipt = await env.UPLOAD_DB.prepare(
    "SELECT receipt_id FROM beaver_intake_receipts WHERE session_id = ?"
  ).bind(sessionId).first();
  if (existingReceipt?.receipt_id) {
    return { receiptId: existingReceipt.receipt_id, idempotent: true };
  }

  const order = await env.UPLOAD_DB.prepare("SELECT * FROM beaver_orders WHERE order_id = ?").bind(orderId).first();
  if (!order) throw new Error("ORDER_NOT_FOUND");

  const stored = await env.BEAVER_BUCKET.get(key);
  if (!stored) throw new Error("ACCEPTED_OBJECT_NOT_FOUND");
  const bytes = new Uint8Array(await stored.arrayBuffer());
  if (bytes.byteLength !== size) throw new Error("ACCEPTED_SIZE_MISMATCH");
  const actualSha = await sha256HexBytes(bytes);
  if (actualSha !== sha256) throw new Error("ACCEPTED_SHA256_MISMATCH");

  const decoded = await engine.decodePng(bytes, { maxPixels: 8_000_000 });
  const receiptId = `bvr_${crypto.randomUUID().replace(/-/g, "")}`;

  if (target === "board") {
    if (decoded.width < 4 || decoded.height < 4) throw new Error("BOARD_TOO_SMALL");
    const tileKeys = [];
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 4; col++) {
        const idx = row * 4 + col;
        const slot = STICKER_SLOTS[idx];
        const x = Math.floor((col * decoded.width) / 4);
        const y = Math.floor((row * decoded.height) / 4);
        const width = Math.floor(((col + 1) * decoded.width) / 4) - x;
        const height = Math.floor(((row + 1) * decoded.height) / 4) - y;
        const rgba = new Uint8Array(width * height * 4);
        for (let line = 0; line < height; line++) {
          const offset = ((y + line) * decoded.width + x) * 4;
          rgba.set(decoded.rgba.subarray(offset, offset + width * 4), line * width * 4);
        }
        const rendered = engine.renderSlotLayout({ width, height, rgba }, { target: { width, height } });
        const tilePng = new Uint8Array(await engine.encodePng(rendered));
        const tileSha = await sha256HexBytes(tilePng);
        const tileKey = `work/${orderId}/${receiptId}/${slot.slotId}.png`;
        await env.BEAVER_BUCKET.put(tileKey, tilePng, {
          httpMetadata: { contentType: "image/png" },
          customMetadata: { orderId, sessionId, receiptId, slotId: slot.slotId, sha256: tileSha },
        });
        tileKeys.push({ slotId: slot.slotId, key: tileKey, sha256: tileSha, bytes: tilePng.byteLength });
      }
    }

    const firstTile = tileKeys[0];
    const slotUpdates = STICKER_SLOTS.map((slot, idx) => {
      const tile = idx < 16 ? tileKeys[idx] : firstTile;
      return env.UPLOAD_DB.prepare(`
        UPDATE beaver_order_slots
        SET source_key = ?, source_sha256 = ?, source_bytes = ?, receipt_id = ?, updated_at_ms = ?
        WHERE order_id = ? AND slot_id = ?
      `).bind(tile.key, tile.sha256, tile.bytes, receiptId, now, orderId, slot.slotId);
    });

    const orderUpdate = env.UPLOAD_DB.prepare(`
      UPDATE beaver_orders
      SET status = 'BOARD_READY', board_session_id = ?, board_key = ?, board_sha256 = ?,
          board_width = ?, board_height = ?, reviewed = 0, package_key = NULL,
          package_sha256 = NULL, package_bytes = NULL, updated_at_ms = ?
      WHERE order_id = ?
    `).bind(sessionId, key, actualSha, decoded.width, decoded.height, now, orderId);

    const receiptInsert = env.UPLOAD_DB.prepare(`
      INSERT INTO beaver_intake_receipts
        (receipt_id, session_id, order_id, target, asset_id, accepted_key, sha256, size_bytes, width, height, created_at_ms)
      VALUES (?, ?, ?, 'board', NULL, ?, ?, ?, ?, ?, ?)
    `).bind(receiptId, sessionId, orderId, key, actualSha, bytes.byteLength, decoded.width, decoded.height, now);

    await env.UPLOAD_DB.batch([orderUpdate, ...slotUpdates, receiptInsert]);
    return { receiptId };
  }

  if (target === "asset") {
    const slot = await env.UPLOAD_DB.prepare(
      "SELECT * FROM beaver_order_slots WHERE order_id = ? AND slot_id = ?"
    ).bind(orderId, assetId).first();
    if (!slot) throw new Error("ASSET_SLOT_NOT_FOUND");
    const slotKey = `work/${orderId}/${receiptId}/${assetId}.png`;
    await env.BEAVER_BUCKET.put(slotKey, bytes, {
      httpMetadata: { contentType: "image/png" },
      customMetadata: { orderId, sessionId, receiptId, slotId: assetId, sha256: actualSha },
    });
    const slotUpdate = env.UPLOAD_DB.prepare(`
      UPDATE beaver_order_slots
      SET source_key = ?, source_sha256 = ?, source_bytes = ?, receipt_id = ?, updated_at_ms = ?
      WHERE order_id = ? AND slot_id = ?
    `).bind(slotKey, actualSha, bytes.byteLength, receiptId, now, orderId, assetId);
    const orderUpdate = env.UPLOAD_DB.prepare(`
      UPDATE beaver_orders
      SET status = CASE WHEN status = 'PACKAGED' THEN 'BOARD_READY' ELSE status END,
          reviewed = 0, package_key = NULL, package_sha256 = NULL, package_bytes = NULL, updated_at_ms = ?
      WHERE order_id = ?
    `).bind(now, orderId);
    const receiptInsert = env.UPLOAD_DB.prepare(`
      INSERT INTO beaver_intake_receipts
        (receipt_id, session_id, order_id, target, asset_id, accepted_key, sha256, size_bytes, width, height, created_at_ms)
      VALUES (?, ?, ?, 'asset', ?, ?, ?, ?, ?, ?, ?)
    `).bind(receiptId, sessionId, orderId, assetId, key, actualSha, bytes.byteLength, decoded.width, decoded.height, now);

    await env.UPLOAD_DB.batch([slotUpdate, orderUpdate, receiptInsert]);
    return { receiptId };
  }

  throw new Error("INVALID_TARGET");
}

function validSlotDimensions(slot, width, height) {
  if (slot.role === "main") return width === 240 && height === 240;
  if (slot.role === "chat_tab") return width === 96 && height === 74;
  return width >= 2 && height >= 2 && width <= 370 && height <= 320 && width % 2 === 0 && height % 2 === 0;
}

export async function updateOrderSlot(env, orderId, slotId, patch, now = Date.now()) {
  const slot = await env.UPLOAD_DB.prepare(
    "SELECT * FROM beaver_order_slots WHERE order_id = ? AND slot_id = ?"
  ).bind(orderId, slotId).first();
  if (!slot) return { ok: false, status: 404, error: "SLOT_NOT_FOUND" };

  if (patch.swap_with) {
    const other = await env.UPLOAD_DB.prepare(
      "SELECT * FROM beaver_order_slots WHERE order_id = ? AND slot_id = ?"
    ).bind(orderId, patch.swap_with).first();
    if (!other) return { ok: false, status: 404, error: "SWAP_SLOT_NOT_FOUND" };
    if (other.slot_id !== slot.slot_id) {
      const nextWidth = Number.isInteger(patch.width) ? patch.width : slot.width;
      const nextHeight = Number.isInteger(patch.height) ? patch.height : slot.height;
      if (!validSlotDimensions(slot, nextWidth, nextHeight)) {
        return { ok: false, status: 400, error: "INVALID_SLOT_DIMENSIONS" };
      }
      const nextLayout = patch.layout && typeof patch.layout === "object"
        ? JSON.stringify({
            scale: Math.min(150, Math.max(40, Number(patch.layout.scale) || 100)),
            x: Math.min(100, Math.max(0, Number(patch.layout.x ?? 50))),
            y: Math.min(100, Math.max(0, Number(patch.layout.y ?? 50))),
          })
        : slot.layout_json;
      const nextNote = typeof patch.note === "string" ? patch.note.slice(0, 500) : slot.note;
      await env.UPLOAD_DB.batch([
        env.UPLOAD_DB.prepare(`
          UPDATE beaver_order_slots
          SET width = ?, height = ?, source_key = ?, source_sha256 = ?, source_bytes = ?,
              layout_json = ?, note = ?, receipt_id = ?, updated_at_ms = ?
          WHERE order_id = ? AND slot_id = ?
        `).bind(
          nextWidth, nextHeight, other.source_key, other.source_sha256, other.source_bytes,
          other.layout_json, other.note, other.receipt_id, now, orderId, slot.slot_id
        ),
        env.UPLOAD_DB.prepare(`
          UPDATE beaver_order_slots
          SET source_key = ?, source_sha256 = ?, source_bytes = ?,
              layout_json = ?, note = ?, receipt_id = ?, updated_at_ms = ?
          WHERE order_id = ? AND slot_id = ?
        `).bind(
          slot.source_key, slot.source_sha256, slot.source_bytes,
          nextLayout, nextNote, slot.receipt_id, now, orderId, other.slot_id
        ),
        env.UPLOAD_DB.prepare(
          "UPDATE beaver_orders SET reviewed = 0, package_key = NULL, package_sha256 = NULL, package_bytes = NULL, updated_at_ms = ? WHERE order_id = ?"
        ).bind(now, orderId),
      ]);
      const slots = await listOrderSlots(env, orderId);
      const order = await env.UPLOAD_DB.prepare("SELECT * FROM beaver_orders WHERE order_id = ?").bind(orderId).first();
      return { ok: true, order: publicOrderView(order, slots) };
    }
  }

  const nextWidth = Number.isInteger(patch.width) ? patch.width : slot.width;
  const nextHeight = Number.isInteger(patch.height) ? patch.height : slot.height;
  if (!validSlotDimensions(slot, nextWidth, nextHeight)) {
    return { ok: false, status: 400, error: "INVALID_SLOT_DIMENSIONS" };
  }
  const nextLayout = patch.layout && typeof patch.layout === "object"
    ? JSON.stringify({
        scale: Math.min(150, Math.max(40, Number(patch.layout.scale) || 100)),
        x: Math.min(100, Math.max(0, Number(patch.layout.x ?? 50))),
        y: Math.min(100, Math.max(0, Number(patch.layout.y ?? 50))),
      })
    : slot.layout_json;
  const nextNote = typeof patch.note === "string" ? patch.note.slice(0, 500) : slot.note;

  await env.UPLOAD_DB.batch([
    env.UPLOAD_DB.prepare(`
      UPDATE beaver_order_slots
      SET width = ?, height = ?, layout_json = ?, note = ?, updated_at_ms = ?
      WHERE order_id = ? AND slot_id = ?
    `).bind(nextWidth, nextHeight, nextLayout, nextNote, now, orderId, slotId),
    env.UPLOAD_DB.prepare(
      "UPDATE beaver_orders SET reviewed = 0, package_key = NULL, package_sha256 = NULL, package_bytes = NULL, updated_at_ms = ? WHERE order_id = ?"
    ).bind(now, orderId),
  ]);
  const slots = await listOrderSlots(env, orderId);
  const order = await env.UPLOAD_DB.prepare("SELECT * FROM beaver_orders WHERE order_id = ?").bind(orderId).first();
  return { ok: true, order: publicOrderView(order, slots) };
}

export async function setOrderReviewed(env, orderId, reviewed, now = Date.now()) {
  const slots = await listOrderSlots(env, orderId);
  if (slots.length !== 18 || slots.some((s) => !s.source_key)) {
    return { ok: false, status: 409, error: "ORDER_SLOTS_INCOMPLETE" };
  }
  const nextStatus = reviewed ? "READY" : "BOARD_READY";
  await env.UPLOAD_DB.prepare(
    "UPDATE beaver_orders SET reviewed = ?, status = CASE WHEN status = 'PACKAGED' AND ? = 1 THEN 'PACKAGED' ELSE ? END, updated_at_ms = ? WHERE order_id = ?"
  ).bind(reviewed ? 1 : 0, reviewed ? 1 : 0, nextStatus, now, orderId).run();
  const order = await env.UPLOAD_DB.prepare("SELECT * FROM beaver_orders WHERE order_id = ?").bind(orderId).first();
  return { ok: true, order: publicOrderView(order, slots) };
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function packOrderZip(env, orderId, engine, { entries = null, now = Date.now() } = {}) {
  const order = await env.UPLOAD_DB.prepare("SELECT * FROM beaver_orders WHERE order_id = ?").bind(orderId).first();
  if (!order) return { ok: false, status: 404, error: "ORDER_NOT_FOUND" };
  const slots = await listOrderSlots(env, orderId);
  if (slots.length !== 18 || slots.some((s) => !s.source_key)) {
    return { ok: false, status: 409, error: "ORDER_SLOTS_INCOMPLETE" };
  }
  if (!order.reviewed) {
    return { ok: false, status: 409, error: "ORDER_REVIEW_REQUIRED" };
  }

  const preset = engine.PRESETS["line-static-sticker-v1"];
  const files = [];

  if (Array.isArray(entries)) {
    if (entries.length !== EXPECTED_ZIP_FILENAMES.length) {
      return { ok: false, status: 400, error: "EXPECTED_18_SLOTS" };
    }
    for (const [i, entry] of entries.entries()) {
      if (entry?.name !== EXPECTED_ZIP_FILENAMES[i] || typeof entry.png !== "string" || !BASE64_RE.test(entry.png)) {
        return { ok: false, status: 400, error: "INVALID_SLOT_ENTRY" };
      }
      const data = base64ToBytes(entry.png);
      if (!data.length || data.length > preset.maxBytes) {
        return { ok: false, status: 400, error: `${entry.name}: PNG_SIZE_EXCEEDS_LIMIT` };
      }
      const { width, height } = await engine.decodePng(data, { maxPixels: 370 * 320 });
      if (!validSlotDimensions(slots[i], width, height)) {
        return { ok: false, status: 400, error: `${entry.name}: INVALID_SLOT_DIMENSIONS` };
      }
      files.push({ name: entry.name, data });
    }
  } else {
    for (const slot of slots) {
      const obj = await env.BEAVER_BUCKET.get(slot.source_key);
      if (!obj) return { ok: false, status: 409, error: `MISSING_SLOT_OBJECT_${slot.slot_id}` };
      const raw = new Uint8Array(await obj.arrayBuffer());
      const decoded = await engine.decodePng(raw, { maxPixels: 8_000_000 });
      const layout = JSON.parse(slot.layout_json || '{"scale":100,"x":50,"y":50}');
      const rendered = engine.renderSlotLayout(decoded, {
        target: { width: slot.width, height: slot.height },
        fit: "contain",
        position: {
          x: Math.min(100, Math.max(0, Math.round(Number(layout.x ?? 50)))),
          y: Math.min(100, Math.max(0, Math.round(Number(layout.y ?? 50)))),
        },
      });
      const encoded = new Uint8Array(await engine.encodePng(rendered));
      if (!encoded.length || encoded.length > preset.maxBytes) {
        return { ok: false, status: 400, error: `${slot.filename}: PNG_SIZE_EXCEEDS_LIMIT` };
      }
      files.push({ name: slot.filename, data: encoded });
    }
  }

  const zipBytes = new Uint8Array(await engine.makeStoredZip(files).arrayBuffer());
  const packageSha = await sha256HexBytes(zipBytes);
  const packageKey = `out/${orderId}/${packageSha}.zip`;
  await env.BEAVER_BUCKET.put(packageKey, zipBytes, {
    httpMetadata: { contentType: "application/zip" },
    customMetadata: { orderId, sha256: packageSha },
  });
  const saved = await env.UPLOAD_DB.prepare(`
    UPDATE beaver_orders
    SET reviewed = 1, status = 'PACKAGED', package_key = ?, package_sha256 = ?, package_bytes = ?, updated_at_ms = ?
    WHERE order_id = ? AND reviewed = 1 AND updated_at_ms = ?
  `).bind(packageKey, packageSha, zipBytes.byteLength, now, orderId, order.updated_at_ms).run();
  if (saved.meta.changes !== 1) return { ok: false, status: 409, error: "ORDER_CHANGED_DURING_PACK" };

  return { ok: true, zipBytes, packageSha, packageKey };
}
