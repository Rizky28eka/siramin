#include <unity.h>
#include <math.h>
#include <string.h>
#include "filters.h"
#include "reading_payload.h"
#include "pump_controller.h"
#include "pump_supervisor.h"
#include "command_codec.h"
#include "reading_ring.h"
#include <array>
#include <deque>
#include <vector>
#include "reading_journal.h"
#include "ota_policy.h"
#include "moisture_tracker.h"

using namespace siramin;

void setUp() {}
void tearDown() {}

static PumpInput dry(float m) { return PumpInput{m, true, 1.0f, false, false}; }

void test_median_odd_even_and_outlier() {
  float a[] = {5, 1, 100};
  TEST_ASSERT_EQUAL_FLOAT(5, medianOf(a, 3));
  float b[] = {1, 2, 3, 4};
  TEST_ASSERT_EQUAL_FLOAT(2.5f, medianOf(b, 4));
  TEST_ASSERT_EQUAL_FLOAT(0, medianOf(a, 0));
}

void test_ema_seeds_then_smooths() {
  Ema e(0.5f);
  TEST_ASSERT_EQUAL_FLOAT(10, e.update(10));
  TEST_ASSERT_EQUAL_FLOAT(15, e.update(20));
}

void test_moisture_percent_calibration_and_clamp() {
  TEST_ASSERT_EQUAL_FLOAT(50, moisturePercent(2000, 3000, 1000));
  TEST_ASSERT_EQUAL_FLOAT(0, moisturePercent(3500, 3000, 1000));
  TEST_ASSERT_EQUAL_FLOAT(100, moisturePercent(500, 3000, 1000));
}

void test_hysteresis_no_chatter_in_band() {
  PumpConfig c; c.minOnMs = 0; c.minOffMs = 0;
  PumpController p(c);
  TEST_ASSERT_FALSE(p.update(dry(40), 0));    // inside band, stays off
  TEST_ASSERT_TRUE(p.update(dry(25), 1000));  // below onBelow
  TEST_ASSERT_TRUE(p.update(dry(40), 2000));  // inside band, stays on
  TEST_ASSERT_FALSE(p.update(dry(46), 3000)); // above offAbove
  TEST_ASSERT_FALSE(p.update(dry(40), 4000)); // inside band, stays off
}

void test_minimum_on_and_off_times() {
  PumpConfig c; c.minOnMs = 30000; c.minOffMs = 60000;
  PumpController p(c);
  TEST_ASSERT_TRUE(p.update(dry(20), 0));
  TEST_ASSERT_TRUE(p.update(dry(50), 10000));   // wet but minimum on not reached
  TEST_ASSERT_FALSE(p.update(dry(50), 30000));
  TEST_ASSERT_FALSE(p.update(dry(20), 40000));  // dry but still resting
  TEST_ASSERT_TRUE(p.update(dry(20), 90000));
}

void test_max_run_latches_fault() {
  PumpConfig c; c.minOnMs = 0; c.maxRunMs = 5000;
  PumpController p(c);
  TEST_ASSERT_TRUE(p.update(dry(10), 0));
  TEST_ASSERT_FALSE(p.update(dry(10), 5000));
  TEST_ASSERT_EQUAL((int)PumpFault::MaxRun, (int)p.fault());
  TEST_ASSERT_FALSE(p.update(dry(10), 6000));  // latched
  p.clearFault();
  TEST_ASSERT_TRUE(p.update(dry(10), 200000));
}

void test_no_flow_after_grace_stops_pump() {
  PumpConfig c; c.minOnMs = 0; c.flowGraceMs = 1000;
  PumpController p(c);
  PumpInput in{10, true, 0.0f, false, false};
  TEST_ASSERT_TRUE(p.update(in, 0));
  TEST_ASSERT_TRUE(p.update(in, 500));   // still in grace
  TEST_ASSERT_FALSE(p.update(in, 1000));
  TEST_ASSERT_EQUAL((int)PumpFault::NoFlow, (int)p.fault());
}

void test_empty_tank_stops_immediately_even_in_min_on() {
  PumpConfig c; c.minOnMs = 30000;
  PumpController p(c);
  TEST_ASSERT_TRUE(p.update(dry(10), 0));
  PumpInput in{10, true, 1.0f, true, false};
  TEST_ASSERT_FALSE(p.update(in, 100));
  TEST_ASSERT_EQUAL((int)PumpFault::EmptyTank, (int)p.fault());
}

void test_invalid_sensor_never_starts() {
  PumpController p{PumpConfig{}};
  PumpInput in{0, false, 1.0f, false, false};
  TEST_ASSERT_FALSE(p.update(in, 0));
}

void test_flow_from_pulses() {
  // 450 pulses per litre, 450 pulses in 60 s = 1 L/min.
  TEST_ASSERT_FLOAT_WITHIN(0.001f, 1.0f, flowLpm(450, 60000, 450.0f));
  TEST_ASSERT_EQUAL_FLOAT(0, flowLpm(0, 60000, 450.0f));
  TEST_ASSERT_EQUAL_FLOAT(0, flowLpm(10, 0, 450.0f));      // no elapsed time
  TEST_ASSERT_EQUAL_FLOAT(0, flowLpm(10, 1000, 0.0f));     // bad calibration
}

void test_payload_matches_backend_schema() {
  char buf[160];
  ReadingSample s{7, 1700000000u, 41.5f, 24.25f, 63.0f, 0.0f, false};
  size_t n = buildReadingJson(s, buf, sizeof buf);
  TEST_ASSERT_GREATER_THAN(0, (int)n);
  TEST_ASSERT_EQUAL_STRING(
      "{\"seq\":7,\"ts\":1700000000,\"moisturePct\":41.50,\"tempC\":24.25,"
      "\"humidityPct\":63.00,\"flowLpm\":0.00,\"tankEmpty\":false}",
      buf);
  TEST_ASSERT_EQUAL((int)strlen(buf), (int)n);
}

void test_payload_refuses_small_buffer_and_bad_values() {
  char tiny[20];
  ReadingSample ok{1, 1700000000u, 40, 20, 50, 0, true};
  TEST_ASSERT_EQUAL(0, (int)buildReadingJson(ok, tiny, sizeof tiny));
  char buf[160];
  ReadingSample bad = ok;
  bad.moisturePct = 140;  // outside the backend range
  TEST_ASSERT_EQUAL(0, (int)buildReadingJson(bad, buf, sizeof buf));
  bad = ok;
  bad.tempC = NAN;
  TEST_ASSERT_EQUAL(0, (int)buildReadingJson(bad, buf, sizeof buf));
  bad = ok;
  bad.ts = 0;  // clock not synchronised yet
  TEST_ASSERT_EQUAL(0, (int)buildReadingJson(bad, buf, sizeof buf));
}

