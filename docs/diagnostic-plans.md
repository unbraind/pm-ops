# Review and select a diagnostic plan

```typescript
/** Review first, execute the exact selected plan later; no tracker writes or Git. */
import { createDiagnosticPlan, executeDiagnosticPlan } from "pm-ops/diagnostic-plans";

const root = process.env.PM_PATH;
if (!root) throw new Error("Set PM_PATH to the selected tracker directory.");
const plan = await createDiagnosticPlan(root, ["items_unreadable", "history_invalid"], {
  processes: 2, network: 0, time_ms: 10000,
});
console.log(JSON.stringify(plan));
// In an application, present this artifact for review and persist the selection.
// Execution requires its exact id; changing scope, commands or budgets invalidates it.
if (process.env.SELECTED_DIAGNOSTIC_PLAN === plan.id) {
  const result = await executeDiagnosticPlan(root, plan, process.env.SELECTED_DIAGNOSTIC_PLAN);
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}
```

Plan inputs must be regular JSON files at most 16 KiB. Input reading and scope resolution consume the shared execution deadline; special files refuse promptly with `invalid_plan` and a remedy. Other artifact inputs use the shared 16 MiB regular-file limit.

The fixed SDK worker writes only inside its own disposable tracker copy. The
parent waits for the worker to exit before removing the copy, including when a
timeout terminates the worker. If removal fails, stderr gets a fixed diagnostic
and JSON and TOON keep their existing receipt shape. An otherwise verified
probe reports `probe_failed`. A timeout or output-limit receipt remains intact.
