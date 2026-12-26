const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[char]));

const now = new Date();
$("#as-of").value = [
  now.getFullYear(),
  String(now.getMonth() + 1).padStart(2, "0"),
  String(now.getDate()).padStart(2, "0")
].join("-") + "T" + [
  String(now.getHours()).padStart(2, "0"),
  String(now.getMinutes()).padStart(2, "0")
].join(":");

let selectedSourceLabel = "pasted-export";
$("#orders-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    if (file.size > 600_000) throw new Error("Order export must be smaller than 600 KB.");
    const content = await file.text();
    selectedSourceLabel = file.name;
    if (file.name.toLowerCase().endsWith(".csv")) {
      $("#orders-json").value = content;
    } else {
      const parsed = JSON.parse(content);
      const orders = Array.isArray(parsed) ? parsed : parsed.orders;
      if (!Array.isArray(orders)) throw new Error("JSON must contain an orders array.");
      $("#orders-json").value = JSON.stringify({ orders }, null, 2);
    }
    $("#order-error").textContent = "";
  } catch (error) {
    $("#order-error").textContent = error.message || "Could not read this order export.";
  }
});

$("#run-review").addEventListener("click", async () => {
  const button = $("#run-review");
  const errorNode = $("#order-error");
  errorNode.textContent = "";
  let parsed;
  try {
    const raw = $("#orders-json").value.trim();
    if (!raw) throw new Error("Paste or upload an order export first.");
    const asOf = $("#as-of").value ? new Date($("#as-of").value).toISOString() : new Date().toISOString();
    const staleTrackingHours = Number($("#stale-hours").value);
    const input = (raw.startsWith("{") || raw.startsWith("["))
      ? (() => {
          parsed = JSON.parse(raw);
          const orders = Array.isArray(parsed) ? parsed : parsed?.orders;
          if (!Array.isArray(orders)) throw new Error("JSON must be an array or contain an orders array.");
          return { orders, asOf, staleTrackingHours };
        })()
      : { csv: raw, sourceLabel: selectedSourceLabel, asOf, staleTrackingHours };
    button.disabled = true;
    button.textContent = "Reviewing…";
    const response = await fetch("/api/order-exceptions/review", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input)
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error?.message || "Order review failed.");
    render(payload.result, payload.saved_cases || 0, payload.ingestion);
    await loadSavedCases();
  } catch (error) {
    errorNode.textContent = error.message || "Order review failed.";
  } finally {
    button.disabled = false;
    button.textContent = "Review orders →";
  }
});

$("#refresh-cases").addEventListener("click", loadSavedCases);
$("#saved-cases")?.addEventListener("click", async (event) => {
  const button = event.target.closest?.("[data-update-case]");
  if (!button) return;
  const article = button.closest("[data-case-id]");
  const errorNode = $("#case-action-error");
  const status = article?.querySelector("[data-case-status]")?.value;
  const note = article?.querySelector("[data-case-note]")?.value || "";
  const caseId = article?.dataset.caseId;
  const expectedVersion = Number(article?.dataset.version);
  if (!caseId) return;
  if (errorNode) errorNode.textContent = "";
  button.disabled = true;
  button.textContent = "Saving…";
  try {
    const response = await fetch("/api/order-exceptions/cases/" + encodeURIComponent(caseId), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status, note, expected_version: expectedVersion })
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error?.message || "Case update failed.");
    await loadSavedCases();
  } catch (error) {
    if (errorNode) errorNode.textContent = error.message || "Case update failed.";
    button.disabled = false;
    button.textContent = "Save update";
  }
});
void loadSavedCases();