// ---- task 2.1: boot gate and time-limited manual commands ----

void test_boot_gate_blocks_everything_until_first_valid_reading() {
  PumpController p{PumpConfig{}};
  PumpInput noSensor{0, false, 0.0f, false, true};  // manual requested, sensor not valid yet
  TEST_ASSERT_FALSE(p.update(noSensor, 0));
  TEST_ASSERT_FALSE(p.update(noSensor, 60000));
  PumpInput wet{60, true, 0.0f, false, false};      // first valid reading, wet soil: still off
  TEST_ASSERT_FALSE(p.update(wet, 61000));
  PumpInput manual{60, true, 0.0f, false, true};    // armed now, manual may start
  TEST_ASSERT_TRUE(p.update(manual, 62000));
}

void test_manual_command_requires_duration_and_is_capped() {
  ManualCommand m(300000);
  TEST_ASSERT_FALSE(m.start(0, 1000));              // no duration: rejected
  TEST_ASSERT_FALSE(m.active(1000));
  TEST_ASSERT_TRUE(m.start(900000, 1000));          // asks for 15 min, cap is 5 min
  TEST_ASSERT_EQUAL_UINT32(300000, m.grantedMs());
  TEST_ASSERT_TRUE(m.active(1000 + 299999));
  TEST_ASSERT_FALSE(m.active(1000 + 300000));       // expires on its own
}

void test_manual_command_expiry_survives_millis_wraparound() {
  ManualCommand m(300000);
  uint32_t start = 0xFFFFFFFFu - 1000;              // millis() about to wrap
  TEST_ASSERT_TRUE(m.start(60000, start));
  TEST_ASSERT_TRUE(m.active(start + 30000));        // wrapped to a small number
  TEST_ASSERT_FALSE(m.active(start + 60000));
}

void test_manual_cancel_stops_command() {
  ManualCommand m(300000);
  m.start(60000, 0);
  m.cancel();
  TEST_ASSERT_FALSE(m.active(1000));
}

static SupervisorInput sup(float moisture, bool valid, float flow, bool tank) {
  return SupervisorInput{moisture, valid, flow, tank};
}

void test_supervisor_manual_run_expires_on_node_without_server() {
  PumpSupervisor s{PumpConfig{}, 300000};
  s.update(sup(60, true, 0, false), 0);             // arm with a valid, wet reading
  TEST_ASSERT_TRUE(s.manualStart(120000, 1000));
  TEST_ASSERT_TRUE(s.update(sup(60, true, 1.0f, false), 2000));
  // the server never sends a stop; the node stops by itself at expiry
  TEST_ASSERT_TRUE(s.update(sup(60, true, 1.0f, false), 100000));
  TEST_ASSERT_FALSE(s.update(sup(60, true, 1.0f, false), 1000 + 120000));
}

void test_supervisor_refuses_manual_before_armed() {
  PumpSupervisor s{PumpConfig{}, 300000};
  TEST_ASSERT_TRUE(s.manualStart(60000, 0));        // accepted as a request...
  TEST_ASSERT_FALSE(s.update(sup(0, false, 0, false), 100));  // ...but nothing runs
  TEST_ASSERT_FALSE(s.update(sup(0, false, 0, false), 5000));
  // the sensor comes alive while the old request would still be inside its duration:
  TEST_ASSERT_FALSE(s.update(sup(60, true, 0, false), 6000));  // request was dropped, not queued
}

void test_supervisor_fault_cancels_manual_so_it_does_not_resume() {
  PumpSupervisor s{PumpConfig{}, 300000};
  s.update(sup(60, true, 0, false), 0);
  s.manualStart(300000, 1000);
  TEST_ASSERT_TRUE(s.update(sup(60, true, 1.0f, false), 2000));
  TEST_ASSERT_FALSE(s.update(sup(60, true, 1.0f, true), 3000));   // tank empties
  TEST_ASSERT_EQUAL((int)PumpFault::EmptyTank, (int)s.fault());
  TEST_ASSERT_EQUAL((int)ClearResult::Cleared, (int)s.clearFault(sup(60, true, 0, false)));  // operator refills and clears
  TEST_ASSERT_FALSE(s.update(sup(60, true, 1.0f, false), 4000));   // old command must not restart
}

void test_supervisor_reissued_manual_cannot_exceed_max_run() {
  PumpConfig cfg;                                    // maxRunMs = 600000
  PumpSupervisor s{cfg, 300000};
  s.update(sup(60, true, 1.0f, false), 0);
  bool stoppedByFault = false;
  for (uint32_t t = 1000; t <= 700000; t += 30000) {
    s.manualStart(300000, t);                        // an endless stream of fresh commands
    s.update(sup(60, true, 1.0f, false), t);
    if (s.fault() == PumpFault::MaxRun) { stoppedByFault = true; break; }
  }
  TEST_ASSERT_TRUE(stoppedByFault);
  TEST_ASSERT_FALSE(s.running());
}

// ---- task 2.2: command parsing and ack/event payloads ----

static ParseResult parse(const char* j, PumpCommand& c) { return parsePumpCommand(j, strlen(j), c); }

void test_parse_valid_on_and_off() {
  PumpCommand c{};
  TEST_ASSERT_EQUAL((int)ParseResult::Ok, (int)parse("{\"id\":12,\"action\":\"on\",\"durationS\":120}", c));
  TEST_ASSERT_EQUAL_UINT32(12, c.id);
  TEST_ASSERT_EQUAL((int)CommandAction::On, (int)c.action);
  TEST_ASSERT_EQUAL_UINT32(120, c.durationS);
  TEST_ASSERT_EQUAL((int)ParseResult::Ok, (int)parse("{\"id\":13,\"action\":\"off\"}", c));
  TEST_ASSERT_EQUAL((int)CommandAction::Off, (int)c.action);
}

