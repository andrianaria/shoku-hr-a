import { DemoPayrollError, positiveId } from "./demo-payroll.ts"
import { PayrollWorkspace } from "./payroll-workspace.ts"
import { LocalAuthentication } from "./local-auth.ts"
import {
  WorkspaceDatabase, workspaceDatabase, requireRole,
  sameOrigin, requestPayload, jsonResponse, failureResponse,
} from "./workspace-db.ts"
import type { LocalUser } from "./workspace-db.ts"

type CaseStatus = "open" | "in_review" | "waiting_employee" | "resolved"
type CaseTopic = "component" | "payment" | "period" | "other"
type SlipSnapshot = {
  employeeCode: string
  employeeName: string
  periodStart: string
  periodEnd: string
  type: string
  netSalary: number
  components: { name: string; type: string; amount: number }[]
}
type CaseRow = {
  id: number
  run_id: number
  entry_id: number
  employee_id: number
  topic: CaseTopic
  status: CaseStatus
  snapshot: string
  assignee_id: number | null
  created_by: number
  version: number
  created_at: string
  updated_at: string
  resolved_at: string | null
  resolution: string
}

const states: CaseStatus[] = ["open", "in_review", "waiting_employee", "resolved"]
const topics: CaseTopic[] = ["component", "payment", "period", "other"]

function caseText(value: unknown, label = "Catatan") {
  if (typeof value !== "string" || value.trim().length < 3 || value.trim().length > 1000
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
    throw new DemoPayrollError(`${label} harus berisi 3–1000 karakter teks`)
  }
  return value.trim()
}

export class PayslipCases {
  readonly workspace: WorkspaceDatabase

  constructor(workspace = workspaceDatabase()) {
    this.workspace = workspace
  }

  private row(actor: LocalUser, id: number) {
    const row = this.workspace.db.prepare("SELECT * FROM payslip_cases WHERE id=?").get(id) as CaseRow | undefined
    if (!row || (actor.role === "employee" && row.employee_id !== actor.employeeId)) {
      throw new DemoPayrollError("Pertanyaan slip tidak ditemukan", 404)
    }
    requireRole(actor, ["admin", "operator", "reviewer", "employee"])
    return row
  }

  private summary(row: CaseRow) {
    const snapshot = JSON.parse(row.snapshot) as SlipSnapshot
    const assignee = row.assignee_id
      ? this.workspace.db.prepare("SELECT id,code,active FROM local_users WHERE id=?").get(row.assignee_id)
      : null
    return {
      id: row.id,
      runId: row.run_id,
      entryId: row.entry_id,
      employeeId: row.employee_id,
      topic: row.topic,
      status: row.status,
      version: row.version,
      snapshot,
      assignee,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      resolvedAt: row.resolved_at,
      resolution: row.resolution,
    }
  }

  list(actor: LocalUser, query: URLSearchParams) {
    requireRole(actor, ["admin", "operator", "reviewer", "employee"])
    const status = query.get("status")
    if (status && !states.includes(status as CaseStatus)) throw new DemoPayrollError("Status pertanyaan tidak valid")
    const mine = query.get("mine") === "true"
    const topic = query.get("topic")
    if (topic && !topics.includes(topic as CaseTopic)) throw new DemoPayrollError("Topik filter tidak valid")
    const search = query.get("search")?.trim().toUpperCase() ?? ""
    if (search.length > 40 || !/^[A-Z0-9-]*$/.test(search)) throw new DemoPayrollError("Pencarian menggunakan kode karyawan sintetis")
    const page = positiveId(query.get("page") ?? "1")
    const limit = positiveId(query.get("limit") ?? "20")
    if (limit > 50) throw new DemoPayrollError("Ukuran halaman maksimal 50 pertanyaan")
    const source = actor.role === "employee"
      ? this.workspace.db.prepare("SELECT * FROM payslip_cases WHERE employee_id=? ORDER BY updated_at DESC,id DESC").all(actor.employeeId!)
      : this.workspace.db.prepare("SELECT * FROM payslip_cases ORDER BY updated_at DESC,id DESC").all()
    const all = (source as CaseRow[]).map(row => this.summary(row))
    const filtered = all.filter(row => (!status || row.status === status)
      && (!mine || row.assignee?.id === actor.id) && (!topic || row.topic === topic)
      && (!search || row.snapshot.employeeCode.includes(search)))
    const cases = filtered.slice((page - 1) * limit, page * limit)
    return {
      cases,
      pagination: { page, limit, total: filtered.length, pages: Math.max(1, Math.ceil(filtered.length / limit)) },
      summary: {
        open: all.filter(row => row.status === "open").length,
        inReview: all.filter(row => row.status === "in_review").length,
        waitingEmployee: all.filter(row => row.status === "waiting_employee").length,
        resolved: all.filter(row => row.status === "resolved").length,
        unassigned: all.filter(row => row.status !== "resolved" && !row.assignee).length,
        assignedToMe: all.filter(row => row.status !== "resolved" && row.assignee?.id === actor.id).length,
      },
    }
  }

