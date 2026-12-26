import test from "node:test";
import assert from "node:assert/strict";
import { handleOpsIntelRequest } from "../src/core/ops-intel/routes.js";

const post = (path, body) => new Request("https://sesha.pages.dev" + path, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
});

test("order exception capabilities disclose the read-only boundary", async () => {
  const response = await handleOpsIntelRequest(new Request("https://sesha.pages.dev/api/order-exceptions/capabilities"));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.workflow, "merchant_order_exception_review");
  assert.equal(data.external_actions, false);
  assert.equal(data.source_verification, "not_configured");
});

test("order exception review endpoint returns evidence-linked findings", async () => {
  const response = await handleOpsIntelRequest(post("/api/order-exceptions/review", {
    asOf: "2026-12-26T10:00:00.000Z",
    orders: [{ order_id: "ORD-1", status: "paid", fulfillment_status: "unfulfilled", promised_ship_at: "2026-12-20T10:00:00.000Z" }]
  }));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.result.exceptions[0].type, "overdue_fulfillment");
  assert.equal(data.result.exceptions[0].evidence[0].source_type, "merchant_supplied_order_export");
  assert.equal(data.result.execution.external_side_effects, 0);
});

test("order exception endpoint rejects malformed records with a typed error", async () => {
  const response = await handleOpsIntelRequest(post("/api/order-exceptions/review", { orders: [{ order_id: "x", promised_ship_at: "not-a-date" }] }));
  assert.equal(response.status, 400);
  const data = await response.json();
  assert.equal(data.error.code, "INVALID_INPUT");
});

test("order exception review accepts a platform-neutral CSV export", async () => {
  const response = await handleOpsIntelRequest(post("/api/order-exceptions/review", {
    csv: "Order Number,Order Status,Fulfilment Status,Ship By\\nA-100,paid,unfulfilled,2026-12-20",
    sourceLabel: "warehouse-export.csv",
    asOf: "2026-12-26T10:00:00.000Z"
  }));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.ingestion.format, "csv");
  assert.equal(data.ingestion.rows_received, 1);
  assert.equal(data.result.exceptions[0].type, "overdue_fulfillment");
  assert.equal(data.result.exceptions[0].evidence[0].source_reference, "warehouse-export.csv#row:2");
});

test("order exception review rejects malformed CSV with a typed error", async () => {
  const response = await handleOpsIntelRequest(post("/api/order-exceptions/review", {
    csv: "status,fulfillment_status\\npaid,unfulfilled"
  }));
  assert.equal(response.status, 400);
  const data = await response.json();
  assert.equal(data.error.code, "INVALID_CSV");
});
