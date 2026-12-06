import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { DemoPayrollError } from "./demo-payroll.ts"

export type Role = "admin" | "operator" | "reviewer" | "employee"
export type LocalUser = { id: number; code: string; role: Role; employeeId: number | null; active: boolean }

export class WorkspaceDatabase {
  readonly db: DatabaseSync
  readonly clock: () => string
  private depth = 0

  constructor(filename = resolve(process.cwd(), ".data/shoku-hr.sqlite"), clock = () => new Date().toISOString()) {
    if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true })
    this.db = new DatabaseSync(filename)
    this.clock = clock
    this.db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000")
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS payroll_state (
        id INTEGER PRIMARY KEY CHECK(id=1), snapshot TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL CHECK(role IN ('admin','operator','reviewer','employee')),
        employee_id INTEGER,
        active INTEGER NOT NULL DEFAULT 1,
        salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES local_users(id),
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS login_attempts (
        code TEXT PRIMARY KEY, failures INTEGER NOT NULL, blocked_until TEXT
      );
      CREATE TABLE IF NOT EXISTS payroll_reviews (
        run_id INTEGER PRIMARY KEY,
        status TEXT NOT NULL CHECK(status IN ('draft','submitted','approved','rejected')),
        fingerprint TEXT NOT NULL,
        submitted_by INTEGER REFERENCES local_users(id),
        submitted_at TEXT,
        decided_by INTEGER REFERENCES local_users(id),
        decided_at TEXT,
        comment TEXT NOT NULL DEFAULT '',
        submission_token TEXT
      );
      CREATE TABLE IF NOT EXISTS payroll_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER,
        actor_id INTEGER NOT NULL REFERENCES local_users(id),
        action TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS slip_acknowledgements (
        entry_id INTEGER NOT NULL,
        employee_id INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        acknowledged_at TEXT NOT NULL,
        PRIMARY KEY(entry_id,employee_id)
      );
      CREATE TABLE IF NOT EXISTS payslip_cases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL,
        entry_id INTEGER NOT NULL,
        employee_id INTEGER NOT NULL,
        topic TEXT NOT NULL CHECK(topic IN ('component','payment','period','other')),
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_review','waiting_employee','resolved')),
        snapshot TEXT NOT NULL,
        assignee_id INTEGER REFERENCES local_users(id),
        created_by INTEGER NOT NULL REFERENCES local_users(id),
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resolved_at TEXT,
        resolution TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS payslip_case_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL REFERENCES payslip_cases(id),
        actor_id INTEGER NOT NULL REFERENCES local_users(id),
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_active_slip_case
        ON payslip_cases(entry_id,employee_id,topic) WHERE status<>'resolved';
      CREATE INDEX IF NOT EXISTS idx_slip_cases_employee ON payslip_cases(employee_id,status);
      CREATE INDEX IF NOT EXISTS idx_slip_case_messages ON payslip_case_messages(case_id,id);
      CREATE INDEX IF NOT EXISTS idx_payroll_audit_run ON payroll_audit(run_id,id);
      CREATE INDEX IF NOT EXISTS idx_local_sessions_expiry ON local_sessions(expires_at);
    `)
    this.transaction(() => {
      const columns = this.db.prepare("PRAGMA table_info(payroll_reviews)").all()
      if (!columns.some(column => column.name === "submission_token")) {
        this.db.exec("ALTER TABLE payroll_reviews ADD COLUMN submission_token TEXT")
      }
      const legacy = this.db.prepare(`SELECT run_id FROM payroll_reviews
        WHERE submission_token IS NULL AND status IN ('submitted','approved','rejected')`).all()
      for (const row of legacy) {
        this.db.prepare("UPDATE payroll_reviews SET submission_token=? WHERE run_id=?")
          .run(randomUUID(), row.run_id)
      }
    })
  }

  transaction<T>(operation: () => T): T {
    const outer = this.depth === 0
    const name = `workspace_${this.depth}`
    this.db.exec(outer ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`)
    this.depth += 1
    try {
      const result = operation()
      this.depth -= 1
      this.db.exec(outer ? "COMMIT" : `RELEASE SAVEPOINT ${name}`)
      return result
    } catch (error) {
      this.depth -= 1
      this.db.exec(outer ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`)
      throw error
    }
  }

  audit(actor: LocalUser, runId: number | null, action: string, summary: string) {
    const current = this.db.prepare("SELECT active,role FROM local_users WHERE id=?").get(actor.id)
    if (!current?.active || current.role !== actor.role) throw new DemoPayrollError("Sesi akun tidak lagi berlaku", 401)
    this.db.prepare("INSERT INTO payroll_audit(run_id,actor_id,action,summary,created_at) VALUES(?,?,?,?,?)")
      .run(runId, actor.id, action, summary, this.clock())
  }

  close() {
    this.db.close()
  }
}

const scope = globalThis as typeof globalThis & { shokuWorkspace?: WorkspaceDatabase }
export function workspaceDatabase() {
  return scope.shokuWorkspace ??= new WorkspaceDatabase(process.env.SHOKU_DATABASE_PATH)
}

export function requireRole(user: LocalUser, roles: Role[]) {
  if (!user.active || !roles.includes(user.role)) throw new DemoPayrollError("Peran akun tidak mengizinkan tindakan ini", 403)
}

export function jsonResponse(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } })
}

export async function boundedRequestText(request: Request, maximum = 64_000): Promise<string> {
  const reader = request.body?.getReader()
  if (!reader) return ""
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let bytes = 0
  let content = ""
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > maximum) {
        await reader.cancel()
        throw new DemoPayrollError("Payload terlalu besar", 413)
      }
      content += decoder.decode(chunk.value, { stream: true })
    }
    return content + decoder.decode()
  } catch (error) {
    if (error instanceof DemoPayrollError) throw error
    throw new DemoPayrollError("Payload harus berupa teks UTF-8 yang valid")
  } finally {
    reader.releaseLock()
  }
}

export async function requestPayload(request: Request): Promise<Record<string, unknown>> {
  const value = await boundedRequestText(request)
  try {
    const parsed = JSON.parse(value)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error()
    return parsed
  } catch {
    throw new DemoPayrollError("Payload JSON harus berupa objek")
  }
}

export function sameOrigin(request: Request) {
  if (["GET", "HEAD"].includes(request.method)) return
  const origin = request.headers.get("origin")
  const host = request.headers.get("host") ?? new URL(request.url).host
  let validOrigin = true
  if (origin) {
    try {
      const parsed = new URL(origin)
      validOrigin = ["http:", "https:"].includes(parsed.protocol) && parsed.host === host
        && parsed.origin === origin
    } catch {
      validOrigin = false
    }
  }
  if (request.headers.get("sec-fetch-site") === "cross-site" || !validOrigin) {
    throw new DemoPayrollError("Permintaan lintas origin tidak diizinkan", 403)
  }
}

export function failureResponse(error: unknown) {
  return error instanceof DemoPayrollError
    ? jsonResponse({ error: error.message }, error.status)
    : jsonResponse({ error: "Permintaan workspace gagal diproses" }, 500)
}
