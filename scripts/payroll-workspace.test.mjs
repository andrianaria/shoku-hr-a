import test from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import { WorkspaceDatabase } from "../lib/workspace-db.ts"
import { LocalAuthentication, handleAuthRequest } from "../lib/local-auth.ts"
import { PayrollWorkspace, handleReviewRequest } from "../lib/payroll-workspace.ts"
import { handleAuthenticatedPayrollRequest } from "../lib/demo-payroll-api.ts"

const secret = () => randomBytes(24).toString("base64url")
function client(workspace, cookie = "") {
  return async (path, method = "GET", payload, headers = {}) => {
    const request = new Request(`http://localhost/api/${path}`, {
      method,
      headers: { "Content-Type": "application/json", cookie, ...headers },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    })
    const response = path.startsWith("auth/")
      ? await handleAuthRequest(request, workspace)
      : path.startsWith("reviews") || path.startsWith("self-service")
        ? await handleReviewRequest(request, workspace)
        : await handleAuthenticatedPayrollRequest(request, workspace)
    const content = await response.json()
    return { response, content }
  }
}
function expectedReview(payroll, actor, runId = 1) {
  const view = payroll.overview(actor, runId)
  return { expectedSubmissionToken: view.review.submissionToken, expectedFingerprint: view.review.fingerprint }
}

function fixture(path = ":memory:") {
  const workspace = new WorkspaceDatabase(path)
  const auth = new LocalAuthentication(workspace)
  const admin = auth.create({ code: "DEMO-ADMIN", password: secret() })
  const reviewer = auth.create({ code: "DEMO-REVIEWER", password: secret(), role: "reviewer" }, admin)
  const operator = auth.create({ code: "DEMO-OPERATOR", password: secret(), role: "operator" }, admin)
  const employeeA = auth.create({ code: "DEMO-EMPLOYEE-A", password: secret(), role: "employee", employeeId: 1 }, admin)
  const employeeB = auth.create({ code: "DEMO-EMPLOYEE-B", password: secret(), role: "employee", employeeId: 2 }, admin)
  const cookie = user => `shoku_session=${auth.issue(user)}`
  return { workspace, auth, admin, reviewer, operator, employeeA, employeeB, cookie, payroll: new PayrollWorkspace(workspace) }
}

test("first-account setup issues a private session once, never returns password material, and rejects cross-origin setup", async () => {
  const workspace = new WorkspaceDatabase(":memory:")
  const request = client(workspace)
  try {
    assert.equal((await request("auth/session")).content.setupRequired, true)
    assert.equal((await request("auth/setup", "POST", { code: "DEMO-ADMIN", password: secret() }, { Origin: "null" })).response.status, 403)
    const password = secret()
    // Next may normalize Request.url while preserving the real incoming Host.
    const requestWithHost = client(workspace)
    const setup = await requestWithHost("auth/setup", "POST", { code: "DEMO-ADMIN", password }, { Host: "127.0.0.1", Origin: "http://127.0.0.1" })
    assert.equal(setup.response.status, 200)
    const cookie = setup.response.headers.get("set-cookie")
    assert.match(cookie, /HttpOnly/)
    assert.match(cookie, /SameSite=Strict/)
    assert.equal(setup.content.user.role, "admin")
    assert.equal("password_hash" in setup.content.user, false)
    assert.equal("salt" in setup.content.user, false)
    assert.equal((await request("auth/setup", "POST", { code: "DEMO-OTHER", password: secret() })).response.status, 409)
    const logged = await request("auth/login", "POST", { code: "demo-admin", password })
    assert.equal(logged.response.status, 200)
    const stored = workspace.db.prepare("SELECT salt,password_hash FROM local_users").get()
    assert.notEqual(stored.password_hash, password)
    assert.notEqual(stored.salt, password)
    assert.equal((await request("payroll")).response.status, 401)
    const authenticated = client(workspace, logged.response.headers.get("set-cookie").split(";")[0])
    assert.equal((await authenticated("payroll")).response.status, 200)
    assert.equal((await authenticated("auth/logout", "POST")).response.status, 200)
    assert.equal((await authenticated("payroll")).response.status, 401)
  } finally { workspace.close() }
})

