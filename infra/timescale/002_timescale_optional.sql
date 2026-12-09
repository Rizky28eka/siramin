-- OPTIONAL: TimescaleDB acceleration. Runs only when the extension is installed; otherwise it does
-- nothing except print a notice, and plain PostgreSQL (001) remains the working schema.
--
-- Status: the statements below are NOT verified against a running TimescaleDB in this repository
-- (the extension was not installable in the sandbox). Apply only after testing on a copy.
-- Raw-data retention stays with the backend job (backend/src/maintenance/retention.ts); a
-- Timescale retention policy would replace that job and is therefore left commented out.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb') THEN
    CREATE EXTENSION IF NOT EXISTS timescaledb;
    PERFORM create_hypertable('reading', 'ts', if_not_exists => TRUE, migrate_data => TRUE);
    -- hourly aggregate for dashboards; daily totals stay in reading_daily (local day definition)
    CREATE MATERIALIZED VIEW IF NOT EXISTS reading_hourly
      WITH (timescaledb.continuous) AS
      SELECT time_bucket('1 hour', ts) AS bucket, device_id, zone_id,
             avg(moisture_pct) AS moisture_avg, min(moisture_pct) AS moisture_min, max(moisture_pct) AS moisture_max,
             avg(temp_c) AS temp_avg, avg(flow_lpm) AS flow_avg, count(*) AS samples
      FROM reading
      GROUP BY bucket, device_id, zone_id
      WITH NO DATA;
    PERFORM add_continuous_aggregate_policy('reading_hourly',
      start_offset => INTERVAL '3 days', end_offset => INTERVAL '1 hour',
      schedule_interval => INTERVAL '1 hour', if_not_exists => TRUE);
    -- PERFORM add_retention_policy('reading', INTERVAL '90 days', if_not_exists => TRUE);
  ELSE
    RAISE NOTICE 'timescaledb is not installed: plain PostgreSQL schema in use';
  END IF;
END $$;