async function loadSavedCases() {
  const root = $("#saved-cases");
  const button = $("#refresh-cases");
  if (!root) return;
  if (button) button.disabled = true;
  try {
    const response = await fetch("/api/order-exceptions/cases?limit=100");
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error?.message || "Saved cases could not be loaded.");
    const cases = payload.cases || [];
    const statuses = ["open", "investigating", "resolved", "dismissed"];
    root.innerHTML = cases.length ? cases.map(item => {
      const options = statuses.map(status =>
        '<option value="' + status + '"' + (item.status === status ? " selected" : "") + '>' + status + '</option>'
      ).join("");
      const history = (item.events || []).slice(-5).map(event =>
        '<li><span>' + escapeHtml(event.type) + '</span> · ' + escapeHtml(event.at) +
        (event.details?.note ? '<p>' + escapeHtml(event.details.note) + '</p>' : '') + '</li>'
      ).join("");
      return '<article class="saved-case" data-case-id="' + escapeHtml(item.case_id) + '" data-version="' + escapeHtml(item.version) + '">' +
        '<div class="saved-case-meta">' + escapeHtml(item.status) + ' · ' + escapeHtml(item.priority) + '<br>' + escapeHtml(item.type) + '</div>' +
        '<div><h3>' + escapeHtml(item.title) + ' — ' + escapeHtml(item.order_id) + '</h3>' +
        '<p>' + escapeHtml(item.explanation) + '</p>' +
        '<p><strong>Next step:</strong> ' + escapeHtml(item.recommended_next_step) + '</p>' +
        (item.operator_note ? '<p><strong>Latest operator note:</strong> ' + escapeHtml(item.operator_note) + '</p>' : '') +
        '<div class="saved-case-id">' + escapeHtml(item.case_id) + ' · version ' + escapeHtml(item.version) + '</div>' +
        '<div class="saved-case-actions">' +
        '<label>Case status<select data-case-status>' + options + '</select></label>' +
        '<label>Decision / follow-up note<input data-case-note type="text" maxlength="1000" placeholder="Record what was checked or decided"></label>' +
        '<button class="order-button" data-update-case type="button">Save update</button>' +
        '</div>' +
        '<details><summary>Audit history (' + (item.events || []).length + ' events)</summary><ol>' + history + '</ol></details>' +
        '</div></article>';
    }).join("") : "<p>No saved cases in this session. Run a review to create follow-up records.</p>";
    if (cases.length) {
      root.insertAdjacentHTML("beforeend", '<p class="case-action-boundary">Case status and notes are operator-entered audit records. Marking a case resolved does not independently verify the source system or confirm that an external action occurred.</p>');
    }
  } catch (error) {
    root.innerHTML = '<p class="order-error">' + escapeHtml(error.message || "Saved cases could not be loaded.") + '</p>';
  } finally {
    if (button) button.disabled = false;
  }
}

function render(result, savedCases = 0, ingestion = null) {
  const root = $("#order-results");
  const summary = result.summary;
  root.innerHTML = `
    <div class="order-kicker">REVIEW RESULT / ${escapeHtml(result.review_id)}</div>
    <div class="order-summary">
      <div class="order-stat"><strong>${summary.orders_reviewed}</strong><span>Orders reviewed</span></div>
      <div class="order-stat"><strong>${summary.exceptions_found}</strong><span>Exceptions found</span></div>
      <div class="order-stat"><strong>${summary.affected_orders}</strong><span>Affected orders</span></div>
      <div class="order-stat"><strong>${summary.by_priority.critical + summary.by_priority.high}</strong><span>High priority</span></div>
    </div>
    <h2>Findings</h2>
    ${result.exceptions.length ? result.exceptions.map((item) => `
      <article class="order-case">
        <div class="order-priority">${escapeHtml(item.priority)} · ${escapeHtml(item.type)}</div>
        <div><h3>${escapeHtml(item.title)} — ${escapeHtml(item.order_id)}</h3>
          <p>${escapeHtml(item.explanation)}</p>
          <p><strong>Next step:</strong> ${escapeHtml(item.recommended_next_step)}</p>
          <div class="order-evidence">${item.evidence.map((e) => escapeHtml(e.field) + " = " + escapeHtml(JSON.stringify(e.value))).join(" · ")}</div>
        </div>
      </article>`).join("") : "<p>No exceptions were identified in the supplied snapshot. This does not establish that the source system is complete or error-free.</p>"}
    <div class="order-boundary">Input consistency checked. ${ingestion?.rows_received ?? summary.orders_reviewed} rows received via ${escapeHtml(ingestion?.format || "JSON")}. ${savedCases} follow-up case(s) saved to this session. External source verification: not configured. External actions executed: 0.</div>
  `;
}
