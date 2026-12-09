#pragma once
// Non-secret hardware and timing settings. Secrets live in secrets.h (not in git).

#define SAMPLE_INTERVAL_MS 60000UL   // one published reading per interval
#define SAMPLES_PER_READING 5        // median of this many raw samples (max 15)
#define SAMPLE_SPACING_MS 20
#define EMA_ALPHA 0.3f
#define CONTROL_INTERVAL_MS 1000UL   // pump safety checks run this often
#define PUMP_MAX_MANUAL_MS 300000UL  // a manual command never runs longer than this

// Pins (ESP32-S3 DevKitC-1). Adjust to the real wiring.
#define PIN_I2C_SDA 8
#define PIN_I2C_SCL 9
#define PIN_SOIL_ADC 4               // capacitive soil-moisture sensor, analog out
#define PIN_FLOW_PULSE 5             // flow sensor pulse output
#define PIN_TANK_EMPTY 6             // float switch: LOW = tank empty (input pull-up)
#define PIN_PUMP_RELAY 7             // driven only by PumpSupervisor; OFF at boot
#define PUMP_RELAY_OFF_LEVEL LOW     // set to HIGH for an active-low relay board

// Soil-moisture calibration, raw ADC counts. EXAMPLE VALUES, NOT MEASURED:
// measure dry air and water with the real sensor before trusting the percentage.
#define SOIL_RAW_DRY 3200.0f
#define SOIL_RAW_WET 1400.0f

#define FLOW_PULSES_PER_LITRE 450.0f // YF-S201 class sensor; verify against a measured litre

// Readings kept while the network is down (RAM ring, mirrored to flash only during an outage).
// 1440 readings = one day at the default 60 s interval; the oldest are dropped first.
#define BUFFER_CAPACITY 1440
#define JOURNAL_PATH "/readings.bin"
#define REPLAY_BATCH 5               // buffered readings sent per pass of loop()
#define REPLAY_MIN_GAP_MS 50         // pause between replay batches so the broker is not flooded

#define MIN_VALID_UNIX_TS 1700000000UL  // clock counts as synchronised after this
