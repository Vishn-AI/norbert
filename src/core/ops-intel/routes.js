/**
 * Web Request -> Response router for Sesha operations intelligence endpoints.
 * Durable deployments pass a session-scoped store; local development passes JsonStore.
 */

import { analyzeFinance } from "./finance-engine.js";
import { evaluateFreightDispute } from "./freight-disputes.js";
import { reviewOrderExceptions } from "./order-exceptions.js";
import { parseOrderCsv } from "./order-csv.js";
import { createOrderExceptionCaseRecords } from "./order-exception-ledger.js";
import { normalizeRecords } from "./csv-ingest.js";
import { WORKER_CONTRACTS } from "./workers.js";
import {
  OPS_ENGINE_VERSION, OPS_CYCLE_STAGES, OPS_LIMITS,
  OpsIntelError, runInvestigation, decideDraftReceipt,
  findingsToCsv, tasksToCsv, reportToMarkdown
} from "./orchestrator.js";

const OWNED_PREFIXES = [
  "/api/investigations",
  "/api/ops-intel",
  "/api/finance/analyze",
  "/api/freight-disputes",
  "/api/order-exceptions"
];

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders
    }
  });
}

function textDownload(content, contentType, filename) {
  return new Response(content, {
    status: 200,
    headers: {
      "content-type": contentType,
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    }
  });
}

export function isOpsIntelPath(pathname) {
  const clean = pathname.replace(/\/+$/, "") || "/";
  return OWNED_PREFIXES.some((p) => clean === p || clean.startsWith(p + "/"));
}

async function readJsonBody(request) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > OPS_LIMITS.max_request_bytes) {
    throw new OpsIntelError("PAYLOAD_TOO_LARGE", `Request body exceeds ${OPS_LIMITS.max_request_bytes} byte limit.`, 413);
  }
  const raw = await request.text();
  if (raw.length > OPS_LIMITS.max_request_bytes) {
    throw new OpsIntelError("PAYLOAD_TOO_LARGE", `Request body exceeds ${OPS_LIMITS.max_request_bytes} byte limit.`, 413);
  }
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new OpsIntelError("INVALID_JSON", "Request body must be valid JSON.", 400);
  }
}

