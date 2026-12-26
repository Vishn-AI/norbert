/**
 * Deterministic order-exception review for merchant-supplied order exports.
 *
 * This module never writes to a commerce platform. It identifies cases from the
 * supplied snapshot, attaches field-level evidence, and leaves remediation to an
 * authorised operator until a trusted commerce connector and approval boundary exist.
 */

const MAX_ORDERS = 5000;
const PRIORITIES = new Set(["low", "medium", "high", "critical"]);

function dateValue(value, field, orderId) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`Order ${orderId}: ${field} must be a valid ISO date string.`);
  }
  return new Date(value).toISOString();
}

function cleanText(value, field, orderId, max = 200) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new TypeError(`Order ${orderId}: ${field} must be a string.`);
  return value.trim().slice(0, max);
}

function evidence(order, field, observedAt) {
  return {
    source_type: "merchant_supplied_order_export",
    source_record_id: order.order_id,
    source_reference: order.source_reference || null,
    field,
    value: order[field] ?? null,
    observed_at: observedAt
  };
}

function exception(order, observedAt, type, priority, title, explanation, fields) {
  return {
    exception_id: `${order.order_id}:${type}`,
    order_id: order.order_id,
    type,
    priority,
    title,
    explanation,
    status: "open",
    recommended_next_step: "Review the source order in the merchant's system and record the authorised resolution.",
    evidence: fields.map((field) => evidence(order, field, observedAt))
  };
}

/**
 * @param {{orders: object[], asOf?: string, staleTrackingHours?: number}} input
 * @returns {object} Evidence-linked review. It is not an external-source verification.
 */
