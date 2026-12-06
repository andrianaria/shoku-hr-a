import test from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WorkspaceDatabase } from "../lib/workspace-db.ts"
import { LocalAuthentication } from "../lib/local-auth.ts"
import { PayrollWorkspace } from "../lib/payroll-workspace.ts"
import { PayslipCases, handlePayslipCaseRequest } from "../lib/payslip-cases.ts"

function fixture(path = ":memory:") {
  let now = "2026-12-01T12:00:00.000Z"
  const workspace = new WorkspaceDatabase(path, () => now)
  const auth = new LocalAuthentication(workspace)
  const password = () => randomBytes(24).toString("base64url")
  const admin = auth.create({ code: "DEMO-ADMIN", password: password() })
  const operator = auth.create({ code: "DEMO-OPERATOR", password: password(), role: "operator" }, admin)
  const reviewer = auth.create({ code: "DEMO-REVIEWER", password: password(), role: "reviewer" }, admin)
  const otherReviewer = auth.create({ code: "DEMO-OTHER", password: password(), role: "reviewer" }, admin)
  const employee = auth.create({ code: "DEMO-EMPLOYEE-A", password: password(), role: "employee", employeeId: 1 }, admin)
  const otherEmployee = auth.create({ code: "DEMO-EMPLOYEE-B", password: password(), role: "employee", employeeId: 2 }, admin)
  const payroll = new PayrollWorkspace(workspace)
  const submitted = payroll.reviewAction(operator, 1, "submit", { note: "" })
  payroll.reviewAction(reviewer, 1, "approve", {
    note: "", expectedSubmissionToken: submitted.review.submissionToken,
    expectedFingerprint: submitted.review.fingerprint,
  })
  payroll.storeFor(reviewer).transition(1, "publish")
  const entry = payroll.selfService(employee)[0]
  const otherEntry = payroll.selfService(otherEmployee)[0]
  const cases = new PayslipCases(workspace)
  return {
    workspace, auth, admin, operator, reviewer, otherReviewer, employee, otherEmployee,
    entry, otherEntry, payroll, cases,
    clock: value => { now = value },
    open: (topic = "component", body = "Synthetic component question.") => cases.create(employee, { entryId: entry.id, topic, body }),
  }
}

test("employees open only their own published slips and duplicate active topics are rejected", () => {
  const f = fixture()
  try {
    assert.throws(() => f.cases.create(f.employee, { entryId: f.otherEntry.id, topic: "component", body: "Synthetic cross-employee check." }), /belum tersedia/)
    assert.throws(() => f.cases.create(f.operator, { entryId: f.entry.id, topic: "component", body: "Synthetic check." }), /Peran/)
    const opened = f.open()
    assert.equal(opened.status, "open")
    assert.equal(opened.snapshot.employeeCode, "DEMO-A")
    assert.throws(() => f.open(), /Sudah ada/)
    assert.throws(() => f.cases.detail(f.otherEmployee, opened.id), /tidak ditemukan/)
    assert.deepEqual(f.cases.list(f.otherEmployee, new URLSearchParams()).cases, [])
    assert.throws(() => f.cases.assignees(f.employee), /Peran/)
    assert.throws(() => f.cases.workload(f.employee), /Peran/)
  } finally { f.workspace.close() }
})

test("assignment, information request, employee reply, resolution and reopening preserve a single revisioned thread", () => {
  const f = fixture()
  try {
    let value = f.open()
    assert.throws(() => f.cases.assign(f.employee, value.id, { version: value.version, assigneeId: f.employee.id }), /Peran/)
    value = f.cases.assign(f.reviewer, value.id, { version: value.version, assigneeId: f.reviewer.id })
    assert.equal(value.status, "in_review")
    assert.throws(() => f.cases.assign(f.otherReviewer, value.id, { version: value.version, assigneeId: f.otherReviewer.id }), /peninjau lain/)
    assert.throws(() => f.cases.transition(f.operator, value.id, { version: value.version, action: "resolve", body: "Synthetic resolution." }), /Peran/)
    const oldVersion = value.version
    value = f.cases.transition(f.reviewer, value.id, { version: value.version, action: "request_information", body: "Please inspect the synthetic allowance line." })
    assert.equal(value.status, "waiting_employee")
    assert.throws(() => f.cases.reply(f.employee, value.id, { version: oldVersion, body: "Synthetic stale reply." }), /sudah berubah/)
    value = f.cases.reply(f.employee, value.id, { version: value.version, body: "Synthetic allowance line confirmed." })
    assert.equal(value.status, "in_review")
    value = f.cases.transition(f.reviewer, value.id, { version: value.version, action: "resolve", body: "Synthetic explanation recorded; no amount change." })
    assert.equal(value.status, "resolved")
    assert.throws(() => f.cases.reply(f.employee, value.id, { version: value.version, body: "Another synthetic question." }), /Buka kembali/)
    value = f.cases.transition(f.employee, value.id, { version: value.version, action: "reopen", body: "Synthetic additional clarification." })
    assert.equal(value.status, "open")
    assert.equal(value.assignee, null)
    assert.equal(value.resolution, "")
    assert.ok(value.messages.some(message => message.kind === "resolve"))
    assert.ok(value.messages.some(message => message.kind === "reopen"))
    assert.equal(f.workspace.db.prepare("SELECT COUNT(*) AS n FROM payroll_audit WHERE action='case-reopen'").get().n, 1)
  } finally { f.workspace.close() }
})

