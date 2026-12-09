# Grafana

Grafana is installed by hand on the VPS (apt or tarball). Provisioning is read-only
configuration, so the dashboard cannot be edited in the UI by accident.

## Files

- `provisioning/datasources/siramin.yaml`: PostgreSQL data source (uid `siramin-db`). Host, user, database and password come from the environment variables `SIRAMIN_DB_HOST`, `SIRAMIN_DB_USER`, `SIRAMIN_DB_NAME`, `SIRAMIN_DB_PASSWORD` (set them in the Grafana service environment file, never in the repository). Use a database role with `SELECT` only.
- `provisioning/dashboards/siramin.yaml`: loads dashboards from `/var/lib/grafana/dashboards/siramin`.
- `dashboards/siramin-field.json`: "Siramin: field overview" (the daily litres panel reads the `reading_daily` summary, so its day boundaries match the report; threshold colours and reference lines are DEMO values). A zone selector, four cards (soil moisture, air temperature, air humidity, water flow), charts for moisture, temperature and humidity, and flow, litres per day, and a pump-events table. Default range 24 h, refresh 1 min.

## Install (manual)

```bash
sudo grafana-cli plugins install grafana-postgresql-datasource   # not bundled in Grafana 13
sudo cp infra/grafana/provisioning/datasources/siramin.yaml /etc/grafana/provisioning/datasources/
sudo cp infra/grafana/provisioning/dashboards/siramin.yaml  /etc/grafana/provisioning/dashboards/
sudo mkdir -p /var/lib/grafana/dashboards/siramin
sudo cp infra/grafana/dashboards/siramin-field.json /var/lib/grafana/dashboards/siramin/
# put the SIRAMIN_DB_* variables in /etc/default/grafana-server (or the unit's EnvironmentFile), then:
sudo systemctl restart grafana-server
```

## What was verified

Checked on Grafana 13.3.1 (Homebrew, macOS) with plain PostgreSQL and seeded sample data in a throwaway database: the data source and the dashboard provisioned without errors, and all nine queries (the zone variable and every panel) returned data through Grafana's query API.

Not verified: `timescaledb: true` (the `time_bucket` path; tested with `false` only), a real browser rendering of the panels (no screenshot was taken), Grafana on Linux, and data from a real device. The pump-event table is empty until phase 2 writes events. The litres-per-day panel is an estimate from flow readings, and a gap longer than 5 minutes counts as 5 minutes.