export async function handleOpsIntelRequest(request, deps = {}) {
  let pathname;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return null;
  }
  if (!isOpsIntelPath(pathname)) return null;

  const method = (request.method || "GET").toUpperCase();
  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        allow: "GET, POST, PATCH, OPTIONS",
        "access-control-allow-methods": "GET, POST, PATCH, OPTIONS",
        "access-control-allow-headers": "content-type",
        "cache-control": "no-store"
      }
    });
  }

  try {
    const clean = pathname.replace(/\/+$/, "");

    if (method === "GET" && (clean === "/api/investigations/capabilities" || clean === "/api/ops-intel/capabilities")) {
      return jsonResponse({
        ok: true,
        engine_version: OPS_ENGINE_VERSION,
        operational_cycle: OPS_CYCLE_STAGES,
        financial_focus: [
          "receivables_monitoring", "invoice_reconciliation", "payment_tracking", "revenue_assurance",
          "expense_analysis", "financial_discrepancies", "cash_flow_visibility", "financial_reporting", "risk_monitoring"
        ],
        workers: WORKER_CONTRACTS,
        limits: OPS_LIMITS,
        execution_permissions: {
          default_mode: "read_only_and_draft_only",
          human_approval_required: true,
          external_connectors_configured: false,
          external_connectors_status: "not_configured_in_this_deployment",
          external_writes_possible: false,
          note: "Live bank/accounting/email connectors are not connected here. Investigations read public web pages and user-supplied CSV/JSON records; execution produces drafts only."
        },
        intelligence_provenance: {
          financial_rules: "Deterministic local computation (no external model call).",
          external_llm_calls: 0,
          independent_vishn_claim: "Findings are labelled as rule-verified or requiring source confirmation; no general-intelligence or comparative model-performance claim is made."
        }
      });
    }

    if (method === "POST" && (clean === "/api/investigations/run" || clean === "/api/ops-intel/investigate")) {
      const body = await readJsonBody(request);
      const report = await runInvestigation(body, deps);
      return jsonResponse({ ok: true, report });
    }

    if (method === "GET" && clean === "/api/order-exceptions/capabilities") {
      return jsonResponse({
        ok: true,
        workflow: "merchant_order_exception_review",
        input: ["order_id", "status", "fulfillment_status", "created_at", "promised_ship_at", "shipped_at", "last_tracking_event_at", "expected_delivery_at", "delivered_at"],
        accepted_formats: ["JSON array/object", "CSV export from any system with mappable order columns"],
        platform_dependency: null,
        exception_types: ["overdue_fulfillment", "missing_ship_promise", "stalled_tracking", "delivery_past_estimate", "duplicate_order_record"],
        limits: { max_orders: 5000, default_stale_tracking_hours: 48, max_stale_tracking_hours: 720 },
        persistence: deps.store ? "session_persistent_store" : "not_enabled_without_a_store_adapter",
        external_actions: false,
        source_verification: "not_configured",
        note: "Reviews merchant-supplied order exports. Findings require confirmation against the authoritative commerce system; no records are changed."
      });
    }

    if (method === "POST" && clean === "/api/order-exceptions/review") {
      const body = await readJsonBody(request);
      let orders = body.orders;
      let ingestion = { format: "json", rows_received: Array.isArray(orders) ? orders.length : 0, source_label: "submitted-json" };
      if (body.csv !== undefined) {
        try {
          const parsed = parseOrderCsv(body.csv, { sourceLabel: body.sourceLabel || "uploaded-csv" });
          orders = parsed.orders;
          ingestion = parsed.ingestion;
        } catch (error) {
          throw new OpsIntelError("INVALID_CSV", String(error?.message || "Invalid order CSV."), 400);
        }
      }
      let result;
      try { result = reviewOrderExceptions({ orders, asOf: body.asOf, staleTrackingHours: body.staleTrackingHours }); }
      catch (error) { throw new OpsIntelError("INVALID_INPUT", String(error?.message || "Invalid order review input."), 400); }
      let review_record = null;
      let saved_cases = 0;
      if (deps.store) {
        const cases = createOrderExceptionCaseRecords(result);
        review_record = {
          review_id: result.review_id,
          generated_at: result.generated_at,
          summary: result.summary,
          source: result.source
        };
        const saved = await deps.store.createOrderExceptionReview(review_record, cases);
        saved_cases = saved.savedCases;
      }
      return jsonResponse({
        ok: true,
        result,
        ingestion,
        review_record,
        saved_cases,
        operational_boundary: "Read-only review of supplied order records. No live commerce system was queried and no external action was executed."
      });
    }

    if (method === "GET" && clean === "/api/order-exceptions/cases") {
      if (!deps.store) throw new OpsIntelError("PERSISTENCE_UNAVAILABLE", "A persistent store is required to list saved cases.", 503);
      const limit = Number(new URL(request.url).searchParams.get("limit") || 100);
      return jsonResponse({ ok: true, cases: await deps.store.listOrderExceptionCases(limit) });
    }

    const caseMatch = clean.match(/^\\/api\\/order-exceptions\\/cases\\/([a-f0-9-]{36})$/i);
    if ((method === "GET" || method === "PATCH") && caseMatch) {
      if (!deps.store) throw new OpsIntelError("PERSISTENCE_UNAVAILABLE", "A persistent store is required to access saved cases.", 503);
      const caseId = caseMatch[1];
      const current = await deps.store.getOrderExceptionCase(caseId);
      if (!current) throw new OpsIntelError("CASE_NOT_FOUND", "Saved case was not found in this workspace.", 404);
      if (method === "GET") return jsonResponse({ ok: true, case: current });

      const body = await readJsonBody(request);
      const status = String(body.status || "").trim().toLowerCase();
      const note = typeof body.note === "string" ? body.note.trim().slice(0, 1000) : "";
      const expectedVersion = body.expected_version;
      if (!["open", "investigating", "resolved", "dismissed"].includes(status)) {
        throw new OpsIntelError("INVALID_CASE_STATUS", "Status must be open, investigating, resolved or dismissed.", 400);
      }
      if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
        throw new OpsIntelError("INVALID_CASE_VERSION", "A positive expected_version is required.", 400);
      }
      if (note.length < 5) throw new OpsIntelError("CASE_NOTE_REQUIRED", "Add a note of at least five characters to record the case decision.", 400);

      const at = new Date().toISOString();
      const nextVersion = current.version + 1;
      const event = {
        id: `case-${caseId}-${nextVersion}`,
        type: status === current.status ? "case_note_added" : "case_status_changed",
        at,
        details: {
          from: current.status,
          to: status,
          note,
          recorded_by: "workspace_operator",
          resolution_basis: status === "resolved" ? "operator_asserted_not_independently_verified" : null
        }
      };
      const updated = {
        ...current,
        status,
        operator_note: note,
        resolution_note: status === "resolved" ? note : null,
        updated_at: at,
        events: [...(Array.isArray(current.events) ? current.events : []), event].slice(-100),
        version: nextVersion
      };
      const saved = await deps.store.updateOrderExceptionCase(caseId, expectedVersion, updated);
      if (saved?.notFound) throw new OpsIntelError("CASE_NOT_FOUND", "Saved case was not found in this workspace.", 404);
      if (saved?.conflict) throw new OpsIntelError("CASE_VERSION_CONFLICT", "This case changed in another request. Refresh it and retry.", 409, { current_version: saved.currentVersion });
      return jsonResponse({
        ok: true,
        case: saved.case,
        status_semantics: "Status is recorded as an operator assertion. Resolved does not mean the source system or remediation was independently verified."
      });
    }

    if (method === "GET" && clean === "/api/order-exceptions/reviews") {
      if (!deps.store) throw new OpsIntelError("PERSISTENCE_UNAVAILABLE", "A persistent store is required to list saved reviews.", 503);
      const limit = Number(new URL(request.url).searchParams.get("limit") || 20);
      return jsonResponse({ ok: true, reviews: await deps.store.listOrderExceptionReviews(limit) });
    }

    if (method === "GET" && clean === "/api/freight-disputes/capabilities") {
      return jsonResponse({
        ok: true,
        workflow: "freight_invoice_short_pay_dispute",
        capabilities: ["invoice_remittance_reconciliation", "payment_reversal_accounting", "deduction_register", "evidence_provenance", "conflict_detection", "credit_note_reconciliation"],
        evidence_verification: "not_configured",
        closure_policy: "Cases cannot close from user-supplied references or model output. A trusted server-side source verifier and fully reconciled posted ledger are required.",
        external_actions: false,
        customer_contact: false,
        ledger_writes: false,
        supported_deduction_codes: ["rate_variance", "detention", "layover", "lumper", "fuel_surcharge", "shortage", "damage", "late_delivery", "accessorial", "other"]
      });
    }

    if (method === "POST" && clean === "/api/freight-disputes/evaluate") {
      const body = await readJsonBody(request);
      const result = await evaluateFreightDispute(body);
      return jsonResponse({ ok: true, result, operational_boundary: "Read-only case evaluation. No claim is submitted, no customer is contacted and no accounting record is changed." });
    }

    if (method === "POST" && clean === "/api/finance/analyze") {
      const body = await readJsonBody(request);
      const normalized = normalizeRecords(body, { defaultCurrency: String(body.currency || "USD").toUpperCase() });
      const result = analyzeFinance(normalized);
      return jsonResponse({ ok: true, result, record_counts: normalized.record_counts, rejected_rows: normalized.rejected_rows.slice(0, 50) });
    }

    if (method === "POST" && clean === "/api/investigations/export") {
      const body = await readJsonBody(request);
      const report = body.report;
      if (!report || !Array.isArray(report.findings)) {
        throw new OpsIntelError("INVALID_REPORT_EXPORT", "Provide a report object returned by /api/investigations/run.", 400);
      }
      const format = String(body.format || "json");
      const id = String(report.report_id || "sesha-report").replace(/[^A-Za-z0-9_-]/g, "") || "sesha-report";
      if (format === "json") return textDownload(JSON.stringify(report, null, 2), "application/json; charset=utf-8", `${id}.json`);
      if (format === "markdown") return textDownload(reportToMarkdown(report), "text/markdown; charset=utf-8", `${id}.md`);
      if (format === "findings_csv") return textDownload(findingsToCsv(report), "text/csv; charset=utf-8", `${id}-findings.csv`);
      if (format === "tasks_csv") return textDownload(tasksToCsv(report), "text/csv; charset=utf-8", `${id}-tasks.csv`);
      throw new OpsIntelError("UNSUPPORTED_EXPORT_FORMAT", "Supported formats: json, markdown, findings_csv, tasks_csv.", 400);
    }

    if (method === "POST" && clean === "/api/investigations/approvals/decision") {
      const body = await readJsonBody(request);
      const receipt = decideDraftReceipt(body);
      return jsonResponse({ ok: true, receipt });
    }

    return jsonResponse({ ok: false, error: { code: "NOT_FOUND", message: `Unknown investigations endpoint: ${method} ${clean}` } }, 404);
  } catch (err) {
    if (err instanceof OpsIntelError) {
      return jsonResponse({ ok: false, error: { code: err.code, message: err.message, details: err.details } }, err.status);
    }
    return jsonResponse({ ok: false, error: { code: "INTERNAL_INVESTIGATION_ERROR", message: String(err?.message || "Unexpected error").slice(0, 300) } }, 500);
  }
}
