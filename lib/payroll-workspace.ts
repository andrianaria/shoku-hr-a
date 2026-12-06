import { createHash, randomUUID } from "node:crypto"
import { DemoPayrollError, DemoPayrollStore, positiveId } from "./demo-payroll.ts"
import type { PayrollSnapshot } from "./demo-payroll.ts"
import {
  WorkspaceDatabase, workspaceDatabase, requireRole,
  requestPayload, sameOrigin, failureResponse, jsonResponse,
} from "./workspace-db.ts"
import type { LocalUser } from "./workspace-db.ts"
import { LocalAuthentication } from "./local-auth.ts"

type ReviewRow = {
  run_id: number
  status: "draft" | "submitted" | "approved" | "rejected"
  fingerprint: string
  submission_token: string | null
  submitted_by: number | null
  submitted_at: string | null
  decided_by: number | null
  decided_at: string | null
  comment: string
}

const readMethods = new Set(["list", "details", "thrSlips", "components", "exportRows"])
const writeMethods = new Set(["create", "transition", "delete", "refresh", "updateComponents"])

function reviewNote(value: unknown, required = false) {
  if (typeof value !== "string" || value.trim().length > 1000 || (required && value.trim().length < 3)) {
    throw new DemoPayrollError("Catatan harus berisi 3–1000 karakter")
  }
  return value.trim()
}

function fingerprint(source: DemoPayrollStore, runId: number) {
  const run = source.snapshot().runs.find(item => item.id === runId)
  if (!run) throw new DemoPayrollError("Penggajian tidak ditemukan", 404)
  return createHash("sha256").update(JSON.stringify({
    id: run.id,
    type: run.type,
    start: run.period_start,
    end: run.period_end,
    entries: run.entries,
  })).digest("hex")
}

export class PayrollWorkspace {
  readonly workspace: WorkspaceDatabase

  constructor(workspace = workspaceDatabase()) {
    this.workspace = workspace
    this.workspace.transaction(() => {
      if (!this.workspace.db.prepare("SELECT id FROM payroll_state WHERE id=1").get()) {
        this.save(new DemoPayrollStore())
      }
    })
  }

  private load() {
    const row = this.workspace.db.prepare("SELECT snapshot FROM payroll_state WHERE id=1").get() as { snapshot: string }
    return new DemoPayrollStore(JSON.parse(row.snapshot) as PayrollSnapshot)
  }

  private save(source: DemoPayrollStore) {
    this.workspace.db.prepare(`INSERT INTO payroll_state VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot,updated_at=excluded.updated_at`)
      .run(JSON.stringify(source.snapshot()), this.workspace.clock())
  }

  private review(runId: number) {
    return this.workspace.db.prepare("SELECT * FROM payroll_reviews WHERE run_id=?").get(runId) as ReviewRow | undefined
  }

  private assertApproval(source: DemoPayrollStore, runId: number) {
    const review = this.review(runId)
    if (review?.status !== "approved" || review.fingerprint !== fingerprint(source, runId)) {
      throw new DemoPayrollError("Penggajian perlu persetujuan terpisah atas rincian terbaru sebelum diterbitkan atau dibayar", 409)
    }
  }

  private assertSeenSubmission(review: ReviewRow, input: Record<string, unknown>, currentFingerprint: string) {
    if (!review.submission_token || input.expectedSubmissionToken !== review.submission_token
      || input.expectedFingerprint !== review.fingerprint || currentFingerprint !== review.fingerprint) {
      throw new DemoPayrollError("Pengajuan berubah sejak layar ini dimuat. Muat ulang peninjauan sebelum mengambil keputusan", 409)
    }
  }

  private invalidate(runId: number, actor: LocalUser) {
    const previous = this.review(runId)
    if (previous && previous.status !== "draft") {
      this.workspace.db.prepare(`UPDATE payroll_reviews SET status='draft',submitted_by=NULL,
        submitted_at=NULL,decided_by=NULL,decided_at=NULL,comment='',submission_token=NULL WHERE run_id=?`).run(runId)
      this.workspace.audit(actor, runId, "review-invalidated", "Perubahan rincian membatalkan persetujuan sebelumnya.")
    }
  }

