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
