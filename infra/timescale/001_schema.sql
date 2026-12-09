-- Siramin schema sketch for PostgreSQL + TimescaleDB (one database per installation).
-- Apply manually: psql -d siramin -f infra/timescale/001_schema.sql
-- Not yet exercised against a running database; see README, Status.
CREATE EXTENSION IF NOT EXISTS timescaledb;

CREATE TABLE IF NOT EXISTS device (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'registered'
               CHECK (state IN ('registered','active','offline','deactivated')),
  last_seen_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS zone (
  id          SERIAL PRIMARY KEY,
  device_id   TEXT NOT NULL REFERENCES device(id),
  name        TEXT NOT NULL,
  on_below    REAL NOT NULL DEFAULT 30,
  off_above   REAL NOT NULL DEFAULT 45,
  max_run_s   INTEGER NOT NULL DEFAULT 600,
  daily_cap_l REAL CHECK (daily_cap_l IS NULL OR daily_cap_l > 0), -- NULL = no daily water cap
  enabled     BOOLEAN NOT NULL DEFAULT true, -- false = switched off for maintenance; no new 'on' commands
  mode        TEXT NOT NULL DEFAULT 'manual' CHECK (mode IN ('off','manual','auto')), -- auto = server decides
  min_rest_s  INTEGER NOT NULL DEFAULT 600, -- DEMO default; calibrate per installation
  CHECK (on_below < off_above)
);

CREATE TABLE IF NOT EXISTS reading (
  device_id    TEXT NOT NULL,
  zone_id      INTEGER NOT NULL,
  ts           TIMESTAMPTZ NOT NULL,
  seq          BIGINT NOT NULL,
  moisture_pct REAL,
  temp_c       REAL,
  humidity_pct REAL,
  flow_lpm     REAL,
  tank_empty   BOOLEAN,
  PRIMARY KEY (device_id, zone_id, ts, seq)
);
SELECT create_hypertable('reading', 'ts', if_not_exists => TRUE);

CREATE TABLE IF NOT EXISTS pump_event (
  id        BIGSERIAL PRIMARY KEY,
  zone_id   INTEGER NOT NULL,
  ts        TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind      TEXT NOT NULL CHECK (kind IN ('start','stop','fault','manual')),
  reason    TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  id      BIGSERIAL PRIMARY KEY,
  ts      TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor   TEXT NOT NULL,
  action  TEXT NOT NULL,
  detail  JSONB
);

-- Alerts: written by the backend's alert engine; active ones are reloaded after a restart.
CREATE TABLE IF NOT EXISTS alert (
  id               BIGINT PRIMARY KEY,
  type             TEXT NOT NULL,
  device_id        TEXT NOT NULL,
  zone_id          INTEGER,
  severity         TEXT NOT NULL CHECK (severity IN ('critical','warning')),
  status           TEXT NOT NULL CHECK (status IN ('raised','acknowledged','resolved')),
  message          TEXT NOT NULL,
  raised_at        TIMESTAMPTZ NOT NULL,
  resolved_at      TIMESTAMPTZ,
  acknowledged_by  TEXT,
  acknowledged_at  TIMESTAMPTZ,
  last_notified_at TIMESTAMPTZ,
  notified_count   INTEGER NOT NULL DEFAULT 0,
  held             BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS alert_active_idx ON alert (status) WHERE status <> 'resolved';

-- Missing sequence numbers per device and zone, recorded when a later reading arrives first.
-- A late buffered reading removes or shrinks the matching range.
CREATE TABLE IF NOT EXISTS reading_gap (
  id          BIGSERIAL PRIMARY KEY,
  device_id   TEXT NOT NULL,
  zone_id     INTEGER NOT NULL,
  from_seq    BIGINT NOT NULL,
  to_seq      BIGINT NOT NULL,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (from_seq <= to_seq)
);
-- Time schedules per zone (task 2.4b): due once per local day at at_local.
CREATE TABLE IF NOT EXISTS schedule (
  id          SERIAL PRIMARY KEY,
  zone_id     INTEGER NOT NULL REFERENCES zone(id),
  at_local    TIME NOT NULL,
  duration_s  INTEGER NOT NULL CHECK (duration_s > 0),
  only_if_dry BOOLEAN NOT NULL DEFAULT true,
  enabled     BOOLEAN NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS reading_gap_key_idx ON reading_gap (device_id, zone_id, from_seq);

-- One row per device, zone and local day. Kept after the raw readings are removed (see retention).
CREATE TABLE IF NOT EXISTS reading_daily (
  device_id     TEXT NOT NULL,
  zone_id       INTEGER NOT NULL,
  day           DATE NOT NULL,
  samples       INTEGER NOT NULL,
  moisture_avg  REAL,
  moisture_min  REAL,
  moisture_max  REAL,
  temp_avg      REAL,
  flow_litres   REAL,
  PRIMARY KEY (device_id, zone_id, day)
);

-- Operator API tokens (task: API authentication). Only the SHA-256 of the secret is stored.
CREATE TABLE IF NOT EXISTS api_token (
  id           BIGSERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('owner','operator','admin')),
  token_hash   TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by   TEXT NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  revoked_at   TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  rotated_from BIGINT
);
