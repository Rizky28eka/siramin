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

## PostgreSQL and TimescaleDB (not yet tested)

Install PostgreSQL and the TimescaleDB package for your distribution, create a
database and a user, then apply `infra/timescale/001_schema.sql`.

## Grafana (not yet tested)

See `infra/grafana/README.md` (provisioning and dashboard exist; checked locally against plain PostgreSQL only).

## Backend service (not yet tested)

Build with `npm ci && npm run build` in `backend/`, put the settings in an
environment file readable only by the service user, and run `node dist/server.js`
under systemd behind Nginx.
