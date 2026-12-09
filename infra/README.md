# Infrastructure (manual, no containers)

Everything here is installed by hand on a Linux VPS. None of it has been
installed or run from this repository yet; steps are marked "not yet tested".

## Mosquitto (not yet tested)

```bash
sudo apt install mosquitto mosquitto-clients
sudo mosquitto_passwd -c /etc/mosquitto/siramin.passwd backend
sudo mosquitto_passwd /etc/mosquitto/siramin.passwd node01
sudo cp infra/mosquitto/mosquitto.conf /etc/mosquitto/conf.d/siramin.conf
sudo cp infra/mosquitto/siramin.acl.example /etc/mosquitto/siramin.acl
sudo systemctl restart mosquitto
```

TLS certificates (CA, server cert and key) are issued by the owner and placed
in `/etc/mosquitto/certs/`.

## PostgreSQL (plain is the supported base)

Create a database and a user, then apply `infra/timescale/001_schema.sql`. That file needs no
extension. TimescaleDB is optional: `002_timescale_optional.sql` does something only where the
extension is installed, and it is **not tested** (see `docs/keputusan.md`, section 8).

## Grafana (not yet tested)

See `infra/grafana/README.md` (provisioning and dashboard exist; checked locally against plain PostgreSQL only).

## Backend service (not yet tested)

Build with `npm ci && npm run build` in `backend/`, put the settings in an
environment file readable only by the service user, and run `node dist/server.js`
under systemd behind Nginx.

## Operator commands on the server

Run these in `backend/` after `npm run build`. Each prints only what it must.

```bash
# first owner token (once, by the installer); the token is printed once, store it at once
npm run token -- create --name pemilik --role owner --days 30
npm run token -- list
npm run token -- rotate --id 3        # old token stops working at once
npm run token -- revoke --id 3

# weekly water report for one zone (CSV to a file, summary to stderr)
npm run report -- --zone 1 --from 2026-12-01 --to 2026-12-07 --out kebun-a.csv

# sign a firmware image (the key is read from the environment or a file outside the repository)
SIRAMIN_OTA_KEY_FILE=/secure/ota.pem npm run ota-sign -- --image firmware.bin --version 4 --out-dir /secure/releases/4
```

Environment settings are in `backend/.env.example`. Values labelled DEMO there are examples until the
installation is calibrated.

