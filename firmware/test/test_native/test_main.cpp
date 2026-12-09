#include <unity.h>
#include <math.h>
#include <string.h>
#include "filters.h"
#include "reading_payload.h"
#include "pump_controller.h"
#include "pump_supervisor.h"
#include "command_codec.h"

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
  TEST_ASSERT_TRUE(s.update(sup(20, true, 1.0f, false), 1000));              // dry soil: automatic run starts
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
  return UNITY_END();
}
