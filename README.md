<div align="right">

**English** · [Bahasa Indonesia](README.id.md)

</div>

# Siramin: automatic irrigation based on sensors and IoT

[![ESP32](https://img.shields.io/badge/ESP32-E7352C?style=flat-square&logo=espressif&logoColor=white)](#tech-stack)
[![PlatformIO](https://img.shields.io/badge/PlatformIO-F5822A?style=flat-square&logo=platformio&logoColor=white)](#tech-stack)
[![MQTT](https://img.shields.io/badge/MQTT-660066?style=flat-square&logo=mqtt&logoColor=white)](#tech-stack)
[![Node.js](https://img.shields.io/badge/Node.js-339933?style=flat-square&logo=nodedotjs&logoColor=white)](#tech-stack)
[![Fastify](https://img.shields.io/badge/Fastify-000000?style=flat-square&logo=fastify&logoColor=white)](#tech-stack)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](#tech-stack)

Siramin measures soil and air conditions and waters by rule, so a small farm uses water as needed and keeps a record of every season. Sensor nodes in the field read soil moisture, temperature, humidity and water flow, and send them over MQTT. The server stores the time series, evaluates the irrigation rules and commands the pump; the node keeps its own safety limits and never depends on the server to stop a pump. The owner watches a Grafana dashboard and receives alerts on Telegram. Built as a complete IoT thesis project: circuit, firmware, network, database and dashboard, with a documentation pack that can be defended.

**Product form:** hardware (microcontroller and sensors), firmware, a data service and a monitoring dashboard, with full thesis documentation.

## Table of contents

- [Background](#background)
- [Roles and permissions](#roles-and-permissions)
- [Features](#features)
- [Benefits](#benefits)
- [Design reference](#design-reference)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Data model](#data-model)
- [Key flows](#key-flows)
- [Security and reliability](#security-and-reliability)
- [Testing](#testing)
- [Development phases](#development-phases)
- [Customization](#customization)
- [Status](#status)
- [Getting started](#getting-started)
- [Author](#author)

## Background

Students need a complete, testable IoT project, not just a sensor that turns on a lamp. Small farmers water by estimate, so water is wasted or plants go dry, and there is no data to learn from season to season. Pumps run dry, tanks empty unnoticed, and a stuck relay can flood a bed or burn a motor.

Data-driven irrigation saves water and labour, and it spans electronics, embedded systems, networking and data, which is rich to discuss and test in a thesis. The hard part is not switching a pump; it is doing so safely when sensors drift, Wi-Fi drops, power flickers or the server is down.

## Roles and permissions

One client per installation, not multi-tenant. Roles are access control inside one farm, enforced on the server (API and MQTT broker ACL). Hiding a button in the dashboard is never the control.

| Role | Who | Can | Cannot |
| --- | --- | --- | --- |
| **Owner** | The land owner | Everything: zones, rules, thresholds, schedules, devices, calibration, firmware releases, alert recipients, users, reports, backups | Delete the audit log, raise a pump's hard limits above what the firmware enforces |
| **Operator** | A farm worker | View live data and history, start or stop a pump manually for a limited time, acknowledge alerts, record maintenance notes | Change rules, thresholds, calibration, devices or users, extend a manual run beyond the configured cap |
| **Admin** | The installer or the student (technical) | Register and deactivate devices, rotate credentials, push signed firmware, read logs, run backups and restores | Change irrigation rules or thresholds, see Telegram tokens in clear text |
| **Device** | A sensor node (machine identity) | Publish its own readings and status, read its own commands | Read other devices' topics, publish commands, change any setting |

Every manual command, rule change, calibration change and firmware release is written to the audit log with who, what, why and when.

## Features

**Device and firmware**
- Periodic sampling (default every 60 s, configurable) of capacitive soil moisture, air temperature and humidity (SHT31) and water flow, with a median of several samples followed by an exponential moving average; per-sensor two-point calibration (dry air and water) mapped to percent and clamped to 0 to 100.
- A reading outside the physical range, a sensor that does not answer on I2C, or a value that stays identical for hours is marked invalid and never used to start a pump.
- Data buffered in LittleFS as a ring buffer when the network is down, sent oldest-first on reconnect with the original timestamp and a sequence number, so the server can detect gaps and drop duplicates; when the buffer is full the oldest raw samples are dropped first, and the loss is reported.
- Time kept by NTP when online and by the RTC counter otherwise; readings carry a flag when the clock was unsynchronised.
- Signed over-the-air (OTA) updates: the node verifies the signature and version before switching partitions, boots the new image on probation, and rolls back to the previous one if it does not confirm health within a time limit.
- Task watchdog, brown-out handling (the pump is forced off at boot until the node has read a valid sensor), low-power sleep between samples when running on battery or solar, and battery voltage reporting.
- Device registration with a unique identity; credentials can be rotated without reflashing.

**Irrigation control**
- Threshold rule with hysteresis: start at or below the lower moisture, stop at or above the upper; inside the band the pump keeps its state, so it never cycles on and off. The lower threshold must be below the upper one; the configuration is rejected otherwise.
- Minimum on and minimum rest time per pump, a hard maximum run time per cycle, and a daily water cap per zone.
- Pump guards on the node: an empty tank stops the pump at once, no flow detected after a grace period (dry running or a blocked line) stops it and latches a fault, and a latched fault needs an operator to clear it. None of these depend on the server.
- Time schedules (for example a morning cycle) that run only if moisture says the soil needs water, or unconditionally if the owner chooses; rain or high-moisture skip is a rule, not a guess.
- Automatic, scheduled and manual modes per zone. A manual command always has a duration, is capped by the configured maximum, and expires on its own; losing contact never leaves a pump on, because the node stops when the command expires.
- Multiple zones with their own sensors, valves or pumps and rules; zones can be disabled for maintenance.
- A command is acknowledged by the node; if no acknowledgement arrives, the server retries a bounded number of times and then raises an alert instead of assuming it worked.

**Data and analytics**
- Time-series storage with hourly and daily aggregates and a retention policy for raw data.
- Water-need estimates from moisture decay between waterings and temperature trends, shown as a suggestion, never applied automatically.
- Anomaly detection: stuck sensor, implausible spike or drop, moisture not rising after watering (clogged emitter or sensor off the root zone), and flow with the pump off (a leaking valve).
- Litres used per zone per day from the flow sensor, compared with the same period before.

**Alerts and reporting**
- Telegram alerts through an adapter: critical moisture, pump on too long, no flow, empty tank, device offline (silent for more than three intervals), failed OTA and low battery.
- Alert states: raised, acknowledged, resolved; the same condition does not send a message every minute (a repeat interval and a daily summary), and quiet hours apply except for critical faults.
- Water-consumption reports per zone and period, exported as CSV.
- The Telegram bot answers `/status` and `/zones` for allowed chat IDs only, and accepts `/pump <zone> <minutes>` for operators within the manual cap.

**Thesis documentation pack:** circuit schematic and parts list, sensor accuracy and calibration tests against a reference, latency and packet-loss tests, offline buffer and recovery tests, pump safety tests and test cases for the irrigation rules.

## Benefits

**For the student (thesis author):** a complete IoT project with device, network, data and dashboard, plus testing documentation that can be defended.

**For the land owner:** water is used as needed, an empty tank or a dry-running pump is caught early, and season data is kept for the next planting.

## Design reference

A style reference, not a copy. Images are in `../../refrensi-design/`.

- `web/dashboard/dashboard-atex-market-overview-dark.png`: a charcoal-black dark theme with a narrow sidebar, four big number cards with green and red up/down indicators, a main chart with view choices (Line, Candle, Depth) and a LIVE badge, a time-range picker (24H, 7D, 30D), a price asset list and a recent-activity table with status.
- Used on the field dashboard: moisture, temperature and water-flow cards; a live sensor chart with a time-range picker and a LIVE badge; a zone list with the latest values; and a watering-history table with Filled/Pending status as the model for done/waiting status.

## Architecture

```mermaid
flowchart LR
    A["Sensor node (ESP32-S3)<br/>sensors, pump relay,<br/>local safety limits, LittleFS buffer"] -- "MQTT over TLS" --> B["Mosquitto<br/>(per-device ACL)"]
    B --> C["Fastify backend<br/>validate, rules, commands"]
    C --> D[("PostgreSQL + TimescaleDB")]
    D --> E["Grafana"]
    C -- "pump command" --> B
    C --> F["Telegram adapter"]
    G["Owner / operator"] --> E
    G --> F
```

## Tech stack

Field devices are low-power with an unstable connection, so a microcontroller with a local buffer and a light protocol. Sensor data is a time series, so a database designed for it. Everything is installed by hand on one VPS; containers are not used in this repository.

| Layer | Technology | Why |
| --- | --- | --- |
| Device | ESP32-S3 with capacitive soil-moisture sensors, SHT31, a flow sensor and a pump relay | Built-in Wi-Fi, low power and plenty of references. |
| Firmware | C++ with PlatformIO and FreeRTOS (Arduino framework) | Sampling, network and control tasks run separately; pure logic lives in a library that also builds on the host for tests. |
| On-device storage | LittleFS | A buffer when the network is down. |
| Protocol | MQTT over TLS (Mosquitto), QoS 1, per-device credentials and ACL | Light and reliable for weak networks. |
| Backend | Node.js 24 with TypeScript and Fastify, zod for payload validation | An MQTT subscriber and a light API, easy to explain; typed validation rejects bad payloads. |
| Database | PostgreSQL with TimescaleDB, one database per installation | Efficient time-series aggregation. Not multi-tenant. |
| Dashboard | Grafana | Time-series charts without building from scratch. |
| Notifications | Telegram bot through an adapter | Fast alerts without an extra app; can be switched off by configuration. |
| Tests | Vitest (backend), Unity with `pio test -e native` (firmware logic) | Logic is tested on a laptop without hardware. |

## Data model

Device, Zone, Sensor, Reading, Calibration, IrrigationRule, Schedule, PumpCommand, PumpEvent, Alert, FirmwareVersion, User, AuditLog. A first schema sketch is in `infra/timescale/001_schema.sql` (device, zone, reading hypertable, pump events, audit log); it has not been applied to a database yet.

## Key flows

- **Reading:** sample, filter, validate, publish (or buffer), server validates the payload, stores it, evaluates the rule, and may command the pump. A duplicate or out-of-order sequence number is stored once and a gap is reported.
- **Pump cycle:** `idle`, `running` (started by rule, schedule or manual command), `stopping`, back to `idle`; `fault` is entered on empty tank, no flow, maximum run or invalid sensor and latches until an operator clears it.
- **Command:** `requested`, `delivered`, `acknowledged` by the node, or `expired` and retried a bounded number of times, then an alert.
- **Device:** `registered`, `active`, `offline` (silent), `deactivated` (credentials revoked at the broker).
- **Firmware update:** `offered`, `downloaded`, `verified`, `installed` on probation, then `confirmed` or `rolled back`.
- **Alert:** `raised`, `acknowledged`, `resolved`, with repeat and quiet-hour rules.

## Security and reliability

- Authorisation is checked on the server and the broker: each device has its own username and ACL and can only publish under its own topics.
- Communication uses TLS; passwords and the Telegram token live in environment files outside the repository, never in source.
- Pump safety does not depend on the server: the node enforces maximum run, empty tank and no-flow limits, and a manual command expires on the node.
- A power loss or brown-out leaves the pump off at boot until a valid reading exists.
- Firmware is signed; a failed update is rolled back automatically.
- Payloads are validated against a schema; out-of-range values are rejected, not stored.
- Telegram commands are accepted only from configured chat IDs, and the integration can be turned off.
- Audit log is append-only. Daily database backup with retention and a restore that is actually tested.

## Testing

- Logic tests that already exist: filters, calibration and the pump controller (hysteresis, minimum times, maximum run, no flow, empty tank, invalid sensor) run on the host with `pio test -e native`; payload validation, configuration and the server-side rule run with Vitest.
- Still to do: sensor accuracy and calibration against a reference; packet-loss and latency at several distances and loads; behaviour when the network or broker drops and when it returns (buffer replay, duplicates); pump-safety tests on the bench with a real relay and a dummy load (empty tank, stuck command, unplugged flow sensor, power cut mid-run); OTA update, bad image and rollback; irrigation rules against simulated and recorded data; permission tests for every role and for broker ACLs.
- Field tests: a full season on one zone, with measured water use against the old routine. Nothing has been measured yet; results are reported only when they exist.

## Development phases

1. One sensor node sends data to the server and dashboard.
2. Pump control with rules and safeguards.
3. Offline buffer, OTA and alerts.
4. Multiple zones, analytics and reports.

## Customization

Farm name and logo on the dashboard; the number of zones, moisture thresholds, schedules, the maximum pump duration and daily water cap, sampling interval, quiet hours, alert recipients and Telegram on or off, through configuration.

## Status

The project skeleton is installed. The backend (Fastify, TypeScript) builds, lints and passes 138 tests; the firmware logic library passes 47 host tests with `pio test -e native`. The ESP32-S3 firmware (sampling, median + EMA filtering, MQTT publish, pump supervisor with on-node safety limits and expiring manual commands) **compiles** with `pio run -e esp32s3` but has **not been flashed or tested on a device**, and Mosquitto, TimescaleDB and Grafana configuration files exist but have **not been installed or run**. The MQTT subscriber that validates and stores readings in PostgreSQL exists and is tested against an in-process broker (Aedes) and plain PostgreSQL; it has **not been tested with real Mosquitto and TimescaleDB**. A Grafana dashboard (moisture, temperature, humidity, flow, litres per day, pump events) is provisioned and its queries were verified on Grafana 13 with sample data in plain PostgreSQL; it has not been viewed with real device data. A Telegram adapter (alerts out, `/status`, `/zones` and operator-only `/pump` in) is tested against a local fake Telegram server only; no real bot has been connected, and alerts are raised automatically (pump faults, critical moisture, unacknowledged commands, silent devices), stored, and survive a restart, verified against a local broker and PostgreSQL only. There is no server-side pump API for operators yet.

## Getting started

### Requirements

- Node.js 24+ and npm (tested with 24)
- Python 3 and PlatformIO Core (`pip install platformio`) for the firmware tests

### Backend

```bash
cd backend
npm ci
npm run lint
npm test
npm run build
cp .env.example .env     # then fill in values; never commit .env
npm run dev              # http://127.0.0.1:3000/healthz  (not yet tested by hand)
```

### Firmware logic tests (host, no hardware)

```bash
cd firmware
pio test -e native
```

### Not yet tested

- `pio run -e esp32s3` (compiling for the board) and flashing: needs the ESP32 toolchain and hardware.
- Manual installation of Mosquitto, PostgreSQL with TimescaleDB, Grafana and the backend service on a VPS: see `infra/README.md`.

## Author

**Rizky Eka Haryadi**  
[GitHub](https://github.com/Rizky28eka) · [LinkedIn](https://www.linkedin.com/in/rizky28eka/) · [Portfolio](https://heyeka.io)
