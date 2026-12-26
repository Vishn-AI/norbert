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
    csv: "Order Number,Order Status,Fulfilment Status,Ship By\nA-100,paid,unfulfilled,2026-12-20",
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
    csv: "status,fulfillment_status\npaid,unfulfilled"
  }));
  assert.equal(response.status, 400);
  const data = await response.json();
  assert.equal(data.error.code, "INVALID_CSV");
});

const savedCase = {
  case_id: "123e4567-e89b-42d3-a456-426614174000",
  review_id: "review-1",
  exception_id: "ORD-1:overdue_fulfillment",
  order_id: "ORD-1",
  type: "overdue_fulfillment",
  priority: "high",
  title: "Fulfilment overdue",
  explanation: "The ship-by date passed.",
  recommended_next_step: "Confirm in the source system.",
  evidence: [],
  status: "open",
  created_at: "2026-12-26T10:00:00.000Z",
  updated_at: "2026-12-26T10:00:00.000Z",
  events: [],
  version: 1
};
const patchCase = (body) => new Request("https://sesha.pages.dev/api/order-exceptions/cases/" + savedCase.case_id, {
  method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
});

test("operator can update a saved case with a versioned audit event", async () => {
  let updated;
  const store = {
    getOrderExceptionCase: async () => structuredClone(savedCase),
    updateOrderExceptionCase: async (id, version, next) => {
      assert.equal(id, savedCase.case_id);
      assert.equal(version, 1);
      updated = next;
      return { case: next };
    }
  };
  const response = await handleOpsIntelRequest(patchCase({
    status: "resolved", note: "Confirmed and corrected in source system.", expected_version: 1
  }), { store });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.case.status, "resolved");
  assert.equal(data.case.version, 2);
  assert.equal(data.case.resolution_note, "Confirmed and corrected in source system.");
  assert.equal(data.case.events[0].type, "case_status_changed");
  assert.equal(data.case.events[0].details.resolution_basis, "operator_asserted_not_independently_verified");
  assert.match(data.status_semantics, /does not mean.*independently verified/i);
  assert.equal(updated.version, 2);
});

test("case updates require an operator note and an expected version", async () => {
  const store = { getOrderExceptionCase: async () => structuredClone(savedCase) };
  const noNote = await handleOpsIntelRequest(patchCase({ status: "investigating", expected_version: 1 }), { store });
  assert.equal(noNote.status, 400);
  const noVersion = await handleOpsIntelRequest(patchCase({ status: "investigating", note: "Checking source." }), { store });
  assert.equal(noVersion.status, 400);
});

test("case updates reject stale versions rather than overwriting another operator's work", async () => {
  const store = {
    getOrderExceptionCase: async () => structuredClone(savedCase),
    updateOrderExceptionCase: async () => ({ conflict: true, currentVersion: 3 })
  };
  const response = await handleOpsIntelRequest(patchCase({
    status: "investigating", note: "Reviewing source records.", expected_version: 1
  }), { store });
  assert.equal(response.status, 409);
  const data = await response.json();
  assert.equal(data.error.code, "CASE_VERSION_CONFLICT");
  assert.equal(data.error.details.current_version, 3);
});

const savedCase = {
  case_id: "123e4567-e89b-42d3-a456-426614174000",
  review_id: "review-1",
  exception_id: "ORD-1:overdue_fulfillment",
  order_id: "ORD-1",
  type: "overdue_fulfillment",
  priority: "high",
  title: "Fulfilment overdue",
  explanation: "The ship-by date passed.",
  recommended_next_step: "Confirm in the source system.",
  evidence: [],
  status: "open",
  created_at: "2026-12-26T10:00:00.000Z",
  updated_at: "2026-12-26T10:00:00.000Z",
  events: [],
  version: 1
};
const patchCase = (body) => new Request("https://sesha.pages.dev/api/order-exceptions/cases/" + savedCase.case_id, {
  method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
});

test("operator can update a saved case with a versioned audit event", async () => {
  const store = {
    getOrderExceptionCase: async () => structuredClone(savedCase),
    updateOrderExceptionCase: async (id, version, next) => {
      assert.equal(id, savedCase.case_id);
      assert.equal(version, 1);
      return { case: next };
    }
  };
  const response = await handleOpsIntelRequest(patchCase({
    status: "resolved", note: "Confirmed and corrected in source system.", expected_version: 1
  }), { store });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.case.status, "resolved");
  assert.equal(data.case.version, 2);
  assert.equal(data.case.resolution_note, "Confirmed and corrected in source system.");
  assert.equal(data.case.events[0].type, "case_status_changed");
  assert.equal(data.case.events[0].details.resolution_basis, "operator_asserted_not_independently_verified");
  assert.match(data.status_semantics, /does not mean.*independently verified/i);
});

test("case updates require an operator note and an expected version", async () => {
  const store = { getOrderExceptionCase: async () => structuredClone(savedCase) };
  const noNote = await handleOpsIntelRequest(patchCase({ status: "investigating", expected_version: 1 }), { store });
  assert.equal(noNote.status, 400);
  const noVersion = await handleOpsIntelRequest(patchCase({ status: "investigating", note: "Checking source." }), { store });
  assert.equal(noVersion.status, 400);
});

test("case updates reject stale versions rather than overwriting another operator's work", async () => {
  const store = {
    getOrderExceptionCase: async () => structuredClone(savedCase),
    updateOrderExceptionCase: async () => ({ conflict: true, currentVersion: 3 })
  };
  const response = await handleOpsIntelRequest(patchCase({
    status: "investigating", note: "Reviewing source records.", expected_version: 1
  }), { store });
  assert.equal(response.status, 409);
  const data = await response.json();
  assert.equal(data.error.code, "CASE_VERSION_CONFLICT");
  assert.equal(data.error.details.current_version, 3);
});