  storeFor(actor: LocalUser): DemoPayrollStore {
    const repository = this
    return new Proxy(new DemoPayrollStore(), {
      get(target, property, receiver) {
        if (typeof property === "string" && (readMethods.has(property) || writeMethods.has(property))) {
          return (...args: unknown[]) => repository.invoke(actor, property, args)
        }
        return Reflect.get(target, property, receiver)
      },
    })
  }

  private creator<T extends { id: number }>(run: T) {
    const actor = this.workspace.db.prepare(`SELECT a.actor_id,u.code FROM payroll_audit a
      JOIN local_users u ON u.id=a.actor_id WHERE a.run_id=? AND a.action='create'
      ORDER BY a.id LIMIT 1`).get(run.id) as { actor_id: number; code: string } | undefined
    return actor ? { ...run, created_by: actor.actor_id, created_by_name: actor.code } : run
  }

  private invoke(actor: LocalUser, method: string, args: unknown[]) {
    requireRole(actor, ["admin", "operator", "reviewer"])
    return this.workspace.transaction(() => {
      const source = this.load()
      if (readMethods.has(method)) {
        const result = Reflect.apply(Reflect.get(source, method), source, args)
        if (method === "list") return (result as ReturnType<DemoPayrollStore["list"]>).map(run => this.creator(run))
        if (method === "details") {
          const detail = result as ReturnType<DemoPayrollStore["details"]>
          return { ...detail, run: this.creator(detail.run) }
        }
        return result
      }
      let runId = method === "create" ? null : positiveId(args[0])
      if (method === "transition") {
        const action = args[1]
        if (["publish", "process", "mark-paid"].includes(String(action))) {
          requireRole(actor, ["admin", "reviewer"])
          this.assertApproval(source, runId!)
        } else {
          requireRole(actor, ["admin", "operator"])
        }
      } else {
        requireRole(actor, ["admin", "operator"])
      }
      if (runId !== null && method !== "transition" && this.review(runId)?.status === "submitted") {
        throw new DemoPayrollError("Tarik pengajuan peninjauan sebelum mengubah rincian", 409)
      }
      const before = JSON.stringify(source.snapshot())
      const result = Reflect.apply(Reflect.get(source, method), source, args)
      if (before === JSON.stringify(source.snapshot())) return result
      if (method === "create") runId = (result as { id: number }).id
      const monetaryChange = ["refresh", "updateComponents", "delete"].includes(method)
      if (runId !== null && (monetaryChange || (method === "transition" && args[1] === "revert-to-draft"))) {
        this.invalidate(runId, actor)
      }
      this.save(source)
      this.workspace.audit(actor, runId, method === "transition" ? String(args[1]) : method,
        method === "transition" ? `Status penggajian: ${String(args[1])}.` : `Perubahan penggajian: ${method}.`)
      return result
    })
  }

  overview(actor: LocalUser, runId: number) {
    requireRole(actor, ["admin", "operator", "reviewer"])
    return this.workspace.transaction(() => {
      const source = this.load()
      const detail = source.details(runId)
      const review = this.review(runId)
      const history = this.workspace.db.prepare(`SELECT a.id,a.action,a.summary,a.created_at,u.code AS actor_code
        FROM payroll_audit a JOIN local_users u ON u.id=a.actor_id
        WHERE a.run_id=? ORDER BY a.id DESC LIMIT 100`).all(runId)
      return {
        ...detail,
        run: this.creator(detail.run),
        breakdown: source.snapshot().runs.find(run => run.id === runId)!.entries.map(entry => ({
          id: entry.id,
          employeeCode: entry.employee.code,
          lines: [...entry.components, ...entry.customComponents].map(item => ({
            name: item.name, type: item.type, amount: item.amount,
          })),
        })),
        review: review ? {
          status: review.status,
          submissionToken: review.submission_token,
          fingerprint: fingerprint(source, runId),
          submittedBy: review.submitted_by,
          submittedAt: review.submitted_at,
          decidedBy: review.decided_by,
          decidedAt: review.decided_at,
          comment: review.comment,
          current: review.fingerprint === fingerprint(source, runId),
        } : { status: "draft", current: false, submissionToken: null, fingerprint: fingerprint(source, runId) },
        history,
      }
    })
  }

