# Shoku HR Demo

A local payroll and THR workspace adapted from the existing Shoku HR screens.
It includes draft periods, per-employee salary adjustments, prorated THR,
XLSX recaps, persistent review decisions and employee payslip access. All employees,
locations, account codes and amounts are synthetic.

## Run locally

Use Node.js 22.18 or newer, including native `node:sqlite` and TypeScript support.
The existing Next.js/React/UI/SheetJS dependencies remain pinned by the lockfile.
No new runtime package is needed for storage, authentication or review processing.

```sh
npm ci
npm run dev
```

Open [the payroll page](http://127.0.0.1:3000/payroll). On the first visit, choose
an initial `DEMO-` account code and your own local password. There is no default
administrator credential or pre-created login account. Passwords must contain
10–128 characters; use a password created solely for this synthetic workspace.

SQLite storage is created at `.data/shoku-hr.sqlite`. Supply `SHOKU_DATABASE_PATH`
privately at runtime to use another local file, such as a disposable test database.
The file, WAL/SHM sidecars, sessions and password hashes are runtime state and must
never be included in a source archive. Stop the server before removing `.data/`
to reset the demo. Application data survives normal process restarts.

## Review a payroll period

1. Prepare a draft in **Penggajian**, adjust its components and inspect the totals.
2. Open **Peninjauan & akun**. The initial administrator can create operator,
   reviewer and employee accounts, with passwords supplied locally. Employee
   accounts are explicitly mapped to synthetic Employee A or Employee B.
3. As an operator or administrator, choose the draft and **Ajukan peninjauan**.
   Component edits, refresh and deletion are blocked while the review is pending.
   The submitter or administrator can withdraw it for correction.
4. Sign in with a separate reviewer account. Inspect the per-employee totals and
   component breakdown, then approve or return the submission with a reason.
   The submitter cannot approve or reject their own submission.
5. The reviewer can publish the approved run and later mark it paid. Both actions
   require an approval matching the current period and salary-component snapshot.
   Marking paid records a local status; it does not transfer money.
6. Sign in with the mapped employee account and open **Slip saya**. Only that
   employee's approved, published/paid slips are returned. Acknowledging a slip
   records that it was read, not agreement with the calculation or proof of payment.

Changes to approved amounts, including changed results from a data refresh,
and reverting a published run to draft invalidate its prior approval. Idempotent
operations that leave the salary snapshot unchanged preserve its existing approval.
A corrected published run is hidden from employee access until its new details have
completed review and publication.

Every submission receives a fresh identifier, including an identical-amount
resubmission. Approve, reject and withdraw actions must match both the submission
identifier and salary fingerprint shown on the user's screen. A stale screen returns
HTTP 409 without a decision or audit mutation; explicitly reload and inspect the new
submission before trying again. The interface never refreshes and approves unseen
amounts in a single click. Review decisions, notes, state changes and acknowledgements are retained in the per-period audit trail.
The interface shows the latest 100 events; older events remain in SQLite.

The original published example period has no new review approval. Revert it to a
draft and complete the workflow before attempting payment or employee access.

## Questions and correction follow-up

**Pertanyaan slip** lets an employee open a scoped question about an available
published slip, choosing a component/amount, demo payment-status, period or other
topic. It retains the original approved slip snapshot and a chronological thread.
Another employee cannot list, read, reply to, acknowledge or export that case.
The question does not grant permission to edit payroll amounts.

A reviewer can claim an unassigned case; an administrator can assign or reassign it
to an active reviewer/admin. The assigned reviewer can request information, read the
employee's reply, and record a resolution. Operators may add explanations but cannot
assign or resolve cases. Employees can reopen their own resolved case. An active
case for the same employee/slip/topic prevents a duplicate or conflicting reopen.
Stale revisions are rejected rather than overwriting another reply or decision.

The queue includes status/topic/employee-code filters and pagination. Staff see
assignment workload and cases idle for at least three elapsed days, an operational
demo indicator rather than a promised service deadline. Resolution duration uses
currently resolved cases; reopened cases return to active workload. Scoped CSV
exports include the original salary context and thread, escaping formula-like text.
Historical questions remain visible to their employee when a later payroll
correction temporarily hides the current slip. Actual amount corrections still
require the operator/reviewer payroll workflow above.

## Local roles and sessions

| Role | Access |
| --- | --- |
| Admin | Prepare payroll, manage/reactivate local accounts, confirm password resets, submit/review another account's submission, publish and record payment |
| Operator | Read staff payroll, create/edit drafts, submit or withdraw own review, return published periods to draft |
| Reviewer | Read staff payroll, review another account's submission, publish approved periods and record payment |
| Employee | Read and acknowledge only the approved published/paid slips mapped to that employee |

Passwords are salted with scrypt. Browser sessions use random tokens, with only token
hashes stored in SQLite, and HttpOnly/SameSite=Strict cookies. Sessions expire after
eight hours. Disabling an account or changing its password revokes its sessions.
Administrator resets require confirmation of the administrator's current password
and also revoke target sessions. Reactivation does not restore old sessions.
Repeated unsuccessful login attempts temporarily block that account code. Mutating
routes reject cross-origin requests. Authorization is enforced by server handlers;
hiding controls in the browser is not the access boundary.

This remains a local synthetic demonstration. It does not include public deployment
hardening, external identity providers, email recovery, real attendance integrations,
statutory payroll/tax rules or banking services. The audit history is append-only
through application routes; a local operator with database access can edit the file.

## Persistence and API

Payroll and THR share one SQLite snapshot. Every payroll mutation reloads the latest
snapshot under `BEGIN IMMEDIATE`, then commits the state and corresponding audit event
together. Review checks and receipt acknowledgements also execute transactionally.
This avoids lost updates between independent application processes. The default
`new DemoPayrollStore()` remains isolated and in memory for calculation tests;
HTTP routes use the authenticated persistent workspace.

| Area | API routes |
| --- | --- |
| Local identity | `GET /api/auth/session`, `POST /api/auth/setup`, `/login`, `/logout`, `/password` |
| Account management | `GET/POST /api/auth/users`, `POST /api/auth/users/:id/disable`, `/activate`, `/reset-password` |
| Payroll | Existing `/api/payroll` period, component, transition, refresh and XLSX routes |
| THR | Existing `/api/thr` generation and component routes |
| Review | `GET/POST /api/reviews?runId=`, actions `comment`, `submit`, `withdraw`, `approve`, `reject` |
| Slip questions | `GET/POST /api/payslip-cases`, `GET /api/payslip-cases/:id`, `POST /:id/reply`, `/:id/assign`, `/:id/transition`, `GET /:id/export`, `/assignees`, `/workload` |
| Employee access | `GET /api/self-service`, `POST /api/self-service/:entryId/acknowledge` |

No external service is contacted by the application. Dependency installation still
requires access to the package sources declared in the existing lockfile, including
the SheetJS tarball. The `xlsx` manifest entry points directly to
`https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`, outside the npm registry.
An environment permitting only its internal npm mirror cannot automatically
resolve that URL. This is a concrete readiness gap for a target that prohibits
external downloads: dependency delivery must be adapted or approved before claiming
that target is supported. No dependency source is vendored here. Sample payment-sheet
bank references are explicitly fictional.

## Checks

```sh
npm test
npm run typecheck
npm run build
npm start
```

Tests use isolated in-memory or temporary SQLite files. Coverage includes payroll
and THR calculations/XLSX contracts, setup/login/logout, role boundaries, session
revocation, review locks, separate approval, correction invalidation, employee
isolation, idempotent acknowledgements, invalid requests, persistence and concurrent
writes from independent processes. Submission replay tests cover changed-amount
and identical-amount resubmissions, stale approvals/rejections/withdrawals, and
transactional upgrades of existing review schemas. Case tests cover employee isolation, duplicate
active topics, assignment permissions, reply/resolution/reopen transitions, stale
versions, queue filters/pagination, workload timing, safe CSV and restart persistence. Tests do not contact external providers or use
the default runtime database.

The source is licensed under [MIT](LICENSE). Adapted UI components retain their
notices in [third-party notices](THIRD_PARTY_NOTICES.md).