void test_parse_rejects_bad_commands() {
  PumpCommand c{};
  TEST_ASSERT_EQUAL((int)ParseResult::BadJson, (int)parse("{nope", c));
  TEST_ASSERT_EQUAL((int)ParseResult::Invalid, (int)parse("{\"action\":\"on\",\"durationS\":60}", c));            // no id
  TEST_ASSERT_EQUAL((int)ParseResult::Invalid, (int)parse("{\"id\":1,\"action\":\"on\"}", c));                     // on needs a duration
  TEST_ASSERT_EQUAL((int)ParseResult::Invalid, (int)parse("{\"id\":1,\"action\":\"on\",\"durationS\":0}", c));
  TEST_ASSERT_EQUAL((int)ParseResult::Invalid, (int)parse("{\"id\":1,\"action\":\"on\",\"durationS\":-5}", c));
  TEST_ASSERT_EQUAL((int)ParseResult::Invalid, (int)parse("{\"id\":1,\"action\":\"on\",\"durationS\":1.5}", c));
  TEST_ASSERT_EQUAL((int)ParseResult::Invalid, (int)parse("{\"id\":1,\"action\":\"on\",\"durationS\":999999}", c));  // above the hard ceiling
  TEST_ASSERT_EQUAL((int)ParseResult::Invalid, (int)parse("{\"id\":1,\"action\":\"toggle\"}", c));
  TEST_ASSERT_EQUAL((int)ParseResult::Invalid, (int)parse("[1,2]", c));
}

void test_ack_and_event_payloads() {
  char buf[128];
  size_t n = buildAckJson(12, AckStatus::Rejected, "tank-empty", buf, sizeof buf);
  TEST_ASSERT_EQUAL_STRING("{\"id\":12,\"status\":\"rejected\",\"reason\":\"tank-empty\"}", buf);
  TEST_ASSERT_EQUAL((int)strlen(buf), (int)n);
  TEST_ASSERT_GREATER_THAN(0, (int)buildAckJson(3, AckStatus::Accepted, "", buf, sizeof buf));
  TEST_ASSERT_EQUAL_STRING("{\"id\":3,\"status\":\"accepted\"}", buf);

  n = buildPumpEventJson(1700000000u, "fault", "no-flow", buf, sizeof buf);
  TEST_ASSERT_EQUAL_STRING("{\"ts\":1700000000,\"kind\":\"fault\",\"reason\":\"no-flow\"}", buf);
  n = buildPumpEventJson(0, "start", "rule", buf, sizeof buf);   // clock not synced: no ts
  TEST_ASSERT_EQUAL_STRING("{\"kind\":\"start\",\"reason\":\"rule\"}", buf);
}

void test_payload_builders_refuse_unsafe_text_and_small_buffers() {
  char buf[128], tiny[10];
  TEST_ASSERT_EQUAL(0, (int)buildAckJson(1, AckStatus::Rejected, "bad\"quote", buf, sizeof buf));
  TEST_ASSERT_EQUAL(0, (int)buildPumpEventJson(1, "start", "a\\b", buf, sizeof buf));
  TEST_ASSERT_EQUAL(0, (int)buildAckJson(1, AckStatus::Accepted, "", tiny, sizeof tiny));
  TEST_ASSERT_EQUAL_STRING("no-flow", faultName(PumpFault::NoFlow));
  TEST_ASSERT_EQUAL_STRING("max-run", faultName(PumpFault::MaxRun));
}

void test_sequencer_classifies_new_duplicate_and_stale_ids() {
  CommandSequencer q;
  TEST_ASSERT_EQUAL((int)CommandOrder::New, (int)q.classify(1000));
  TEST_ASSERT_EQUAL((int)CommandOrder::Duplicate, (int)q.classify(1000));  // QoS 1 redelivery
  TEST_ASSERT_EQUAL((int)CommandOrder::Stale, (int)q.classify(999));       // an old "on" arriving after a newer command
  TEST_ASSERT_EQUAL((int)CommandOrder::New, (int)q.classify(1001));
  TEST_ASSERT_EQUAL((int)CommandOrder::Stale, (int)q.classify(1000));
}

void test_sequencer_remembers_the_answer_to_repeat_it() {
  CommandSequencer q;
  q.classify(7);
  q.remember(AckStatus::Rejected, "tank-empty");
  TEST_ASSERT_EQUAL((int)AckStatus::Rejected, (int)q.lastStatus());
  TEST_ASSERT_EQUAL_STRING("tank-empty", q.lastReason());
  q.remember(AckStatus::Accepted, "a-reason-that-is-far-too-long-to-store");
  TEST_ASSERT_EQUAL_STRING("a-reason-that-i", q.lastReason());              // truncated, never overflows
}

// ---- task 2.7: operator clears a latched fault ----

void test_clear_fault_without_fault_changes_nothing() {
  PumpSupervisor s{PumpConfig{}, 300000};
  s.update(sup(60, true, 0, false), 0);
  TEST_ASSERT_EQUAL((int)ClearResult::NoFault, (int)s.clearFault(sup(60, true, 0, false)));
}

void test_clear_fault_refused_while_tank_is_still_empty() {
  PumpSupervisor s{PumpConfig{}, 300000};
  s.update(sup(60, true, 0, false), 0);
  s.update(sup(60, true, 0, true), 1000);                                    // tank empties: latched
  TEST_ASSERT_EQUAL((int)PumpFault::EmptyTank, (int)s.fault());
  TEST_ASSERT_EQUAL((int)ClearResult::CauseActive, (int)s.clearFault(sup(60, true, 0, true)));
  TEST_ASSERT_EQUAL((int)PumpFault::EmptyTank, (int)s.fault());             // still latched
  TEST_ASSERT_EQUAL((int)ClearResult::Cleared, (int)s.clearFault(sup(60, true, 0, false)));
  TEST_ASSERT_EQUAL((int)PumpFault::None, (int)s.fault());
}