  detail(actor: LocalUser, id: number) {
    const row = this.row(actor, id)
    const messages = this.workspace.db.prepare(`SELECT m.id,m.kind,m.body,m.created_at,u.code AS actor_code,u.role AS actor_role
      FROM payslip_case_messages m JOIN local_users u ON u.id=m.actor_id
      WHERE m.case_id=? ORDER BY m.id`).all(id)
    return { ...this.summary(row), messages }
  }

  assignees(actor: LocalUser) {
    requireRole(actor, ["admin", "operator", "reviewer"])
    return this.workspace.db.prepare("SELECT id,code FROM local_users WHERE active=1 AND role IN ('admin','reviewer') ORDER BY code").all()
  }

  workload(actor: LocalUser) {
    requireRole(actor, ["admin", "operator", "reviewer"])
    const now = Date.parse(this.workspace.clock())
    const all = this.workspace.db.prepare("SELECT * FROM payslip_cases").all() as CaseRow[]
    const groups = new Map<number, {
      id: number; code: string; active: boolean; open: number; inReview: number;
      waitingEmployee: number; resolved: number; stale: number; oldestDays: number;
      resolutionHours: number;
    }>()
    const people = this.workspace.db.prepare("SELECT id,code,active FROM local_users WHERE role IN ('admin','reviewer')").all()
    for (const person of people) {
      groups.set(Number(person.id), {
        id: Number(person.id), code: String(person.code), active: Boolean(person.active),
        open: 0, inReview: 0, waitingEmployee: 0, resolved: 0,
        stale: 0, oldestDays: 0, resolutionHours: 0,
      })
    }
    groups.set(0, {
      id: 0, code: "Belum ditetapkan", active: true,
      open: 0, inReview: 0, waitingEmployee: 0, resolved: 0,
      stale: 0, oldestDays: 0, resolutionHours: 0,
    })
    for (const row of all) {
      const group = groups.get(row.assignee_id ?? 0)!
      if (row.status === "resolved") {
        group.resolved += 1
        group.resolutionHours += Math.max(0, (Date.parse(row.resolved_at!) - Date.parse(row.created_at)) / 3_600_000)
      } else {
        const age = Math.max(0, Math.floor((now - Date.parse(row.created_at)) / 86_400_000))
        const idle = Math.max(0, Math.floor((now - Date.parse(row.updated_at)) / 86_400_000))
        group.oldestDays = Math.max(group.oldestDays, age)
        if (idle >= 3) group.stale += 1
        if (row.status === "open") group.open += 1
        if (row.status === "in_review") group.inReview += 1
        if (row.status === "waiting_employee") group.waitingEmployee += 1
      }
    }
    const rows = [...groups.values()].map(group => ({
      ...group,
      activeCases: group.open + group.inReview + group.waitingEmployee,
      averageResolutionHours: group.resolved ? Math.round(group.resolutionHours / group.resolved * 10) / 10 : null,
    }))
    rows.sort((a, b) => b.stale - a.stale || b.activeCases - a.activeCases || a.code.localeCompare(b.code))
    return {
      asOf: this.workspace.clock(),
      staleAfterDays: 3,
      rows,
      summary: {
        active: rows.reduce((sum, row) => sum + row.activeCases, 0),
        stale: rows.reduce((sum, row) => sum + row.stale, 0),
        unassigned: groups.get(0)!.open + groups.get(0)!.inReview + groups.get(0)!.waitingEmployee,
        resolved: rows.reduce((sum, row) => sum + row.resolved, 0),
      },
    }
  }

  export(actor: LocalUser, id: number) {
    const detail = this.detail(actor, id)
    const cell = (value: unknown) => {
      let text = String(value ?? "")
      if (typeof value === "string" && /^\s*[=+@-]/.test(text)) text = `'${text}`
      return `"${text.replaceAll('"', '""')}"`
    }
    const rows: unknown[][] = [
      ["record", "reference", "actor", "action", "recorded_at", "description", "amount_idr", "component_type"],
      ["case", detail.id, detail.snapshot.employeeCode, detail.status, detail.createdAt, topics.includes(detail.topic) ? detail.topic : "", "", ""],
      ["period", detail.runId, "", detail.snapshot.type, "", `${detail.snapshot.periodStart} / ${detail.snapshot.periodEnd}`, "", ""],
      ["snapshot", detail.entryId, detail.snapshot.employeeCode, "net_salary", "", "Salary when question opened", detail.snapshot.netSalary, ""],
      ["assignee", detail.id, detail.assignee?.code ?? "", "", detail.updatedAt, detail.resolution, "", ""],
    ]
    detail.snapshot.components.forEach(component => {
      rows.push(["component", detail.entryId, "", "snapshot", "", component.name, component.amount, component.type])
    })
    for (const message of detail.messages) {
      rows.push(["message", message.id, message.actor_code, message.kind, message.created_at, message.body, "", ""])
    }
    return {
      filename: `shoku-slip-question-${id}.csv`,
      content: "\uFEFF" + rows.map(row => row.map(cell).join(",")).join("\r\n"),
    }
  }