  reviewAction(actor: LocalUser, runId: number, action: unknown, input: Record<string, unknown>) {
    requireRole(actor, ["admin", "operator", "reviewer"])
    return this.workspace.transaction(() => {
      const source = this.load()
      const run = source.details(runId).run
      const existing = this.review(runId)
      const digest = fingerprint(source, runId)
      if (action === "comment") {
        this.workspace.audit(actor, runId, "comment", reviewNote(input.note, true))
      } else if (action === "submit") {
        requireRole(actor, ["admin", "operator"])
        if (run.status !== "draft") throw new DemoPayrollError("Kembalikan penggajian ke draf sebelum mengajukan peninjauan", 409)
        if (existing?.status === "submitted") throw new DemoPayrollError("Penggajian sudah menunggu peninjauan", 409)
        const note = reviewNote(input.note ?? "")
        const submissionToken = randomUUID()
        this.workspace.db.prepare(`INSERT INTO payroll_reviews(run_id,status,fingerprint,submitted_by,submitted_at,decided_by,decided_at,comment,submission_token)
          VALUES(?,'submitted',?,?,?,NULL,NULL,?,?)
          ON CONFLICT(run_id) DO UPDATE SET status='submitted',fingerprint=excluded.fingerprint,
          submitted_by=excluded.submitted_by,submitted_at=excluded.submitted_at,
          decided_by=NULL,decided_at=NULL,comment=excluded.comment,submission_token=excluded.submission_token`)
          .run(runId, digest, actor.id, this.workspace.clock(), note, submissionToken)
        this.workspace.audit(actor, runId, "review-submitted", note || "Rincian terbaru diajukan untuk peninjauan.")
      } else if (action === "withdraw") {
        requireRole(actor, ["admin", "operator"])
        if (existing?.status !== "submitted") throw new DemoPayrollError("Tidak ada pengajuan aktif", 409)
        if (existing.submitted_by !== actor.id && actor.role !== "admin") throw new DemoPayrollError("Hanya pengaju atau admin yang dapat menarik pengajuan", 403)
        this.assertSeenSubmission(existing, input, digest)
        const result = this.workspace.db.prepare(`UPDATE payroll_reviews SET status='draft',submission_token=NULL
          WHERE run_id=? AND status='submitted' AND submission_token=? AND fingerprint=?`)
          .run(runId, existing.submission_token, existing.fingerprint)
        if (Number(result.changes) !== 1) throw new DemoPayrollError("Pengajuan telah berubah. Muat ulang peninjauan", 409)
        this.workspace.audit(actor, runId, "review-withdrawn", reviewNote(input.note ?? "") || "Pengajuan ditarik untuk diperbaiki.")
      } else if (action === "approve" || action === "reject") {
        requireRole(actor, ["admin", "reviewer"])
        if (existing?.status !== "submitted") throw new DemoPayrollError("Penggajian belum diajukan untuk ditinjau", 409)
        if (existing.submitted_by === actor.id) throw new DemoPayrollError("Pengaju tidak dapat menyetujui atau menolak pengajuannya sendiri", 403)
        this.assertSeenSubmission(existing, input, digest)
        const note = reviewNote(input.note ?? "", action === "reject")
        const result = this.workspace.db.prepare(`UPDATE payroll_reviews SET status=?,decided_by=?,decided_at=?,comment=?
          WHERE run_id=? AND status='submitted' AND submission_token=? AND fingerprint=?`)
          .run(action === "approve" ? "approved" : "rejected", actor.id, this.workspace.clock(), note,
            runId, existing.submission_token, existing.fingerprint)
        if (Number(result.changes) !== 1) throw new DemoPayrollError("Pengajuan telah berubah. Muat ulang peninjauan", 409)
        this.workspace.audit(actor, runId, `review-${action}`, note || "Rincian disetujui oleh peninjau terpisah.")
      } else {
        throw new DemoPayrollError("Tindakan peninjauan tidak ditemukan", 404)
      }
      return this.overview(actor, runId)
    })
  }

