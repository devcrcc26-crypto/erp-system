# Attendance Module — Permissions Deep-Dive

_Live audit aligned with `AttendanceController` and session capabilities._

---

## Controllers & Handlers

### `AttendanceController` — `@Controller('hr/attendance')`

Class guard: `@UseGuards(PermissionsGuard)` on the controller. Each handler declares its own `@RequireAnyPermission` and/or `@DelegatePermissionCheck`.
[attendance.controller.ts](../../../src/modules/attendance/presentation/attendance.controller.ts)

| Handler | Method | Path | Guard |
|---|---|---|---|
| `previewImport` | POST | `hr/attendance/import/preview` | `attendance.create` |
| `confirmImport` | POST | `hr/attendance/import/confirm` | `attendance.create` |
| `unignorePreviewRow` | POST | `hr/attendance/import/preview/unignore` | `attendance.create` |
| `importHistory` | GET | `hr/attendance/import/history` | `attendance.view` |
| `searchEmployees` | GET | `hr/attendance/employees/search` | `attendance.view` |
| `listAwaitingEnrolment` | GET | `hr/attendance/awaiting-enrolment` | `attendance.view` |
| `listIdentities` | GET | `hr/attendance/identities` | `attendance.view` |
| `updateIdentity` | PATCH | `hr/attendance/identities/:id` | `attendance.edit` |
| `getImportBatchDetails` | GET | `hr/attendance/imports/:batchId/details` | `attendance.view` |
| `resolveImportMissing` | POST | `hr/attendance/imports/:batchId/missing/:missingId/resolve` | `attendance.create` |
| `listMonthlyApprovals` | GET | `hr/attendance/monthly-approvals` | `attendance.view` |
| `getMonthlyApproval` | GET | `hr/attendance/monthly-approvals/:month/:year` | `attendance.view` |
| `markAsReviewed` | POST | `hr/attendance/monthly-approvals/:id/review` | `attendance.approve` |
| `approveMonth` | POST | `hr/attendance/monthly-approvals/:id/approve` | `attendance.approve` |
| `unlockMonth` | POST | `hr/attendance/monthly-approvals/:id/unlock` | `attendance.approve` |
| `correctDailyLog` | POST | `hr/attendance/daily-logs/correct` | `attendance.edit` |
| `previewReviewRecords` | POST | `hr/attendance/review/:month/:year/records/preview` | `attendance.edit` |
| `recordReviewRecords` | POST | `hr/attendance/review/:month/:year/records` | `attendance.edit` |
| `updateReviewRecord` | PATCH | `hr/attendance/review/records/:type/:id` | `attendance.edit` |
| `removeReviewRecord` | DELETE | `hr/attendance/review/records/:type/:id` | `attendance.edit` |
| `listScanReviews` | GET | `hr/attendance/scan-reviews` | `attendance.view` |
| `reviewScanFlag` | PATCH | `hr/attendance/scan-reviews/:dailyLogId` | `attendance.edit` |
| `getMyFlaggedDays` | GET | `hr/attendance/flagged-days/me` | `@DelegatePermissionCheck()` + `attendance.view` |
| `getEmployeeFlaggedDays` | GET | `hr/attendance/flagged-days/employee/:employeeId` | `@DelegatePermissionCheck()` + `attendance.view` |
| `createFieldMovementLog` | POST | `hr/attendance/field-movement-logs` | `@DelegatePermissionCheck()` + `attendance.view` |
| `upsertFieldMovementDraftEntries` | POST | `hr/attendance/field-movement-logs/draft-entries` | `@DelegatePermissionCheck()` + `attendance.view` |
| `removeFieldMovementDraftDay` | POST | `hr/attendance/field-movement-logs/draft-entries/remove-day` | `@DelegatePermissionCheck()` + `attendance.view` |
| `listFieldMovementLogs` | GET | `hr/attendance/field-movement-logs` | `@DelegatePermissionCheck()` + `attendance.view` |
| `getFieldMovementLog` | GET | `hr/attendance/field-movement-logs/:id` | `@DelegatePermissionCheck()` + `attendance.view` |
| `submitFieldMovementLog` | POST | `hr/attendance/field-movement-logs/:id/submit` | `@DelegatePermissionCheck()` + `attendance.view` |
| `cancelFieldMovementLog` | PATCH | `hr/attendance/field-movement-logs/:id/cancel` | `@DelegatePermissionCheck()` + `attendance.view` |
| `list` | GET | `hr/attendance` | `@DelegatePermissionCheck()` + `attendance.view` |
| `getMyAttendance` | GET | `hr/attendance/me` | `@DelegatePermissionCheck()` + `attendance.view` |
| `getEmployeeDailyLogs` | GET | `hr/attendance/:employeeId/month/:month/year/:year/daily-logs` | `attendance.view` + `assertCanViewEmployeeAttendance` |
| `getEmployeeAttendance` | GET | `hr/attendance/:employeeId/year/:year` | `attendance.view` + `assertCanViewEmployeeAttendance` |

**34 handlers** use `@RequireAnyPermission` with `attendance.view`, `attendance.create`, `attendance.edit`, or `attendance.approve`. Eleven field-movement / list routes add `@DelegatePermissionCheck()` for service-layer scope and on-behalf rules while still requiring `attendance.view` at the HTTP layer.