test("role boundaries protect account management, salary data and another employee's slips", async () => {
  const f = fixture()
  try {
    const operator = client(f.workspace, f.cookie(f.operator))
    const reviewer = client(f.workspace, f.cookie(f.reviewer))
    const employee = client(f.workspace, f.cookie(f.employeeA))
    assert.equal((await operator("auth/users")).response.status, 403)
    assert.equal((await reviewer("payroll", "POST", { period_start: "2026-12-01", period_end: "2026-12-31" })).response.status, 403)
    assert.equal((await employee("payroll")).response.status, 403)
    assert.equal((await employee("thr")).response.status, 403)
    assert.equal((await employee("reviews?runId=1")).response.status, 403)
    assert.equal((await employee("self-service/2/acknowledge", "POST")).response.status, 404)
    assert.deepEqual((await employee("self-service")).content.slips, [])
  } finally { f.workspace.close() }
})

test("separate approval locks submitted details and gates publication and paid transitions", async () => {
  const f = fixture()
  try {
    const admin = client(f.workspace, f.cookie(f.admin))
    const reviewer = client(f.workspace, f.cookie(f.reviewer))
    const operator = client(f.workspace, f.cookie(f.operator))
    assert.equal((await admin("payroll/1/publish", "POST")).response.status, 409)
    assert.equal((await admin("reviews?runId=1", "POST", { action: "submit", note: "Synthetic review submission." })).response.status, 200)
    assert.equal((await admin("reviews?runId=1", "POST", { action: "approve", note: "" })).response.status, 403)
    assert.equal((await operator("payroll/1/refresh", "POST", {})).response.status, 409)
    assert.equal((await operator("payroll/1", "DELETE")).response.status, 409)
    const shown = (await reviewer("reviews?runId=1")).content.review
    assert.equal((await reviewer("reviews?runId=1", "POST", {
      action: "approve", note: "Synthetic independent check.",
      expectedSubmissionToken: shown.submissionToken, expectedFingerprint: shown.fingerprint,
    })).response.status, 200)
    assert.equal((await operator("payroll/1/publish", "POST")).response.status, 403)
    assert.equal((await reviewer("payroll/1/publish", "POST")).response.status, 200)
    assert.equal((await reviewer("payroll/1/mark-paid", "POST")).response.status, 200)
    assert.equal((await operator("payroll/1/components", "PUT", {})).response.status, 409)
    const history = (await admin("reviews?runId=1")).content.history
    assert.ok(history.some(event => event.action === "review-approve"))
    assert.ok(history.some(event => event.action === "mark-paid"))
  } finally { f.workspace.close() }
})

test("published employee access is scoped, acknowledgement is idempotent, and monetary correction invalidates approval", async () => {
  const f = fixture()
  try {
    const source = f.payroll.storeFor(f.operator)
    const employeeA = client(f.workspace, f.cookie(f.employeeA))
    const employeeB = client(f.workspace, f.cookie(f.employeeB))
    f.payroll.reviewAction(f.operator, 1, "submit", { note: "" })
    f.payroll.reviewAction(f.reviewer, 1, "approve", { note: "", ...expectedReview(f.payroll, f.reviewer) })
    f.payroll.storeFor(f.reviewer).transition(1, "publish")
    const slipsA = (await employeeA("self-service")).content.slips
    const slipsB = (await employeeB("self-service")).content.slips
    assert.equal(slipsA.length, 1)
    assert.equal(slipsA[0].employee_code, "DEMO-A")
    assert.equal(slipsB[0].employee_code, "DEMO-B")
    assert.equal((await employeeA(`self-service/${slipsB[0].id}/acknowledge`, "POST")).response.status, 404)
    const acknowledged = await employeeA(`self-service/${slipsA[0].id}/acknowledge`, "POST")
    assert.ok(acknowledged.content.slip.acknowledgedAt)
    await employeeA(`self-service/${slipsA[0].id}/acknowledge`, "POST")
    assert.equal(f.workspace.db.prepare("SELECT COUNT(*) AS n FROM payroll_audit WHERE action='slip-read'").get().n, 1)
    source.updateComponents(1, "payroll", { updates: [{ payroll_detail_id: slipsA[0].id, component_id: 3, amount: 12345 }] })
    assert.equal(f.payroll.overview(f.admin, 1).review.status, "draft")
    assert.deepEqual((await employeeA("self-service")).content.slips, [])
    assert.throws(() => f.payroll.storeFor(f.reviewer).transition(1, "mark-paid"), /persetujuan/)
    source.transition(1, "revert-to-draft")
    f.payroll.reviewAction(f.operator, 1, "submit", { note: "Revised synthetic bonus." })
    f.payroll.reviewAction(f.reviewer, 1, "approve", { note: "", ...expectedReview(f.payroll, f.reviewer) })
    f.payroll.storeFor(f.reviewer).transition(1, "publish")
    const revised = (await employeeA("self-service")).content.slips[0]
    assert.equal(revised.net_salary, slipsA[0].net_salary + 12345)
    assert.equal(revised.acknowledgedAt, null)
  } finally { f.workspace.close() }
})