  selfService(actor: LocalUser) {
    requireRole(actor, ["employee"])
    const source = this.load()
    return source.snapshot().runs.flatMap(run => {
      if (run.status === "draft") return []
      const approval = this.review(run.id)
      const digest = fingerprint(source, run.id)
      if (approval?.status !== "approved" || approval.fingerprint !== digest) return []
      const entry = run.entries.find(item => item.employee.id === actor.employeeId)
      if (!entry) return []
      const summary = source.details(run.id)
      const detail = [...summary.details, ...summary.thrSlips].find(item => item.id === entry.id)!
      const acknowledgement = this.workspace.db.prepare(`SELECT acknowledged_at FROM slip_acknowledgements
        WHERE entry_id=? AND employee_id=? AND fingerprint=?`).get(entry.id, actor.employeeId!, digest) as { acknowledged_at: string } | undefined
      return [{
        ...detail,
        runId: run.id,
        type: run.type,
        periodStart: run.period_start,
        periodEnd: run.period_end,
        runStatus: run.status,
        components: [...entry.components, ...entry.customComponents].map(item => ({ name: item.name, type: item.type, amount: item.amount })),
        acknowledgedAt: acknowledgement?.acknowledged_at ?? null,
      }]
    })
  }

  acknowledge(actor: LocalUser, entryId: number) {
    requireRole(actor, ["employee"])
    return this.workspace.transaction(() => {
      const slip = this.selfService(actor).find(item => item.id === entryId)
      if (!slip) throw new DemoPayrollError("Slip tidak ditemukan atau belum tersedia untuk akun ini", 404)
      if (!slip.acknowledgedAt) {
        const digest = fingerprint(this.load(), slip.runId)
        this.workspace.db.prepare(`INSERT INTO slip_acknowledgements VALUES(?,?,?,?)
          ON CONFLICT(entry_id,employee_id) DO UPDATE SET fingerprint=excluded.fingerprint,
          acknowledged_at=excluded.acknowledged_at`).run(entryId, actor.employeeId!, digest, this.workspace.clock())
        this.workspace.audit(actor, slip.runId, "slip-read", `Slip karyawan sintetis ${actor.employeeId} ditandai sudah dibaca.`)
      }
      return this.selfService(actor).find(item => item.id === entryId)
    })
  }
}

export async function handleReviewRequest(request: Request, workspace = workspaceDatabase()): Promise<Response> {
  try {
    sameOrigin(request)
    const actor = new LocalAuthentication(workspace).current(request)!
    const source = new PayrollWorkspace(workspace)
    const url = new URL(request.url)
    if (url.pathname.startsWith("/api/self-service")) {
      if (request.method === "GET" && url.pathname === "/api/self-service") return jsonResponse({ slips: source.selfService(actor) })
      const match = /^\/api\/self-service\/(\d+)\/acknowledge$/.exec(url.pathname)
      if (request.method === "POST" && match) return jsonResponse({ slip: source.acknowledge(actor, positiveId(match[1])) })
    }
    if (url.pathname === "/api/reviews") {
      const runId = positiveId(url.searchParams.get("runId"))
      if (request.method === "GET") return jsonResponse(source.overview(actor, runId))
      if (request.method === "POST") {
        const input = await requestPayload(request)
        return jsonResponse(source.reviewAction(actor, runId, input.action, input))
      }
    }
    return jsonResponse({ error: "Endpoint tidak ditemukan" }, 404)
  } catch (error) {
    return failureResponse(error)
  }
}