void test_clear_fault_refused_while_sensor_is_still_invalid() {
  PumpSupervisor s{PumpConfig{}, 300000};
  s.update(sup(60, true, 0, false), 0);                                      // armed
  TEST_ASSERT_FALSE(s.update(sup(20, true, 1.0f, false), 1000));             // dry soil alone does NOT start it (server decides)
  TEST_ASSERT_TRUE(s.manualStart(120000, 1100));
  TEST_ASSERT_TRUE(s.update(sup(20, true, 1.0f, false), 1200));              // a server command starts it
  s.update(sup(0, false, 1.0f, false), 2000);                                // sensor lost while running
  TEST_ASSERT_EQUAL((int)PumpFault::SensorInvalid, (int)s.fault());
  TEST_ASSERT_FALSE(s.running());
  TEST_ASSERT_EQUAL((int)ClearResult::CauseActive, (int)s.clearFault(sup(0, false, 0, false)));
  TEST_ASSERT_EQUAL((int)PumpFault::SensorInvalid, (int)s.fault());
  TEST_ASSERT_EQUAL((int)ClearResult::Cleared, (int)s.clearFault(sup(55, true, 0, false)));
}

void test_clear_no_flow_is_the_operators_call_and_a_repeat_latches_again() {
  PumpConfig cfg;                                                            // flowGraceMs = 15000
  PumpSupervisor s{cfg, 300000};
  s.update(sup(60, true, 0, false), 0);
  s.manualStart(300000, 1000);
  s.update(sup(60, true, 0, false), 2000);                                   // starts with no flow
  TEST_ASSERT_FALSE(s.update(sup(60, true, 0, false), 2000 + 15000));
  TEST_ASSERT_EQUAL((int)PumpFault::NoFlow, (int)s.fault());
  TEST_ASSERT_EQUAL((int)ClearResult::Cleared, (int)s.clearFault(sup(60, true, 0, false)));
  // the line is still blocked: the next run must stop and latch again, not run on
  s.manualStart(300000, 200000);
  TEST_ASSERT_TRUE(s.update(sup(60, true, 0, false), 200000));
  TEST_ASSERT_FALSE(s.update(sup(60, true, 0, false), 200000 + 15000));
  TEST_ASSERT_EQUAL((int)PumpFault::NoFlow, (int)s.fault());
}

void test_parse_clear_fault() {
  PumpCommand c{};
  TEST_ASSERT_EQUAL((int)ParseResult::Ok, (int)parse("{\"id\":5,\"action\":\"clear-fault\"}", c));
  TEST_ASSERT_EQUAL((int)CommandAction::ClearFault, (int)c.action);
  TEST_ASSERT_EQUAL_UINT32(5, c.id);
  TEST_ASSERT_EQUAL_UINT32(0, c.durationS);
  TEST_ASSERT_EQUAL((int)ParseResult::Invalid, (int)parse("{\"action\":\"clear-fault\"}", c));   // still needs an id
}

// ---- task 3.4: offline ring buffer ----

static ReadingSample rs(uint32_t seq, uint32_t ts = 1700000000u) {
  return ReadingSample{seq, ts, 40, 25, 60, 0, false};
}

void test_ring_is_first_in_first_out() {
  BufferedReading store[4];
  ReadingRing r(store, 4);
  TEST_ASSERT_TRUE(r.empty());
  TEST_ASSERT_NULL(r.oldest());
  r.popOldest();                                   // popping an empty ring is harmless
  TEST_ASSERT_EQUAL_UINT32(0, (uint32_t)r.size());
  TEST_ASSERT_FALSE(r.push(rs(1), 10));
  TEST_ASSERT_FALSE(r.push(rs(2), 20));
  TEST_ASSERT_FALSE(r.push(rs(3), 30));
  TEST_ASSERT_EQUAL_UINT32(3, (uint32_t)r.size());
  TEST_ASSERT_EQUAL_UINT32(1, r.oldest()->sample.seq);
  r.popOldest();
  TEST_ASSERT_EQUAL_UINT32(2, r.oldest()->sample.seq);
  TEST_ASSERT_EQUAL_UINT32(3, r.at(1)->sample.seq);
  TEST_ASSERT_NULL(r.at(2));                       // beyond the end
}

void test_ring_drops_the_oldest_when_full_and_counts_the_loss() {
  BufferedReading store[3];
  ReadingRing r(store, 3);
  TEST_ASSERT_FALSE(r.push(rs(1), 0));
  TEST_ASSERT_FALSE(r.push(rs(2), 0));
  TEST_ASSERT_FALSE(r.push(rs(3), 0));
  TEST_ASSERT_TRUE(r.push(rs(4), 0));              // full: seq 1 is dropped
  TEST_ASSERT_TRUE(r.push(rs(5), 0));              // and seq 2
  TEST_ASSERT_EQUAL_UINT32(3, (uint32_t)r.size());
  TEST_ASSERT_EQUAL_UINT32(3, r.oldest()->sample.seq);
  TEST_ASSERT_EQUAL_UINT32(5, r.at(2)->sample.seq);
  TEST_ASSERT_EQUAL_UINT32(2, r.lost());
  TEST_ASSERT_EQUAL_UINT32(2, r.takeLost());       // report once...
  TEST_ASSERT_EQUAL_UINT32(0, r.takeLost());       // ...then it starts again from zero
  TEST_ASSERT_EQUAL_UINT32(2, r.lost());           // the lifetime total stays
  r.push(rs(6), 0);
  TEST_ASSERT_EQUAL_UINT32(1, r.takeLost());
}

void test_ring_with_no_storage_never_crashes() {
  ReadingRing r(nullptr, 0);
  TEST_ASSERT_TRUE(r.push(rs(1), 0));              // nowhere to keep it: counted as lost
  TEST_ASSERT_TRUE(r.empty());
  TEST_ASSERT_NULL(r.oldest());
  TEST_ASSERT_EQUAL_UINT32(1, r.lost());
}

void test_ring_matches_a_reference_queue_over_many_wraparounds() {
  BufferedReading store[5];
  ReadingRing r(store, 5);
  std::deque<uint32_t> ref;
  uint32_t seed = 12345, seq = 0, lost = 0;
  for (int i = 0; i < 5000; i++) {
    seed = seed * 1664525u + 1013904223u;          // deterministic pseudo-random
    if ((seed >> 16) % 3 != 0) {                    // push twice as often as pop
      bool expectDrop = ref.size() == 5;
      uint32_t q = ++seq;
      bool dropped = r.push(rs(q), q);
      TEST_ASSERT_EQUAL(expectDrop, dropped);
      if (expectDrop) { ref.pop_front(); lost++; }
      ref.push_back(seq);
    } else if (!ref.empty()) {
      TEST_ASSERT_EQUAL_UINT32(ref.front(), r.oldest()->sample.seq);
      r.popOldest();
      ref.pop_front();
    }
    TEST_ASSERT_EQUAL_UINT32((uint32_t)ref.size(), (uint32_t)r.size());
    TEST_ASSERT_EQUAL_UINT32(lost, r.lost());
  }
  for (size_t i = 0; i < ref.size(); i++) TEST_ASSERT_EQUAL_UINT32(ref[i], r.at(i)->sample.seq);
}

