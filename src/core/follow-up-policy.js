/**
 * Decide whether a workspace needs another bounded internal review.
 * No recurring work is scheduled for terminal or approval-waiting responsibilities.
 */
export function shouldScheduleFollowup(responsibilities) {
  if (!Array.isArray(responsibilities)) return false;
  return responsibilities.some(item => {
    if (!item || ["completed", "failed", "cancelled", "awaiting_approval"].includes(item.status)) return false;
    if (item.status === "active" && item.currentState?.stage === "intake") return true;
    const operations = Array.isArray(item.operations) ? item.operations : [];
    const failures = operations.filter(operation => operation.state === "failed").length;
    const lastOperation = operations.at(-1);
    return item.status === "blocked" &&
      item.currentState?.stage === "blocked" &&
      lastOperation?.state === "failed" &&
      failures < 3;
  });
}