test("rejection requires a reason and withdrawal releases the edit lock without deleting history", () => {
  const f = fixture()
  try {
    f.payroll.reviewAction(f.operator, 1, "submit", { note: "Synthetic check." })
    assert.throws(() => f.payroll.reviewAction(f.reviewer, 1, "reject", { note: "", ...expectedReview(f.payroll, f.reviewer) }), /Catatan/)
    f.payroll.reviewAction(f.reviewer, 1, "reject", { note: "Synthetic correction requested.", ...expectedReview(f.payroll, f.reviewer) })
    f.payroll.storeFor(f.operator).refresh(1)
    f.payroll.reviewAction(f.operator, 1, "submit", { note: "Synthetic resubmission." })
    f.payroll.reviewAction(f.operator, 1, "withdraw", { note: "Synthetic additional check.", ...expectedReview(f.payroll, f.operator) })
    f.payroll.storeFor(f.operator).refresh(1)
    const result = f.payroll.overview(f.admin, 1)
    assert.equal(result.review.status, "draft")
    assert.ok(result.history.some(row => row.action === "review-reject"))
    assert.ok(result.history.some(row => row.action === "review-withdrawn"))
  } finally { f.workspace.close() }
})

test("disabled accounts and password changes revoke existing sessions", async () => {
  const f = fixture()
  try {
    const staff = client(f.workspace, f.cookie(f.operator))
    f.auth.disable(f.operator.id, f.admin)
    assert.equal((await staff("payroll")).response.status, 401)
    assert.throws(() => f.auth.disable(f.admin.id, f.admin), /sedang dipakai/)
    const password = secret()
    const target = f.auth.create({ code: "DEMO-PASSWORD", role: "reviewer", password }, f.admin)
    const session = client(f.workspace, f.cookie(target))
    const changed = await session("auth/password", "POST", { currentPassword: password, newPassword: secret() })
    assert.equal(changed.response.status, 200)
    assert.equal((await session("payroll")).response.status, 401)
    assert.throws(() => f.auth.login({ code: target.code, password }), /salah/)
  } finally { f.workspace.close() }
})

test("login throttling expires and malformed/oversized/cross-site mutations fail predictably", async () => {
  let now = "2026-12-06T12:00:00.000Z"
  const workspace = new WorkspaceDatabase(":memory:", () => now)
  try {
    const auth = new LocalAuthentication(workspace)
    const password = secret()
    auth.create({ code: "DEMO-ADMIN", password })
    for (let n = 0; n < 5; n++) assert.throws(() => auth.login({ code: "DEMO-ADMIN", password: secret() }), /salah/)
    assert.throws(() => auth.login({ code: "DEMO-ADMIN", password }), /Terlalu banyak/)
    now = "2026-12-06T12:06:00.000Z"
    assert.equal(auth.login({ code: "DEMO-ADMIN", password }).role, "admin")
    const request = client(workspace)
    assert.equal((await request("auth/login", "POST", [1])).response.status, 400)
    assert.equal((await request("auth/login", "POST", { code: "DEMO-ADMIN", password: "x".repeat(65000) })).response.status, 413)
    assert.equal((await request("auth/login", "POST", { code: "DEMO-ADMIN", password }, { "Sec-Fetch-Site": "cross-site" })).response.status, 403)
  } finally { workspace.close() }
})

function child(path, cookie, start) {
  const source = `
    import { readFileSync } from 'node:fs';
    import { WorkspaceDatabase } from ${JSON.stringify(new URL("../lib/workspace-db.ts", import.meta.url).href)};
    import { LocalAuthentication } from ${JSON.stringify(new URL("../lib/local-auth.ts", import.meta.url).href)};
    import { PayrollWorkspace } from ${JSON.stringify(new URL("../lib/payroll-workspace.ts", import.meta.url).href)};
    const input=JSON.parse(readFileSync(0,'utf8'));
    const db=new WorkspaceDatabase(input.path);
    const actor=new LocalAuthentication(db).current(new Request('http://localhost',{headers:{cookie:input.cookie}}));
    const source=new PayrollWorkspace(db).storeFor(actor);
    source.create('payroll',input.start,input.start);
    process.stdout.write(JSON.stringify(source.list().length));
    db.close();
  `
  return new Promise((resolve, reject) => {
    const process = spawn(globalThis.process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "-e", source])
    let output = ""
    let errors = ""
    process.stdout.on("data", value => { output += value })
    process.stderr.on("data", value => { errors += value })
    process.on("error", reject)
    process.on("close", code => code === 0 ? resolve(JSON.parse(output)) : reject(new Error(errors)))
    process.stdin.end(JSON.stringify({ path, cookie, start }))
  })
}