void test_ring_fixes_unsynchronised_timestamps_from_uptime() {
  BufferedReading store[4];
  ReadingRing r(store, 4);
  r.push(rs(1, 0), 100);                           // taken at uptime 100 s, clock unknown
  r.push(rs(2, 0), 160);                           // uptime 160 s
  r.push(rs(3, 1700000500u), 220);                 // this one already had a real time
  // the clock syncs at uptime 400 s, unix 1700001000
  TEST_ASSERT_EQUAL_UINT32(2, (uint32_t)r.fixTimestamps(400, 1700001000u, 1700000000u));
  TEST_ASSERT_EQUAL_UINT32(1700001000u - 300, r.at(0)->sample.ts);
  TEST_ASSERT_EQUAL_UINT32(1700001000u - 240, r.at(1)->sample.ts);
  TEST_ASSERT_EQUAL_UINT32(1700000500u, r.at(2)->sample.ts);        // untouched
  TEST_ASSERT_EQUAL_UINT32(0, (uint32_t)r.fixTimestamps(500, 1700001100u, 1700000000u));  // nothing left to fix
}

void test_ring_does_not_invent_timestamps_without_a_valid_clock() {
  BufferedReading store[2];
  ReadingRing r(store, 2);
  r.push(rs(1, 0), 100);
  TEST_ASSERT_EQUAL_UINT32(0, (uint32_t)r.fixTimestamps(200, 5u, 1700000000u));   // clock still unsynchronised
  TEST_ASSERT_EQUAL_UINT32(0, r.oldest()->sample.ts);
  // a "now" earlier than the sample's own uptime cannot be turned into a time
  TEST_ASSERT_EQUAL_UINT32(0, (uint32_t)r.fixTimestamps(50, 1700001000u, 1700000000u));
  TEST_ASSERT_EQUAL_UINT32(0, r.oldest()->sample.ts);
  // a result that would land before the minimum valid time is refused too
  TEST_ASSERT_EQUAL_UINT32(0, (uint32_t)r.fixTimestamps(100 + 5000, 1700000100u, 1700000000u));
  TEST_ASSERT_EQUAL_UINT32(0, r.oldest()->sample.ts);
}

// ---- task 3.5: record format and journal (the file system itself is faked) ----

struct FakeStorage : RecordStorage {
  std::vector<std::array<uint8_t, kRecordSize>> recs;
  bool failAppend = false;
  int clears = 0;
  size_t recordCount() override { return recs.size(); }
  bool readRecord(size_t i, uint8_t* out) override {
    if (i >= recs.size()) return false;
    memcpy(out, recs[i].data(), kRecordSize);
    return true;
  }
  bool appendRecord(const uint8_t* r) override {
    if (failAppend) return false;
    std::array<uint8_t, kRecordSize> a;
    memcpy(a.data(), r, kRecordSize);
    recs.push_back(a);
    return true;
  }
  bool clear() override { recs.clear(); clears++; return true; }
};

void test_sample_values_valid_ignores_the_clock() {
  ReadingSample ok{1, 0, 40, 25, 60, 0, false};      // ts 0: clock unknown, still a valid reading
  TEST_ASSERT_TRUE(sampleValuesValid(ok));
  ok.moisturePct = NAN;
  TEST_ASSERT_FALSE(sampleValuesValid(ok));
  ok = ReadingSample{1, 0, 140, 25, 60, 0, false};
  TEST_ASSERT_FALSE(sampleValuesValid(ok));
}

void test_record_roundtrip_and_any_flipped_byte_is_rejected() {
  uint8_t rec[kRecordSize];
  ReadingSample in{4242, 1700000123u, 41.25f, 24.5f, 63.0f, 1.75f, true};
  encodeRecord(in, rec);
  ReadingSample out{};
  TEST_ASSERT_TRUE(decodeRecord(rec, out));
  TEST_ASSERT_EQUAL_UINT32(4242, out.seq);
  TEST_ASSERT_EQUAL_UINT32(1700000123u, out.ts);
  TEST_ASSERT_EQUAL_FLOAT(41.25f, out.moisturePct);
  TEST_ASSERT_EQUAL_FLOAT(1.75f, out.flowLpm);
  TEST_ASSERT_TRUE(out.tankEmpty);
  for (size_t i = 0; i < kRecordSize; i++) {         // a torn or damaged write must never decode
    uint8_t bad[kRecordSize];
    memcpy(bad, rec, kRecordSize);
    bad[i] ^= 0x01;
    TEST_ASSERT_FALSE_MESSAGE(decodeRecord(bad, out), "a flipped byte was accepted");
  }
  uint8_t zeros[kRecordSize] = {0};
  TEST_ASSERT_FALSE(decodeRecord(zeros, out));
}

void test_record_with_valid_crc_but_impossible_values_is_rejected() {
  uint8_t rec[kRecordSize];
  encodeRecord(ReadingSample{1, 1700000000u, 140, 25, 60, 0, false}, rec);   // moisture 140 %
  ReadingSample out{};
  TEST_ASSERT_FALSE(decodeRecord(rec, out));
  encodeRecord(ReadingSample{1, 0, 40, 25, 60, 0, false}, rec);              // no time: never persisted
  TEST_ASSERT_FALSE(decodeRecord(rec, out));
}

void test_journal_restores_unsent_readings_in_order_after_a_reboot() {
  FakeStorage fs;
  BufferedReading mem[8];
  ReadingRing ring(mem, 8);
  ReadingJournal j(fs, 8);
  for (uint32_t q = 1; q <= 3; q++) {
    ring.push(rs(q, 1700000000u + q), 10 * q);
    TEST_ASSERT_TRUE(j.onUnsent(rs(q, 1700000000u + q), ring));
  }
  // reboot: a new, empty ring and a journal over the same file
  BufferedReading mem2[8];
  ReadingRing ring2(mem2, 8);
  ReadingJournal j2(fs, 8);
  TEST_ASSERT_EQUAL_UINT32(3, (uint32_t)j2.load(ring2));
  TEST_ASSERT_EQUAL_UINT32(1, ring2.at(0)->sample.seq);
  TEST_ASSERT_EQUAL_UINT32(3, ring2.at(2)->sample.seq);
  TEST_ASSERT_EQUAL_UINT32(1700000001u, ring2.at(0)->sample.ts);    // original time kept
}

