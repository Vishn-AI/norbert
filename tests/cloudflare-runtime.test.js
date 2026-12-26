import test from "node:test";
import assert from "node:assert/strict";
import worker, { SeshaState } from "../worker.js";
import { shouldScheduleFollowup } from "../src/core/follow-up-policy.js";

function fakeStorage() {
  const values = new Map();
  let alarm = null;
  return {
    async get(key) { return values.get(key); },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async transaction(callback) {
      const working = new Map(values);
      const tx = {
        async get(key) { return working.get(key); },
        async put(key, value) { working.set(key, structuredClone(value)); }
      };
      const result = await callback(tx);
      values.clear();
      for (const [key, value] of working) values.set(key, value);
      return result;
    },
    async getAlarm() { return alarm; },
    async setAlarm(value) { alarm = value; },
    async deleteAlarm() { alarm = null; },
    snapshot(key) { return values.get(key); }
  };
}
function context(storage = fakeStorage()) {
  return { storage };
}
const env = { SESHA_EMAIL_API_KEY: "", SESHA_EMAIL_FROM: "" };

test("Cloudflare durable runtime creates and persists an isolated responsibility", async () => {
  const storage = fakeStorage();
  const state = new SeshaState(context(storage), env);
  const created = await state.fetch(new Request("https://sesha.test/api/responsibilities", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      clientName: "Example Clinic",
      clientRequest: "Prepare a website redesign proposal for our clinic. It must improve patient enquiries and work on mobile devices."
    })
  }));
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.execution, "scheduled");
  await storage.deleteAlarm();
  await state.alarm();
  assert.equal(await storage.getAlarm(), null, "a completed event-driven cycle must not reschedule itself");
  const response = await state.fetch(new Request("https://sesha.test/api/responsibilities"));
  const body = await response.json();
  assert.equal(body.responsibilities.length, 1);
  assert.equal(body.responsibilities[0].currentState.stage, "proposal_prepared");
  assert.equal(body.responsibilities[0].verification.passed, true);
  assert.equal(body.responsibilities[0].operations.length, 3);
  assert.ok(storage.snapshot("state").assets.length > 0);
});

test("Worker assigns separate Durable Object sessions and returns a secure session cookie", async () => {
  const sessions = new Map();
  const namespace = {
    idFromName(name) { return name; },
    get(id) {
      if (!sessions.has(id)) sessions.set(id, new SeshaState(context(), env));
      const state = sessions.get(id);
      return { fetch: request => state.fetch(request) };
    }
  };
  const runtimeEnv = { ...env, STATE: namespace };
  const first = await worker.fetch(new Request("https://sesha.test/api/responsibilities"), runtimeEnv);
  const cookie = first.headers.get("set-cookie");
  assert.match(cookie, /sesha_session=[a-f0-9-]{36}/i);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  const second = await worker.fetch(new Request("https://sesha.test/api/responsibilities", { headers: { cookie: cookie.split(";")[0] } }), runtimeEnv);
  assert.equal(second.headers.get("set-cookie"), null);
  const third = await worker.fetch(new Request("https://sesha.test/api/responsibilities"), runtimeEnv);
  assert.equal(sessions.size, 2);
  assert.notEqual(third.headers.get("set-cookie")?.split(";")[0], cookie.split(";")[0]);
});


test("read-only workspace requests do not create recurring alarms", async () => {
  const storage = fakeStorage();
  const state = new SeshaState(context(storage), env);
  const response = await state.fetch(new Request("https://sesha.test/api/responsibilities"));
  assert.equal(response.status, 200);
  assert.equal(await storage.getAlarm(), null);
});

test("public health check does not consume Durable Object storage", async () => {
  let namespaceCalls = 0;
  const response = await worker.fetch(new Request("https://sesha.test/api/health"), {
    STATE: {
      idFromName() { namespaceCalls += 1; throw new Error("storage must not be touched by health checks"); },
      get() { namespaceCalls += 1; throw new Error("storage must not be touched by health checks"); }
    }
  });
  assert.equal(response.status, 200);
  assert.equal(namespaceCalls, 0);
  const body = await response.json();
  assert.equal(body.backgroundExecution, "event_driven");
});

test("new responsibilities schedule one execution alarm", async () => {
  const storage = fakeStorage();
  const state = new SeshaState(context(storage), env);
  const response = await state.fetch(new Request("https://sesha.test/api/responsibilities", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      clientName: "Example Clinic",
      clientRequest: "Prepare a website redesign proposal for our clinic. It must improve patient enquiries and work on mobile devices."
    })
  }));
  assert.equal(response.status, 201);
  assert.ok(await storage.getAlarm());
});


