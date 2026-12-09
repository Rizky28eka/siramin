#pragma once
// Copy to include/secrets.h and fill in. secrets.h is git-ignored; never commit it.
#define WIFI_SSID ""
#define WIFI_PASSWORD ""
#define MQTT_HOST ""
#define MQTT_PORT 8883
#define MQTT_USER ""        // per-device credential, matches the broker ACL
#define MQTT_PASS ""
#define DEVICE_ID "node-1"  // same as the MQTT username / ACL entry
#define ZONE_ID 1
#define MQTT_USE_TLS 1      // 0 only for a bench broker on a trusted network
// PEM of the CA that signed the broker certificate (required when MQTT_USE_TLS is 1).
#define MQTT_CA_PEM ""
