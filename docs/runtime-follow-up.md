# Bounded runtime follow-up

## Purpose

Sesha should continue eligible work after the initiating request without running an idle polling loop. The Durable Object alarm is scoped to one browser-session workspace.

## Scheduling policy

1. Creating a responsibility schedules an immediate internal review.
2. After the review, the workspace schedules another review in 24 hours only when an actionable intake remains or an internal operation failed and has fewer than three failed attempts.
3. Runtime-level exceptions are recorded and retried no more than three times.
4. Completed, cancelled, failed-terminal and approval-waiting responsibilities do not trigger recurring work.
5. When no eligible work remains, the Durable Object alarm is deleted.

The runtime status endpoint exposes the last cycle, next scheduled cycle, last error and retry limit.

## Authority boundary

Follow-up invokes the existing bounded, model-free responsibility review. It can prepare and verify the currently implemented internal client-proposal asset. It does not create new business facts, contact customers, change external records, or bypass an approval state. Other operations modules remain explicit, operator-invoked workflows.

## Limits

- The schedule is per session Durable Object, not a global company-wide scheduler.
- A browser session is not an authenticated organisation identity.
- The current specialist set is narrow; this is not a general-purpose autonomous operator.
- Daily follow-up is a retry and continuation mechanism, not proof of business outcomes.