test("independent processes retain concurrent writes and sessions, review and state survive restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "shoku-review-"))
  const path = join(directory, "workspace.sqlite")
  const f = fixture(path)
  let reopened
  try {
    const cookie = f.cookie(f.operator)
    f.payroll.reviewAction(f.operator, 1, "submit", { note: "Synthetic durable review." })
    f.payroll.reviewAction(f.reviewer, 1, "approve", { note: "", ...expectedReview(f.payroll, f.reviewer) })
    await Promise.all([child(path, cookie, "2026-12-01"), child(path, cookie, "2026-12-02")])
    f.workspace.close()
    reopened = new WorkspaceDatabase(path)
    const auth = new LocalAuthentication(reopened)
    const actor = auth.current(new Request("http://localhost", { headers: { cookie } }))
    const payroll = new PayrollWorkspace(reopened)
    assert.equal(payroll.storeFor(actor).list().length, 5)
    assert.equal(payroll.overview(f.admin, 1).review.status, "approved")
    assert.equal(reopened.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok")
  } finally {
    if (reopened) reopened.close()
    else f.workspace.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test("admin password reset needs confirmation, revokes sessions and activation never restores old sessions", async () => {
  const workspace = new WorkspaceDatabase(":memory:")
  try {
    const auth = new LocalAuthentication(workspace)
    const adminPassword = secret()
    const admin = auth.create({ code: "DEMO-ADMIN", password: adminPassword })
    const original = secret()
    const target = auth.create({ code: "DEMO-TARGET", password: original, role: "reviewer" }, admin)
    const cookie = `shoku_session=${auth.issue(target)}`
    assert.throws(() => auth.resetPassword(target.id, admin, { adminPassword: secret(), newPassword: secret() }), /Konfirmasi/)
    assert.throws(() => auth.resetPassword(admin.id, admin, { adminPassword, newPassword: secret() }), /sendiri/)
    const next = secret()
    auth.resetPassword(target.id, admin, { adminPassword, newPassword: next })
    assert.equal(auth.current(new Request("http://localhost", { headers: { cookie } }), false), null)
    assert.throws(() => auth.login({ code: target.code, password: original }), /salah/)
    assert.equal(auth.login({ code: target.code, password: next }).id, target.id)
    auth.disable(target.id, admin)
    assert.throws(() => auth.login({ code: target.code, password: next }), /salah/)
    auth.activate(target.id, admin)
    assert.equal(auth.login({ code: target.code, password: next }).id, target.id)
    assert.equal(auth.current(new Request("http://localhost", { headers: { cookie } }), false), null)
  } finally { workspace.close() }
})


test("new persistent runs display their recorded creator instead of the legacy fixture label", () => {
  const f = fixture()
  try {
    const run = f.payroll.storeFor(f.operator).create("payroll", "2026-12-01", "2026-12-31")
    const listed = f.payroll.storeFor(f.reviewer).list().find(item => item.id === run.id)
    assert.equal(listed.created_by, f.operator.id)
    assert.equal(listed.created_by_name, f.operator.code)
    assert.equal(f.payroll.overview(f.reviewer, run.id).run.created_by_name, f.operator.code)
  } finally { f.workspace.close() }
})

test("stale A approval, rejection and withdrawal cannot mutate unseen resubmission B", async () => {
  const f = fixture()
  try {
    f.payroll.reviewAction(f.operator, 1, "submit", { note: "Synthetic submission A." })
    const shownA = expectedReview(f.payroll, f.reviewer)
    f.payroll.reviewAction(f.operator, 1, "withdraw", { note: "Synthetic correction.", ...shownA })
    const entry = f.payroll.storeFor(f.operator).details(1).details[0]
    f.payroll.storeFor(f.operator).updateComponents(1, "payroll", {
      updates: [{ payroll_detail_id: entry.id, component_id: 3, amount: 23456 }],
    })
    f.payroll.reviewAction(f.operator, 1, "submit", { note: "Synthetic submission B." })
    const shownB = expectedReview(f.payroll, f.reviewer)
    assert.notEqual(shownB.expectedSubmissionToken, shownA.expectedSubmissionToken)
    assert.notEqual(shownB.expectedFingerprint, shownA.expectedFingerprint)
    const before = f.payroll.overview(f.reviewer, 1)
    const auditCount = f.workspace.db.prepare("SELECT COUNT(*) AS n FROM payroll_audit").get().n
    const reviewer = client(f.workspace, f.cookie(f.reviewer))
    const operator = client(f.workspace, f.cookie(f.operator))
    for (const action of ["approve", "reject"]) {
      const result = await reviewer("reviews?runId=1", "POST", {
        action, note: "Synthetic stale decision.", ...shownA,
      })
      assert.equal(result.response.status, 409)
    }
    const withdrawal = await operator("reviews?runId=1", "POST", {
      action: "withdraw", note: "Synthetic stale withdrawal.", ...shownA,
    })
    assert.equal(withdrawal.response.status, 409)
    assert.deepEqual(f.payroll.overview(f.reviewer, 1), before)
    assert.equal(f.workspace.db.prepare("SELECT COUNT(*) AS n FROM payroll_audit").get().n, auditCount)
    assert.equal(f.workspace.db.prepare("SELECT COUNT(*) AS n FROM payroll_audit WHERE action='review-approve'").get().n, 0)
    assert.equal((await reviewer("reviews?runId=1", "POST", { action: "approve", note: "" })).response.status, 409)
    assert.equal((await reviewer("reviews?runId=1", "POST", {
      action: "approve", note: "Synthetic fresh decision.", ...shownB,
    })).response.status, 200)
  } finally { f.workspace.close() }
})

test("identical-amount resubmission has a fresh token and rejects stale decisions and fingerprint/token mixing", () => {
  const f = fixture()
  try {
    f.payroll.reviewAction(f.operator, 1, "submit", { note: "Synthetic submission A." })
    const shownA = expectedReview(f.payroll, f.reviewer)
    f.payroll.reviewAction(f.operator, 1, "withdraw", { note: "Synthetic resubmission.", ...shownA })
    f.payroll.reviewAction(f.operator, 1, "submit", { note: "Synthetic submission B, unchanged amounts." })
    const shownB = expectedReview(f.payroll, f.reviewer)
    assert.equal(shownB.expectedFingerprint, shownA.expectedFingerprint)
    assert.notEqual(shownB.expectedSubmissionToken, shownA.expectedSubmissionToken)
    const before = f.payroll.overview(f.reviewer, 1)
    for (const action of ["approve", "reject"]) {
      assert.throws(() => f.payroll.reviewAction(f.reviewer, 1, action, { note: "Synthetic stale decision.", ...shownA }), error => error.status === 409)
    }
    assert.throws(() => f.payroll.reviewAction(f.operator, 1, "withdraw", { note: "Synthetic stale withdrawal.", ...shownA }), error => error.status === 409)
    assert.throws(() => f.payroll.reviewAction(f.reviewer, 1, "approve", {
      note: "", ...shownB, expectedFingerprint: "0".repeat(64),
    }), error => error.status === 409)
    assert.deepEqual(f.payroll.overview(f.reviewer, 1), before)
    f.payroll.reviewAction(f.reviewer, 1, "approve", { note: "Synthetic shown B approved.", ...shownB })
    assert.equal(f.payroll.overview(f.reviewer, 1).review.status, "approved")
  } finally { f.workspace.close() }
})

test("existing SQLite review schema upgrades atomically and requires a fresh view after migration", () => {
  const directory = mkdtempSync(join(tmpdir(), "shoku-review-upgrade-"))
  const path = join(directory, "workspace.sqlite")
  const f = fixture(path)
  let reopened
  try {
    f.payroll.reviewAction(f.operator, 1, "submit", { note: "Synthetic legacy submission." })
    const oldView = expectedReview(f.payroll, f.reviewer)
    f.workspace.db.exec("ALTER TABLE payroll_reviews DROP COLUMN submission_token")
    f.workspace.close()
    reopened = new WorkspaceDatabase(path)
    const payroll = new PayrollWorkspace(reopened)
    const fresh = expectedReview(payroll, f.reviewer)
    assert.match(fresh.expectedSubmissionToken, /^[a-f0-9-]{36}$/)
    assert.equal(fresh.expectedFingerprint, oldView.expectedFingerprint)
    assert.notEqual(fresh.expectedSubmissionToken, oldView.expectedSubmissionToken)
    assert.throws(() => payroll.reviewAction(f.reviewer, 1, "approve", { note: "", ...oldView }), error => error.status === 409)
    payroll.reviewAction(f.reviewer, 1, "approve", { note: "", ...fresh })
    assert.equal(payroll.overview(f.reviewer, 1).review.status, "approved")
    assert.equal(reopened.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok")
  } finally {
    if (reopened) reopened.close()
    else f.workspace.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
