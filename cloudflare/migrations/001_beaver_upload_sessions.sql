-- Customer demo D1 schema for The Beaver (separate from internal ygg-beaver-factory).
-- Apply to the customer D1 database bound as UPLOAD_DB.

CREATE TABLE IF NOT EXISTS beaver_upload_sessions (
  session_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  target TEXT NOT NULL CHECK (target IN ('board', 'asset')),
  asset_id TEXT,
  staging_key TEXT NOT NULL UNIQUE,
  accepted_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'VERIFYING', 'COMMITTED', 'REGISTERING', 'REGISTERED', 'REJECTED')),
  max_bytes INTEGER NOT NULL CHECK (max_bytes > 0 AND max_bytes <= 15728640),
  expires_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  size_bytes INTEGER,
  sha256 TEXT,
  receipt_id TEXT,
  error_code TEXT
);
CREATE INDEX IF NOT EXISTS idx_beaver_upload_sessions_order ON beaver_upload_sessions(order_id);
CREATE INDEX IF NOT EXISTS idx_beaver_upload_sessions_expiry ON beaver_upload_sessions(expires_at_ms);

CREATE TABLE IF NOT EXISTS beaver_orders (
  order_id TEXT PRIMARY KEY,
  product_type TEXT NOT NULL DEFAULT 'stickers' CHECK (product_type IN ('stickers')),
  status TEXT NOT NULL CHECK (status IN ('CREATED', 'BOARD_READY', 'READY', 'PACKAGED')),
  order_token_hash TEXT NOT NULL,
  created_by TEXT NOT NULL,
  board_session_id TEXT,
  board_key TEXT,
  board_sha256 TEXT,
  board_width INTEGER,
  board_height INTEGER,
  reviewed INTEGER NOT NULL DEFAULT 0 CHECK (reviewed IN (0, 1)),
  package_key TEXT,
  package_sha256 TEXT,
  package_bytes INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS beaver_order_slots (
  order_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  slot_index INTEGER NOT NULL,
  filename TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('sticker', 'main', 'chat_tab')),
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  source_key TEXT,
  source_sha256 TEXT,
  source_bytes INTEGER,
  layout_json TEXT NOT NULL DEFAULT '{"scale":100,"x":50,"y":50}',
  note TEXT NOT NULL DEFAULT '',
  receipt_id TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (order_id, slot_id)
);
CREATE INDEX IF NOT EXISTS idx_beaver_order_slots_order ON beaver_order_slots(order_id, slot_index);

CREATE TABLE IF NOT EXISTS beaver_intake_receipts (
  receipt_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE,
  order_id TEXT NOT NULL,
  target TEXT NOT NULL CHECK (target IN ('board', 'asset')),
  asset_id TEXT,
  accepted_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_beaver_intake_receipts_order ON beaver_intake_receipts(order_id);

CREATE TABLE IF NOT EXISTS beaver_rate_limits (
  bucket TEXT PRIMARY KEY,
  window_start_ms INTEGER NOT NULL,
  count INTEGER NOT NULL
);
