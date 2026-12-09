#include <unity.h>
#include <math.h>
#include <string.h>
#include "filters.h"
#include "reading_payload.h"
#include "pump_controller.h"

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
  return UNITY_END();
}