test("a correction hides unreviewed current salary while an existing case retains its original published snapshot", () => {
  const f = fixture()
  try {
    const opened = f.open()
    const original = opened.snapshot.netSalary
    f.payroll.storeFor(f.operator).updateComponents(1, "payroll", {
      updates: [{ payroll_detail_id: f.entry.id, component_id: 3, amount: 12345 }],
    })
    assert.deepEqual(f.payroll.selfService(f.employee), [])
    const history = f.cases.detail(f.employee, opened.id)
    assert.equal(history.snapshot.netSalary, original)
    assert.throws(() => f.open("payment"), /belum tersedia/)
    f.cases.reply(f.employee, opened.id, { version: history.version, body: "Synthetic historical clarification." })
  } finally { f.workspace.close() }
})

test("reopening cannot create a second active case for the same slip/topic", () => {
  const f = fixture()
  try {
    let first = f.open()
    first = f.cases.assign(f.admin, first.id, { version: first.version, assigneeId: f.reviewer.id })
    first = f.cases.transition(f.reviewer, first.id, { version: first.version, action: "resolve", body: "Synthetic first resolution." })
    const second = f.open()
    assert.throws(() => f.cases.transition(f.employee, first.id, { version: first.version, action: "reopen", body: "Synthetic duplicate reopen." }), /aktif lain/)
    assert.equal(f.cases.detail(f.employee, first.id).status, "resolved")
    assert.equal(f.cases.detail(f.employee, second.id).status, "open")
  } finally { f.workspace.close() }
})

test("staff queue pagination, topic/code filters and assignee workload keep employee scopes intact", () => {
  const f = fixture()
  try {
    f.open("component")
    f.open("payment")
    f.cases.create(f.otherEmployee, { entryId: f.otherEntry.id, topic: "period", body: "Synthetic period clarification." })
    const first = f.cases.list(f.reviewer, new URLSearchParams({ limit: "1", page: "1" }))
    const next = f.cases.list(f.reviewer, new URLSearchParams({ limit: "1", page: "2" }))
    assert.equal(first.pagination.total, 3)
    assert.notEqual(first.cases[0].id, next.cases[0].id)
    assert.equal(f.cases.list(f.reviewer, new URLSearchParams({ topic: "payment", search: "DEMO-A" })).cases.length, 1)
    assert.equal(f.cases.list(f.employee, new URLSearchParams({ search: "DEMO-B" })).cases.length, 0)
    assert.throws(() => f.cases.list(f.reviewer, new URLSearchParams({ page: "0" })), /ID/)
    assert.throws(() => f.cases.list(f.reviewer, new URLSearchParams({ limit: "51" })), /maksimal/)
    f.clock("2026-12-06T12:00:00.000Z")
    assert.equal(f.cases.workload(f.reviewer).summary.stale, 3)
    const pending = f.cases.list(f.reviewer, new URLSearchParams()).cases[0]
    const assigned = f.cases.assign(f.reviewer, pending.id, { version: pending.version, assigneeId: f.reviewer.id })
    assert.equal(f.cases.workload(f.reviewer).summary.stale, 2)
    f.clock("2026-12-10T12:00:00.000Z")
    f.cases.transition(f.reviewer, assigned.id, { version: assigned.version, action: "resolve", body: "Synthetic timed resolution." })
    const group = f.cases.workload(f.reviewer).rows.find(row => row.id === f.reviewer.id)
    assert.equal(group.resolved, 1)
    assert.equal(group.averageResolutionHours, 216)
  } finally { f.workspace.close() }
})

test("scoped CSV export escapes formula text and HTTP routes enforce session/employee access", async () => {
  const f = fixture()
  try {
    const opened = f.open("component", "=SYNTHETIC(1)")
    const file = f.cases.export(f.employee, opened.id)
    assert.match(file.content, /"'=SYNTHETIC\(1\)"/)
    assert.throws(() => f.cases.export(f.otherEmployee, opened.id), /tidak ditemukan/)
    const request = (user, path) => new Request(`http://localhost/api/payslip-cases/${path}`, {
      headers: user ? { cookie: `shoku_session=${f.auth.issue(user)}` } : {},
    })
    assert.equal((await handlePayslipCaseRequest(request(null, String(opened.id)), f.workspace)).status, 401)
    assert.equal((await handlePayslipCaseRequest(request(f.otherEmployee, `${opened.id}/export`), f.workspace)).status, 404)
    const response = await handlePayslipCaseRequest(request(f.employee, `${opened.id}/export`), f.workspace)
    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type"), /text\/csv/)
    assert.match(await response.text(), /DEMO-A/)
    assert.equal((await handlePayslipCaseRequest(request(f.employee, "workload"), f.workspace)).status, 403)
  } finally { f.workspace.close() }
})

test("case snapshots, assignment, messages and optimistic versions survive restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "shoku-cases-"))
  const path = join(directory, "workspace.sqlite")
  const f = fixture(path)
  let reopened
  try {
    const opened = f.open()
    const assigned = f.cases.assign(f.reviewer, opened.id, { version: opened.version, assigneeId: f.reviewer.id })
    f.workspace.close()
    reopened = new WorkspaceDatabase(path)
    const cases = new PayslipCases(reopened)
    const result = cases.detail(f.employee, opened.id)
    assert.equal(result.assignee.id, f.reviewer.id)
    assert.equal(result.version, assigned.version)
    assert.equal(result.messages.length, 2)
    assert.throws(() => cases.reply(f.employee, result.id, { version: opened.version, body: "Synthetic stale restart reply." }), /sudah berubah/)
    assert.equal(cases.detail(f.employee, opened.id).messages.length, 2)
    assert.equal(reopened.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok")
  } finally {
    if (reopened) reopened.close()
    else f.workspace.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