test("Cloudflare runtime persists order exception reviews and cases in the session Durable Object", async () => {
  const storage = fakeStorage();
  const state = new SeshaState(context(storage), env);
  const payload = {
    asOf: "2026-12-26T10:00:00.000Z",
    orders: [{
      order_id: "ORD-1001",
      status: "paid",
      fulfillment_status: "unfulfilled",
      created_at: "2026-12-20T10:00:00.000Z",
      promised_ship_at: "2026-12-22T10:00:00.000Z",
      source_reference: "export-row-1"
    }]
  };
  const created = await state.fetch(new Request("https://sesha.test/api/order-exceptions/review", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  }));
  assert.equal(created.status, 200);
  const createdBody = await created.json();
  assert.equal(createdBody.saved_cases, 1);
  assert.ok(createdBody.review_record.review_id);

  const casesResponse = await state.fetch(new Request("https://sesha.test/api/order-exceptions/cases"));
  const casesBody = await casesResponse.json();
  assert.equal(casesBody.cases.length, 1);
  assert.equal(casesBody.cases[0].status, "open");
  assert.equal(casesBody.cases[0].review_id, createdBody.review_record.review_id);

  const reviewsResponse = await state.fetch(new Request("https://sesha.test/api/order-exceptions/reviews"));
  const reviewsBody = await reviewsResponse.json();
  assert.equal(reviewsBody.reviews.length, 1);
});

test("Cloudflare Worker exposes the native Vishn dialogue route", async () => {
  const state = new SeshaState(context(), env);
  const response = await state.fetch(new Request("https://sesha.test/api/intelligence/respond", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "What is the workspace status?" })
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.reply.engine, "vishn-independent-intelligence");
  assert.equal(body.reply.mode, "model_free_native_dialogue");
  assert.equal(body.reply.intent, "workspace_status");
});


test("Worker rejects cross-origin mutations before accessing a workspace", async () => {
  let namespaceCalls = 0;
  const runtimeEnv = {
    STATE: {
      idFromName() { namespaceCalls += 1; throw new Error("cross-origin request must be rejected before storage access"); },
      get() { namespaceCalls += 1; throw new Error("cross-origin request must be rejected before storage access"); }
    }
  };
  const response = await worker.fetch(new Request("https://sesha.test/api/operations/receivables/assess", {
    method: "POST",
    headers: {
      origin: "https://attacker.example",
      "content-type": "application/json"
    },
    body: JSON.stringify({ invoices: [], payments: [] })
  }), runtimeEnv);
  assert.equal(response.status, 403);
  assert.equal(namespaceCalls, 0);
  assert.equal((await response.json()).error, "Cross-origin requests are not permitted.");
});

test("Worker rejects cross-site fetch metadata and applies baseline API security headers", async () => {
  let namespaceCalls = 0;
  const runtimeEnv = {
    STATE: {
      idFromName() { namespaceCalls += 1; throw new Error("cross-site request must be rejected"); },
      get() { namespaceCalls += 1; throw new Error("cross-site request must be rejected"); }
    }
  };
  const response = await worker.fetch(new Request("https://sesha.test/api/responsibilities", {
    method: "POST",
    headers: {
      "sec-fetch-site": "cross-site",
      "content-type": "application/json"
    },
    body: JSON.stringify({})
  }), runtimeEnv);
  assert.equal(response.status, 403);
  assert.equal(namespaceCalls, 0);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(response.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
});

test("Worker permits same-origin browser mutations", async () => {
  const sessions = new Map();
  const namespace = {
    idFromName(name) { return name; },
    get(id) {
      if (!sessions.has(id)) sessions.set(id, new SeshaState(context(), env));
      const state = sessions.get(id);
      return { fetch: request => state.fetch(request) };
    }
  };
  const response = await worker.fetch(new Request("https://sesha.test/api/order-exceptions/review", {
    method: "POST",
    headers: { origin: "https://sesha.test", "content-type": "application/json" },
    body: JSON.stringify({ orders: [{ order_id: "ORDER-1", status: "paid", fulfillment_status: "unfulfilled" }] })
  }), { ...env, STATE: namespace });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

test("runtime follow-up is limited to actionable intake and failed internal operations", () => {
  assert.equal(shouldScheduleFollowup([
    { status: "active", currentState: { stage: "intake" }, operations: [] }
  ]), true);
  assert.equal(shouldScheduleFollowup([
    { status: "blocked", currentState: { stage: "blocked" }, operations: [
      { state: "failed" }, { state: "failed" }
    ] }
  ]), true);
  assert.equal(shouldScheduleFollowup([
    { status: "blocked", currentState: { stage: "blocked" }, operations: [
      { state: "failed" }, { state: "failed" }, { state: "failed" }
    ] }
  ]), false);
  assert.equal(shouldScheduleFollowup([
    { status: "awaiting_approval", currentState: { stage: "proposal_prepared" }, operations: [] },
    { status: "completed", currentState: { stage: "complete" }, operations: [] },
    { status: "blocked", currentState: { stage: "proposal_prepared" }, operations: [] }
  ]), false);
  assert.equal(shouldScheduleFollowup(null), false);
});