export function reviewOrderExceptions(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Request must be an object.");
  }
  if (!Array.isArray(input.orders)) throw new TypeError("orders must be an array.");
  if (input.orders.length === 0) throw new TypeError("At least one order is required.");
  if (input.orders.length > MAX_ORDERS) throw new RangeError(`At most ${MAX_ORDERS} orders may be reviewed.`);

  const asOfRaw = input.asOf ?? new Date().toISOString();
  if (typeof asOfRaw !== "string" || !Number.isFinite(Date.parse(asOfRaw))) {
    throw new TypeError("asOf must be a valid ISO date string.");
  }
  const asOf = new Date(asOfRaw).toISOString();
  const staleTrackingHours = input.staleTrackingHours ?? 48;
  if (!Number.isInteger(staleTrackingHours) || staleTrackingHours < 1 || staleTrackingHours > 720) {
    throw new RangeError("staleTrackingHours must be an integer between 1 and 720.");
  }

  const seen = new Map();
  const normalized = input.orders.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new TypeError(`orders[${index}] must be an object.`);
    }
    const orderId = cleanText(raw.order_id, "order_id", String(index), 120);
    if (!orderId) throw new TypeError(`orders[${index}].order_id is required.`);
    const order = {
      order_id: orderId,
      status: cleanText(raw.status, "status", orderId, 40).toLowerCase(),
      fulfillment_status: cleanText(raw.fulfillment_status, "fulfillment_status", orderId, 40).toLowerCase(),
      created_at: dateValue(raw.created_at, "created_at", orderId),
      promised_ship_at: dateValue(raw.promised_ship_at, "promised_ship_at", orderId),
      shipped_at: dateValue(raw.shipped_at, "shipped_at", orderId),
      last_tracking_event_at: dateValue(raw.last_tracking_event_at, "last_tracking_event_at", orderId),
      expected_delivery_at: dateValue(raw.expected_delivery_at, "expected_delivery_at", orderId),
      delivered_at: dateValue(raw.delivered_at, "delivered_at", orderId),
      source_reference: cleanText(raw.source_reference, "source_reference", orderId, 500)
    };
    if (!seen.has(orderId)) seen.set(orderId, []);
    seen.get(orderId).push(order);
    return order;
  });

  const exceptions = [];
  for (const order of normalized) {
    const status = order.status;
    const fulfillment = order.fulfillment_status;
    if (["cancelled", "canceled", "refunded"].includes(status) || fulfillment === "cancelled") continue;

    if (["unfulfilled", "partial", "partially_fulfilled"].includes(fulfillment)) {
      if (!order.promised_ship_at) {
        exceptions.push(exception(order, asOf, "missing_ship_promise", "medium",
          "No promised ship date", "The export does not contain a ship-by commitment, so lateness cannot be assessed.", ["fulfillment_status", "promised_ship_at"]));
      } else if (Date.parse(order.promised_ship_at) <= Date.parse(asOf)) {
        exceptions.push(exception(order, asOf, "overdue_fulfillment", "high",
          "Fulfillment is past its promised ship date", "The order remains unfulfilled or partially fulfilled after its recorded ship-by commitment.", ["fulfillment_status", "promised_ship_at", "created_at"]));
      }
    }

    if (fulfillment === "shipped" && !order.delivered_at && order.last_tracking_event_at) {
      const ageHours = (Date.parse(asOf) - Date.parse(order.last_tracking_event_at)) / 3_600_000;
      if (ageHours >= staleTrackingHours) {
        exceptions.push(exception(order, asOf, "stalled_tracking", "medium",
          "Tracking has not updated", `The last recorded tracking event is ${Math.floor(ageHours)} hours old.`, ["fulfillment_status", "last_tracking_event_at", "shipped_at"]));
      }
    }

    if (fulfillment === "shipped" && !order.delivered_at && order.expected_delivery_at &&
        Date.parse(order.expected_delivery_at) < Date.parse(asOf)) {
      exceptions.push(exception(order, asOf, "delivery_past_estimate", "high",
        "Expected delivery date has passed", "The order is still recorded as shipped after its expected delivery date.", ["fulfillment_status", "expected_delivery_at", "delivered_at"]));
    }
  }

  for (const [orderId, duplicates] of seen) {
    if (duplicates.length < 2) continue;
    const first = duplicates[0];
    exceptions.push({
      exception_id: `${orderId}:duplicate_order_record`,
      order_id: orderId,
      type: "duplicate_order_record",
      priority: "critical",
      title: "Duplicate order records in supplied export",
      explanation: `${duplicates.length} rows share the same order_id. No row was discarded or merged.`,
      status: "open",
      recommended_next_step: "Compare the source records and confirm the canonical order before taking action.",
      evidence: duplicates.map((item) => ({
        source_type: "merchant_supplied_order_export",
        source_record_id: orderId,
        source_reference: item.source_reference || null,
        field: "order_id",
        value: item.order_id,
        observed_at: asOf
      }))
    });
  }

  const rank = { critical: 0, high: 1, medium: 2, low: 3 };
  exceptions.sort((a, b) => rank[a.priority] - rank[b.priority] || a.order_id.localeCompare(b.order_id) || a.type.localeCompare(b.type));
  const counts = Object.fromEntries(["critical", "high", "medium", "low"].map((priority) => [
    priority, exceptions.filter((item) => item.priority === priority).length
  ]));

  return {
    review_id: `order-review-${asOf.replace(/[^0-9]/g, "").slice(0, 14)}-${normalized.length}`,
    generated_at: asOf,
    as_of: asOf,
    source: { type: "merchant_supplied_order_export", records_received: normalized.length },
    summary: {
      orders_reviewed: normalized.length,
      exceptions_found: exceptions.length,
      affected_orders: new Set(exceptions.map((item) => item.order_id)).size,
      by_priority: counts
    },
    exceptions,
    execution: {
      external_side_effects: 0,
      actions_executed: 0,
      actions_available: false,
      approval_required_for_external_actions: true
    },
    verification: {
      status: "input_consistency_checked",
      external_source_verified: false,
      source_completeness_established: false,
      note: "Findings are derived from the supplied export. Confirm each case against the merchant's authoritative order system before acting."
    },
    limitations: [
      "No live commerce connector is configured by this review.",
      "The supplied export may be incomplete or stale.",
      "No customer, carrier or merchant communication was sent.",
      "No order, fulfilment or payment record was changed."
    ]
  };
}