void test_journal_never_persists_a_reading_without_a_time() {
  FakeStorage fs;
  BufferedReading mem[4];
  ReadingRing ring(mem, 4);
  ReadingJournal j(fs, 4);
  ring.push(rs(1, 0), 5);
  TEST_ASSERT_FALSE(j.onUnsent(rs(1, 0), ring));
  TEST_ASSERT_EQUAL_UINT32(0, (uint32_t)fs.recs.size());
}

void test_journal_is_cleared_once_everything_was_sent() {
  FakeStorage fs;
  BufferedReading mem[4];
  ReadingRing ring(mem, 4);
  ReadingJournal j(fs, 4);
  ring.push(rs(1), 0);
  j.onUnsent(rs(1), ring);
  j.onDrained();
  TEST_ASSERT_EQUAL_UINT32(0, (uint32_t)fs.recs.size());
  BufferedReading mem2[4];
  ReadingRing ring2(mem2, 4);
  TEST_ASSERT_EQUAL_UINT32(0, (uint32_t)ReadingJournal(fs, 4).load(ring2));
}

void test_journal_stays_bounded_by_compacting_to_the_newest_readings() {
  FakeStorage fs;
  BufferedReading mem[4];
  ReadingRing ring(mem, 4);
  ReadingJournal j(fs, 4);
  for (uint32_t q = 1; q <= 30; q++) {              // a long outage: ring keeps only the newest 4
    ring.push(rs(q, 1700000000u + q), q);
    j.onUnsent(rs(q, 1700000000u + q), ring);
    TEST_ASSERT_LESS_OR_EQUAL_UINT32(2 * 4, (uint32_t)fs.recs.size());
  }
  BufferedReading mem2[4];
  ReadingRing ring2(mem2, 4);
  ReadingJournal(fs, 4).load(ring2);
  TEST_ASSERT_EQUAL_UINT32(4, (uint32_t)ring2.size());
  TEST_ASSERT_EQUAL_UINT32(27, ring2.at(0)->sample.seq);             // the newest four survive
  TEST_ASSERT_EQUAL_UINT32(30, ring2.at(3)->sample.seq);
}

void test_journal_skips_a_damaged_record_and_keeps_the_rest() {
  FakeStorage fs;
  BufferedReading mem[8];
  ReadingRing ring(mem, 8);
  ReadingJournal j(fs, 8);
  for (uint32_t q = 1; q <= 3; q++) { ring.push(rs(q, 1700000000u + q), q); j.onUnsent(rs(q, 1700000000u + q), ring); }
  fs.recs[1][9] ^= 0xFF;                            // damage the middle record
  BufferedReading mem2[8];
  ReadingRing ring2(mem2, 8);
  TEST_ASSERT_EQUAL_UINT32(2, (uint32_t)ReadingJournal(fs, 8).load(ring2));
  TEST_ASSERT_EQUAL_UINT32(1, ring2.at(0)->sample.seq);
  TEST_ASSERT_EQUAL_UINT32(3, ring2.at(1)->sample.seq);
}

void test_journal_write_failure_is_counted_and_the_reading_stays_in_memory() {
  FakeStorage fs;
  fs.failAppend = true;
  BufferedReading mem[4];
  ReadingRing ring(mem, 4);
  ReadingJournal j(fs, 4);
  ring.push(rs(1), 0);
  TEST_ASSERT_FALSE(j.onUnsent(rs(1), ring));
  TEST_ASSERT_EQUAL_UINT32(1, j.writeErrors());
  TEST_ASSERT_EQUAL_UINT32(1, (uint32_t)ring.size());
}

void test_journal_load_keeps_only_the_newest_when_the_file_is_larger_than_the_ring() {
  FakeStorage fs;
  BufferedReading big[10];
  ReadingRing bigRing(big, 10);
  ReadingJournal w(fs, 10);
  for (uint32_t q = 1; q <= 10; q++) { bigRing.push(rs(q, 1700000000u + q), q); w.onUnsent(rs(q, 1700000000u + q), bigRing); }
  BufferedReading small[3];
  ReadingRing smallRing(small, 3);
  ReadingJournal r(fs, 3);
  r.load(smallRing);
  TEST_ASSERT_EQUAL_UINT32(8, smallRing.at(0)->sample.seq);
  TEST_ASSERT_EQUAL_UINT32(10, smallRing.at(2)->sample.seq);
  TEST_ASSERT_EQUAL_UINT32(7, smallRing.lost());
}

// ---- decision 1: the server decides, the node only obeys ----

void test_supervisor_never_starts_from_moisture_alone() {
  PumpSupervisor s{PumpConfig{}, 300000};
  s.update(sup(60, true, 0, false), 0);
  for (uint32_t t = 1000; t <= 600000; t += 1000) {
    TEST_ASSERT_FALSE(s.update(sup(5, true, 0, false), t));    // bone dry, still off
  }
  TEST_ASSERT_FALSE(s.running());
}

void test_standalone_controller_still_has_its_local_rule() {
  PumpConfig cfg;                    // localAuto defaults to true for the pure controller
  PumpController p{cfg};
  p.update(PumpInput{60, true, 0, false, false}, 0);
  TEST_ASSERT_TRUE(p.update(PumpInput{20, true, 1.0f, false, false}, 100000));
}

void test_command_expires_on_node_when_server_goes_silent() {
  PumpSupervisor s{PumpConfig{}, 300000};
  s.update(sup(60, true, 0, false), 0);
  TEST_ASSERT_TRUE(s.manualStart(60000, 1000));                // 60 s command, then silence
  TEST_ASSERT_TRUE(s.update(sup(60, true, 1.0f, false), 2000));
  TEST_ASSERT_FALSE(s.update(sup(60, true, 1.0f, false), 61000)); // no more commands: stops at expiry
  TEST_ASSERT_FALSE(s.running());
}

void test_no_command_means_no_run_after_reboot_even_if_moisture_is_low() {
  PumpSupervisor s{PumpConfig{}, 300000};
  TEST_ASSERT_FALSE(s.update(sup(5, true, 0, false), 0));
  TEST_ASSERT_FALSE(s.update(sup(5, true, 0, false), 1000));
}