  private message(actor: LocalUser, row: CaseRow, kind: string, text: string) {
    this.workspace.db.prepare(`INSERT INTO payslip_case_messages(case_id,actor_id,kind,body,created_at)
      VALUES(?,?,?,?,?)`).run(row.id, actor.id, kind, text, this.workspace.clock())
    this.workspace.audit(actor, row.run_id, `case-${kind}`, `Pertanyaan slip #${row.id}: ${text}`)
  }

  private version(row: CaseRow, input: Record<string, unknown>) {
    if (positiveId(input.version) !== row.version) {
      throw new DemoPayrollError("Pertanyaan sudah berubah. Muat ulang sebelum menyimpan", 409)
    }
  }

  private bump(id: number) {
    this.workspace.db.prepare("UPDATE payslip_cases SET version=version+1,updated_at=? WHERE id=?")
      .run(this.workspace.clock(), id)
  }

  private canManage(actor: LocalUser, row: CaseRow) {
    requireRole(actor, ["admin", "reviewer"])
    if (actor.role !== "admin" && row.assignee_id !== actor.id) {
      throw new DemoPayrollError("Ambil penanganan pertanyaan ini terlebih dahulu", 403)
    }
  }

  create(actor: LocalUser, input: Record<string, unknown>) {
    requireRole(actor, ["employee"])
    const entryId = positiveId(input.entryId)
    const topic = input.topic as CaseTopic
    if (!topics.includes(topic)) throw new DemoPayrollError("Topik pertanyaan tidak valid")
    const body = caseText(input.body, "Pertanyaan")
    return this.workspace.transaction(() => {
      const slip = new PayrollWorkspace(this.workspace).selfService(actor).find(item => item.id === entryId)
      if (!slip) throw new DemoPayrollError("Slip belum tersedia untuk akun ini", 404)
      const duplicate = this.workspace.db.prepare("SELECT id FROM payslip_cases WHERE entry_id=? AND employee_id=? AND topic=? AND status<>'resolved'")
        .get(entryId, actor.employeeId!, topic)
      if (duplicate) throw new DemoPayrollError("Sudah ada pertanyaan aktif untuk slip dan topik ini", 409)
      const snapshot: SlipSnapshot = {
        employeeCode: slip.employee_code,
        employeeName: slip.employee_name,
        periodStart: slip.periodStart,
        periodEnd: slip.periodEnd,
        type: slip.type,
        netSalary: slip.net_salary,
        components: slip.components,
      }
      const now = this.workspace.clock()
      const result = this.workspace.db.prepare(`INSERT INTO payslip_cases(run_id,entry_id,employee_id,topic,snapshot,
        created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`)
        .run(slip.runId, entryId, actor.employeeId!, topic, JSON.stringify(snapshot), actor.id, now, now)
      const row = this.row(actor, Number(result.lastInsertRowid))
      this.message(actor, row, "opened", body)
      return this.detail(actor, row.id)
    })
  }

  reply(actor: LocalUser, id: number, input: Record<string, unknown>) {
    const body = caseText(input.body, "Balasan")
    return this.workspace.transaction(() => {
      const row = this.row(actor, id)
      this.version(row, input)
      if (row.status === "resolved") throw new DemoPayrollError("Buka kembali pertanyaan sebelum menambah balasan", 409)
      this.message(actor, row, "reply", body)
      if (actor.role === "employee" && row.status === "waiting_employee") {
        this.workspace.db.prepare("UPDATE payslip_cases SET status=? WHERE id=?")
          .run(row.assignee_id ? "in_review" : "open", id)
      }
      this.bump(id)
      return this.detail(actor, id)
    })
  }