**Attendance review recording** (preview, bulk create, update, remove) is gated on **`attendance.edit`** only — not `attendance.approve`. Month lock/unlock remains on `attendance.approve`.

---

## Frontend session capabilities

The shell does not read raw permission keys for attendance pages. JWT session capabilities expose:

| Capability | Source |
|---|---|
| `canViewAttendance` | `attendance.view` via [session-capabilities.service.ts](../../../src/modules/auth/application/services/session-capabilities.service.ts) |
| `canEditAttendance` | `attendance.edit` (same service) |

Review drawers and recording actions in the UI should key off **`canEditAttendance`**. Read-only monthly review uses **`canViewAttendance`** plus supervisor/HR scope from the attendance service.

---

## Permission keys in use

### Decorator-level (`@RequireAnyPermission`)

| Key | Handlers (summary) |
|---|---|
| `attendance.view` | Import history, employee search, identities (read), monthly approvals (read), scan reviews, flagged days (declarative), field-movement routes (declarative), list / me, employee year & daily logs |
| `attendance.create` | Import preview/confirm/unignore, resolve import missing |
| `attendance.edit` | Identity patch, daily log correction, scan flag review, **all attendance-review recording routes** |
| `attendance.approve` | Mark reviewed, approve month, unlock month |

`attendance.export` is seeded but not referenced on this controller.

### Service-level (`hasPermission()` in `attendance.service.ts`)

Some list and field-movement paths still use **`hr.view`** as a scope broadener (company-wide vs own records), in addition to the declarative `attendance.view` on the controller:

| Context | File:Line (approx.) |
|---|---|
| `listRecords()` — company-wide vs own-only | `attendance.service.ts` (~1797) |
| `getFieldMovementLog()` — HR or owner/creator/approver | `attendance.service.ts` (~4630) |
| `listFieldMovementLogs()` — company-wide vs own-only | `attendance.service.ts` (~4690) |
| `assertCanViewEmployeeAttendance()` — HR view | `attendance.service.ts` (~2170) |

### Seeds — attendance permission rows

`backend/prisma/seed.ts` defines `attendance.view`, `attendance.create`, `attendance.edit`, `attendance.approve`, `attendance.export` and assigns them to HR and employee-facing roles. Runtime HTTP guards on this module use the `attendance.*` keys above.

---

## Auditing — on-behalf and attendance review

Two audit streams apply when HR acts for employees from attendance:

| Audit action | When | Written by |
|---|---|---|
| `CREATE_ON_BEHALF` | HR creates a **workflow** record on behalf of someone else (field movement submit path, other on-behalf modules) | [OnBehalfService](../../../src/modules/on-behalf/on-behalf.service.ts) — skipped for self-service |
| `ATTENDANCE_REVIEW_RECORD_CREATE` | Successful create from monthly review recording | [AttendanceReviewRecordingService](../../../src/modules/attendance/application/services/attendance-review-recording.service.ts) |
| `ATTENDANCE_REVIEW_RECORD_UPDATE` | Edit of a review-created record | same |
| `ATTENDANCE_REVIEW_RECORD_REMOVE` | Remove/cancel of a review-created record | same |

Attendance-review creates also call `OnBehalfService.recordOnBehalfCreate()` (module codes `LEAVE_REQUEST`, `FIELD_MOVEMENT_LOG`, `WORK_FROM_HOME`, `SITE_ASSIGNMENT`) so on-behalf linkage is stored; the dedicated **`ATTENDANCE_REVIEW_RECORD_*`** audit entries always run with `afterValue.source = attendance_review`.

---

## Approval chains (related modules)

### `FIELD_MOVEMENT_LOG`

Employee-initiated field movement / early departure (not the same as HR review recording). Chain: Project Manager → HR Officer. See [approval-categories.seed.ts](../../../prisma/seeds/approval-categories.seed.ts).

### `WORK_FROM_HOME`

Discipline Lead resolved in code via `HrApprovalChainService`, not `ROLE_ALIASES`.

Attendance **review recording** bypasses these workflows: domain services create **approved** rows with `source = ATTENDANCE_REVIEW`.

---

## Remaining gaps

1. **`attendance.export`** — seeded, unused on this controller.
2. **`hr.view` scope switch** — still used in attendance service for widening list/field-movement visibility; declarative guard is `attendance.view`.
3. **Field movement employee routes** — declarative `attendance.view` plus `@DelegatePermissionCheck()`; create/submit/cancel rely on service ownership rules, not `attendance.edit`.
4. **FIELD_MOVEMENT_LOG tier labels** — seed labels “Department Head” resolve to Project Manager at runtime.

---

## Tests

| File | Focus |
|---|---|
| [attendance-route-permissions.spec.ts](../../../src/modules/attendance/presentation/__tests__/attendance-route-permissions.spec.ts) | Every route has a permission decorator; review recording requires `attendance.edit` |
| [attendance-review-recording.service.spec.ts](../../../src/modules/attendance/application/services/attendance-review-recording.service.spec.ts) | Record types, bulk validation, site ranges, FM eligibility, month lock, payroll stale flag |
| [attendance-correct-daily-log.spec.ts](../../../src/modules/attendance/application/services/attendance-correct-daily-log.spec.ts) | `correctDailyLog` triggers attendance recalculation |
| [leave-attendance-review-cancel.spec.ts](../../../src/modules/leave/application/services/leave-attendance-review-cancel.spec.ts) | Cancel from review reverses leave ledger |