// ---- OTA policy: signature, anti-rollback, digest, probation (signature check is injected) ----

static OtaManifest okManifest(uint32_t version) {
  OtaManifest m{};
  m.version = version;
  m.size = 1000;
  strcpy(m.product, "siramin-node");
  strcpy(m.channel, "stable");
  strcpy(m.keyId, "ota-2026-a");
  strcpy(m.sha256Hex, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  return m;
}

void test_ota_accepts_a_newer_signed_image_for_this_product() {
  OtaPolicy p(3, "siramin-node", "stable");
  TEST_ASSERT_EQUAL((int)OtaVerdict::Accept, (int)p.checkOffer(okManifest(4), true));
  TEST_ASSERT_EQUAL((int)OtaState::Offered, (int)p.state());
}

void test_ota_refuses_a_bad_signature_before_anything_else() {
  OtaPolicy p(3, "siramin-node", "stable");
  TEST_ASSERT_EQUAL((int)OtaVerdict::RejectSignature, (int)p.checkOffer(okManifest(4), false));
  TEST_ASSERT_EQUAL((int)OtaState::Rejected, (int)p.state());
}

void test_ota_refuses_an_older_or_equal_version_so_no_rollback_by_replay() {
  OtaPolicy p(3, "siramin-node", "stable");
  TEST_ASSERT_EQUAL((int)OtaVerdict::RejectRollback, (int)p.checkOffer(okManifest(2), true));
  OtaPolicy q(3, "siramin-node", "stable");
  TEST_ASSERT_EQUAL((int)OtaVerdict::RejectRollback, (int)q.checkOffer(okManifest(3), true));
}

void test_ota_refuses_another_product_or_channel() {
  OtaPolicy p(3, "siramin-node", "stable");
  OtaManifest m = okManifest(4);
  strcpy(m.product, "other-device");
  TEST_ASSERT_EQUAL((int)OtaVerdict::RejectProduct, (int)p.checkOffer(m, true));
  OtaPolicy q(3, "siramin-node", "stable");
  OtaManifest c = okManifest(4);
  strcpy(c.channel, "beta");
  TEST_ASSERT_EQUAL((int)OtaVerdict::RejectChannel, (int)q.checkOffer(c, true));
}

void test_ota_checks_size_and_digest_of_what_was_downloaded() {
  OtaPolicy p(3, "siramin-node", "stable");
  TEST_ASSERT_EQUAL((int)OtaVerdict::Accept, (int)p.checkOffer(okManifest(4), true));
  TEST_ASSERT_EQUAL((int)OtaVerdict::RejectSize, (int)p.checkImage(999, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
  TEST_ASSERT_EQUAL((int)OtaState::Rejected, (int)p.state());
  OtaPolicy q(3, "siramin-node", "stable");
  q.checkOffer(okManifest(4), true);
  TEST_ASSERT_EQUAL((int)OtaVerdict::RejectDigest, (int)q.checkImage(1000, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"));
  OtaPolicy r(3, "siramin-node", "stable");
  r.checkOffer(okManifest(4), true);
  TEST_ASSERT_EQUAL((int)OtaVerdict::Accept, (int)r.checkImage(1000, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
  TEST_ASSERT_EQUAL((int)OtaState::Verified, (int)r.state());
}

void test_ota_probation_confirms_only_when_healthy_in_time() {
  OtaPolicy p(3, "siramin-node", "stable", 120000);
  p.checkOffer(okManifest(4), true);
  p.checkImage(1000, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  p.markInstalled(1000);
  TEST_ASSERT_EQUAL((int)OtaState::Installed, (int)p.state());
  TEST_ASSERT_FALSE(p.tick(60000));                       // still on probation
  TEST_ASSERT_TRUE(p.confirmHealthy(60000));
  TEST_ASSERT_EQUAL((int)OtaState::Confirmed, (int)p.state());
  TEST_ASSERT_FALSE(p.tick(900000));                      // a confirmed image never rolls back
}

void test_ota_rolls_back_when_health_is_not_confirmed_in_time() {
  OtaPolicy p(3, "siramin-node", "stable", 120000);
  p.checkOffer(okManifest(4), true);
  p.checkImage(1000, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  p.markInstalled(1000);
  TEST_ASSERT_TRUE(p.tick(1000 + 120000));                // time is up: roll back
  TEST_ASSERT_EQUAL((int)OtaState::RolledBack, (int)p.state());
  TEST_ASSERT_FALSE(p.confirmHealthy(130000));            // too late to confirm
}

void test_ota_probation_is_wrap_safe_across_millis_overflow() {
  OtaPolicy p(3, "siramin-node", "stable", 120000);
  p.checkOffer(okManifest(4), true);
  p.checkImage(1000, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  uint32_t start = 0xFFFFFFFFu - 1000;
  p.markInstalled(start);
  TEST_ASSERT_FALSE(p.tick(start + 60000));               // wrapped, still within the window
  TEST_ASSERT_TRUE(p.tick(start + 120000));
}

void test_ota_out_of_order_steps_are_refused() {
  OtaPolicy p(3, "siramin-node", "stable");
  TEST_ASSERT_FALSE(p.markInstalled(0));                  // nothing verified yet
  TEST_ASSERT_FALSE(p.confirmHealthy(0));
  TEST_ASSERT_EQUAL((int)OtaVerdict::RejectMalformed, (int)p.checkImage(1000, "aaaa"));
}

// ---- moisture tracker: a failed sensor cancels the trusted value at once ----

void test_moisture_tracker_is_fresh_only_while_the_last_sample_was_valid() {
  MoistureTracker m;
  TEST_ASSERT_FALSE(m.everSeen());
  TEST_ASSERT_FALSE(m.fresh(0, 180000));
  m.sample(40.0f, true, 60000);
  TEST_ASSERT_TRUE(m.everSeen());
  TEST_ASSERT_TRUE(m.fresh(60000 + 179999, 180000));
  TEST_ASSERT_FALSE(m.fresh(60000 + 180000, 180000));           // stale after the limit
}

void test_moisture_tracker_drops_the_value_when_the_sensor_fails() {
  MoistureTracker m;
  m.sample(40.0f, true, 60000);
  m.sample(0.0f, false, 120000);                                 // sensor lost at this sample
  TEST_ASSERT_TRUE(m.everSeen());                                // still counts as having been seen
  TEST_ASSERT_FALSE(m.fresh(120001, 180000));                    // not trusted right away, not after 3 min either
  m.sample(41.0f, true, 180000);                                 // sensor back
  TEST_ASSERT_TRUE(m.fresh(180001, 180000));
}

void test_moisture_tracker_an_invalid_sample_never_arms_the_node() {
  MoistureTracker m;
  m.sample(0.0f, false, 60000);                                  // only a failed sensor so far
  TEST_ASSERT_FALSE(m.everSeen());
  m.sample(NAN, true, 120000);
  TEST_ASSERT_FALSE(m.everSeen());
  m.sample(40.0f, true, 180000);
  TEST_ASSERT_TRUE(m.everSeen());
}

void test_moisture_tracker_treats_nan_as_invalid() {
  MoistureTracker m;
  m.sample(NAN, true, 60000);                                    // "valid" flag with a NaN value is still invalid
  TEST_ASSERT_FALSE(m.fresh(60001, 180000));
  TEST_ASSERT_FALSE(m.everSeen());
}

int main(int, char**) {
  UNITY_BEGIN();
  RUN_TEST(test_median_odd_even_and_outlier);
  RUN_TEST(test_ema_seeds_then_smooths);
  RUN_TEST(test_moisture_percent_calibration_and_clamp);
  RUN_TEST(test_hysteresis_no_chatter_in_band);
  RUN_TEST(test_minimum_on_and_off_times);
  RUN_TEST(test_max_run_latches_fault);
  RUN_TEST(test_no_flow_after_grace_stops_pump);
  RUN_TEST(test_empty_tank_stops_immediately_even_in_min_on);
  RUN_TEST(test_invalid_sensor_never_starts);
  RUN_TEST(test_flow_from_pulses);
  RUN_TEST(test_payload_matches_backend_schema);
  RUN_TEST(test_payload_refuses_small_buffer_and_bad_values);
  RUN_TEST(test_boot_gate_blocks_everything_until_first_valid_reading);
  RUN_TEST(test_manual_command_requires_duration_and_is_capped);
  RUN_TEST(test_manual_command_expiry_survives_millis_wraparound);
  RUN_TEST(test_manual_cancel_stops_command);
  RUN_TEST(test_supervisor_manual_run_expires_on_node_without_server);
  RUN_TEST(test_supervisor_refuses_manual_before_armed);
  RUN_TEST(test_supervisor_fault_cancels_manual_so_it_does_not_resume);
  RUN_TEST(test_supervisor_reissued_manual_cannot_exceed_max_run);
  RUN_TEST(test_parse_valid_on_and_off);
  RUN_TEST(test_parse_rejects_bad_commands);
  RUN_TEST(test_ack_and_event_payloads);
  RUN_TEST(test_payload_builders_refuse_unsafe_text_and_small_buffers);
  RUN_TEST(test_sequencer_classifies_new_duplicate_and_stale_ids);
  RUN_TEST(test_sequencer_remembers_the_answer_to_repeat_it);
  RUN_TEST(test_clear_fault_without_fault_changes_nothing);
  RUN_TEST(test_clear_fault_refused_while_tank_is_still_empty);
  RUN_TEST(test_clear_fault_refused_while_sensor_is_still_invalid);
  RUN_TEST(test_clear_no_flow_is_the_operators_call_and_a_repeat_latches_again);
  RUN_TEST(test_parse_clear_fault);
  RUN_TEST(test_supervisor_never_starts_from_moisture_alone);
  RUN_TEST(test_standalone_controller_still_has_its_local_rule);
  RUN_TEST(test_command_expires_on_node_when_server_goes_silent);
  RUN_TEST(test_no_command_means_no_run_after_reboot_even_if_moisture_is_low);
  RUN_TEST(test_ota_accepts_a_newer_signed_image_for_this_product);
  RUN_TEST(test_ota_refuses_a_bad_signature_before_anything_else);
  RUN_TEST(test_ota_refuses_an_older_or_equal_version_so_no_rollback_by_replay);
  RUN_TEST(test_ota_refuses_another_product_or_channel);
  RUN_TEST(test_ota_checks_size_and_digest_of_what_was_downloaded);
  RUN_TEST(test_ota_probation_confirms_only_when_healthy_in_time);
  RUN_TEST(test_ota_rolls_back_when_health_is_not_confirmed_in_time);
  RUN_TEST(test_ota_probation_is_wrap_safe_across_millis_overflow);
  RUN_TEST(test_ota_out_of_order_steps_are_refused);
  RUN_TEST(test_moisture_tracker_is_fresh_only_while_the_last_sample_was_valid);
  RUN_TEST(test_moisture_tracker_drops_the_value_when_the_sensor_fails);
  RUN_TEST(test_moisture_tracker_treats_nan_as_invalid);
  RUN_TEST(test_moisture_tracker_an_invalid_sample_never_arms_the_node);
  RUN_TEST(test_ring_is_first_in_first_out);
  RUN_TEST(test_ring_drops_the_oldest_when_full_and_counts_the_loss);
  RUN_TEST(test_ring_with_no_storage_never_crashes);
  RUN_TEST(test_ring_matches_a_reference_queue_over_many_wraparounds);
  RUN_TEST(test_ring_fixes_unsynchronised_timestamps_from_uptime);
  RUN_TEST(test_ring_does_not_invent_timestamps_without_a_valid_clock);
  RUN_TEST(test_sample_values_valid_ignores_the_clock);
  RUN_TEST(test_record_roundtrip_and_any_flipped_byte_is_rejected);
  RUN_TEST(test_record_with_valid_crc_but_impossible_values_is_rejected);
  RUN_TEST(test_journal_restores_unsent_readings_in_order_after_a_reboot);
  RUN_TEST(test_journal_never_persists_a_reading_without_a_time);
  RUN_TEST(test_journal_is_cleared_once_everything_was_sent);
  RUN_TEST(test_journal_stays_bounded_by_compacting_to_the_newest_readings);
  RUN_TEST(test_journal_skips_a_damaged_record_and_keeps_the_rest);
  RUN_TEST(test_journal_write_failure_is_counted_and_the_reading_stays_in_memory);
  RUN_TEST(test_journal_load_keeps_only_the_newest_when_the_file_is_larger_than_the_ring);
  return UNITY_END();
}