  assign(actor: LocalUser, id: number, input: Record<string, unknown>) {
    requireRole(actor, ["admin", "reviewer"])
    const assigneeId = positiveId(input.assigneeId)
    if (actor.role !== "admin" && assigneeId !== actor.id) {
      throw new DemoPayrollError("Peninjau hanya dapat mengambil penanganan untuk dirinya", 403)
    }
    return this.workspace.transaction(() => {
      const row = this.row(actor, id)
      this.version(row, input)
      if (row.status === "resolved") throw new DemoPayrollError("Pertanyaan sudah diselesaikan", 409)
      if (actor.role !== "admin" && row.assignee_id && row.assignee_id !== actor.id) {
        throw new DemoPayrollError("Pertanyaan sudah ditangani peninjau lain", 409)
      }
      const target = this.workspace.db.prepare("SELECT code FROM local_users WHERE id=? AND active=1 AND role IN ('admin','reviewer')")
        .get(assigneeId) as { code: string } | undefined
      if (!target) throw new DemoPayrollError("Penanggung jawab harus admin atau peninjau aktif")
      if (row.assignee_id === assigneeId) return this.detail(actor, id)
      this.workspace.db.prepare("UPDATE payslip_cases SET assignee_id=?,status='in_review' WHERE id=?").run(assigneeId, id)
      this.message(actor, row, "assigned", `Penanggung jawab: ${target.code}.`)
      this.bump(id)
      return this.detail(actor, id)
    })
  }

  transition(actor: LocalUser, id: number, input: Record<string, unknown>) {
    const action = input.action
    if (action !== "request_information" && action !== "resolve" && action !== "reopen") {
      throw new DemoPayrollError("Tindakan pertanyaan tidak valid")
    }
    const body = caseText(input.body)
    return this.workspace.transaction(() => {
      const row = this.row(actor, id)
      this.version(row, input)
      if (action === "reopen") {
        if (actor.role !== "employee") this.canManage(actor, row)
        if (row.status !== "resolved") throw new DemoPayrollError("Hanya pertanyaan selesai yang dapat dibuka kembali", 409)
        const duplicate = this.workspace.db.prepare(`SELECT id FROM payslip_cases
          WHERE entry_id=? AND employee_id=? AND topic=? AND status<>'resolved' AND id<>?`)
          .get(row.entry_id, row.employee_id, row.topic, id)
        if (duplicate) throw new DemoPayrollError("Topik ini memiliki pertanyaan aktif lain", 409)
        this.workspace.db.prepare("UPDATE payslip_cases SET status='open',assignee_id=NULL,resolution='',resolved_at=NULL WHERE id=?").run(id)
      } else {
        this.canManage(actor, row)
        if (row.status === "resolved") throw new DemoPayrollError("Pertanyaan sudah diselesaikan", 409)
        if (action === "resolve") {
          this.workspace.db.prepare("UPDATE payslip_cases SET status='resolved',resolution=?,resolved_at=? WHERE id=?")
            .run(body, this.workspace.clock(), id)
        } else {
          if (row.status !== "in_review") throw new DemoPayrollError("Ambil pertanyaan sebelum meminta informasi", 409)
          this.workspace.db.prepare("UPDATE payslip_cases SET status='waiting_employee' WHERE id=?").run(id)
        }
      }
      this.message(actor, row, action, body)
      this.bump(id)
      return this.detail(actor, id)
    })
  }
}

export async function handlePayslipCaseRequest(request: Request, workspace = workspaceDatabase()): Promise<Response> {
  try {
    sameOrigin(request)
    const actor = new LocalAuthentication(workspace).current(request)!
    const service = new PayslipCases(workspace)
    const url = new URL(request.url)
    const path = url.pathname.replace(/^\/api\/payslip-cases\/?/, "")
    if (request.method === "GET" && !path) return jsonResponse(service.list(actor, url.searchParams))
    if (request.method === "POST" && !path) return jsonResponse(service.create(actor, await requestPayload(request)), 201)
    if (request.method === "GET" && path === "workload") return jsonResponse(service.workload(actor))
    const exportMatch = /^(\d+)\/export$/.exec(path)
    if (request.method === "GET" && exportMatch) {
      const file = service.export(actor, positiveId(exportMatch[1]))
      return new Response(file.content, { headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${file.filename}"`,
      } })
    }
    if (request.method === "GET" && path === "assignees") return jsonResponse({ users: service.assignees(actor) })
    const match = /^(\d+)(?:\/(reply|assign|transition))?$/.exec(path)
    if (match) {
      const id = positiveId(match[1])
      if (request.method === "GET" && !match[2]) return jsonResponse(service.detail(actor, id))
      if (request.method === "POST" && match[2]) {
        const input = await requestPayload(request)
        if (match[2] === "reply") return jsonResponse(service.reply(actor, id, input))
        if (match[2] === "assign") return jsonResponse(service.assign(actor, id, input))
        return jsonResponse(service.transition(actor, id, input))
      }
    }
    return jsonResponse({ error: "Endpoint tidak ditemukan" }, 404)
  } catch (error) {
    return failureResponse(error)
  }
}
