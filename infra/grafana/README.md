# Grafana

Grafana is installed by hand on the VPS (apt or tarball). Provisioning files go
in `/etc/grafana/provisioning/`.

Planned: a read-only PostgreSQL data source pointing at the Timescale database
(user with `SELECT` only), and dashboards for moisture, temperature, flow and
pump history per zone. Dashboards are not built yet.
