import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto"
import { DemoPayrollError, positiveId } from "./demo-payroll.ts"
import {
  WorkspaceDatabase, workspaceDatabase, requireRole,
  jsonResponse, requestPayload, sameOrigin, failureResponse,
} from "./workspace-db.ts"
import type { LocalUser, Role } from "./workspace-db.ts"

const cookieName = "shoku_session"
const roles: Role[] = ["admin", "operator", "reviewer", "employee"]
type UserRow = { id: number; code: string; role: Role; employee_id: number | null; active: number; salt: string; password_hash: string }

function publicUser(row: UserRow): LocalUser {
  return { id: row.id, code: row.code, role: row.role, employeeId: row.employee_id, active: Boolean(row.active) }
}

function accountCode(value: unknown) {
  if (typeof value !== "string" || !/^DEMO-[A-Z0-9-]{1,26}$/i.test(value.trim())) {
    throw new DemoPayrollError("Kode akun sintetis harus diawali DEMO- dan berisi huruf/angka")
  }
  return value.trim().toUpperCase()
}

function password(value: unknown) {
  if (typeof value !== "string" || value.length < 10 || value.length > 128) {
    throw new DemoPayrollError("Kata sandi harus berisi 10–128 karakter")
  }
  return value
}

function hash(value: string, salt: string) {
  return scryptSync(value, salt, 32).toString("hex")
}

function matched(value: string, row?: UserRow) {
  const salt = row?.salt ?? randomBytes(16).toString("hex")
  const actual = Buffer.from(hash(value, salt), "hex")
  const expected = row ? Buffer.from(row.password_hash, "hex") : randomBytes(32)
  return timingSafeEqual(actual, expected) && Boolean(row)
}

function tokenHash(value: string) {
  return createHash("sha256").update(value).digest("hex")
}

function sessionToken(request: Request) {
  const cookies = request.headers.get("cookie")?.split(";") ?? []
  const value = cookies.find(item => item.trim().startsWith(`${cookieName}=`))?.trim().slice(cookieName.length + 1)
  return value && /^[a-f0-9]{64}$/.test(value) ? value : null
}

function sessionCookie(token: string, request: Request, maxAge = 28_800) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : ""
  return `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`
}

export class LocalAuthentication {
  readonly workspace: WorkspaceDatabase

  constructor(workspace = workspaceDatabase()) {
    this.workspace = workspace
  }

  setupRequired() {
    return !this.workspace.db.prepare("SELECT id FROM local_users LIMIT 1").get()
  }

  current(request: Request, required = true): LocalUser | null {
    const token = sessionToken(request)
    if (token) {
      const row = this.workspace.db.prepare(`SELECT u.* FROM local_users u JOIN local_sessions s
        ON s.user_id=u.id WHERE s.token_hash=? AND s.expires_at>? AND u.active=1`)
        .get(tokenHash(token), this.workspace.clock()) as UserRow | undefined
      if (row) return publicUser(row)
    }
    if (required) throw new DemoPayrollError("Masuk ke akun lokal terlebih dahulu", 401)
    return null
  }

  users(actor: LocalUser) {
    requireRole(actor, ["admin"])
    return (this.workspace.db.prepare("SELECT * FROM local_users ORDER BY id").all() as UserRow[]).map(publicUser)
  }

  create(input: Record<string, unknown>, actor?: LocalUser): LocalUser {
    const code = accountCode(input.code)
    const secret = password(input.password)
    const role = actor ? input.role as Role : "admin"
    if (!roles.includes(role)) throw new DemoPayrollError("Peran akun tidak valid")
    const employeeId = role === "employee" ? positiveId(input.employeeId) : null
    if (employeeId !== null && ![1, 2].includes(employeeId)) throw new DemoPayrollError("Pilih karyawan sintetis A atau B")
    return this.workspace.transaction(() => {
      if (actor) requireRole(actor, ["admin"])
      else if (!this.setupRequired()) throw new DemoPayrollError("Akun awal sudah tersedia", 409)
      if (this.workspace.db.prepare("SELECT id FROM local_users WHERE code=?").get(code)) {
        throw new DemoPayrollError("Kode akun sudah dipakai", 409)
      }
      const salt = randomBytes(16).toString("hex")
      const result = this.workspace.db.prepare(`INSERT INTO local_users(code,role,employee_id,salt,password_hash,created_at)
        VALUES(?,?,?,?,?,?)`).run(code, role, employeeId, salt, hash(secret, salt), this.workspace.clock())
      const user = { id: Number(result.lastInsertRowid), code, role, employeeId, active: true }
      this.workspace.audit(actor ?? user, null, "account-created", `${code}: peran ${role}.`)
      return user
    })
  }

  login(input: Record<string, unknown>) {
    const code = accountCode(input.code)
    const secret = password(input.password)
    const now = this.workspace.clock()
    const attempt = this.workspace.db.prepare("SELECT * FROM login_attempts WHERE code=?").get(code) as { failures: number; blocked_until: string | null } | undefined
    if (attempt?.blocked_until && attempt.blocked_until > now) throw new DemoPayrollError("Terlalu banyak percobaan. Coba lagi dalam beberapa menit", 429)
    const row = this.workspace.db.prepare("SELECT * FROM local_users WHERE code=?").get(code) as UserRow | undefined
    if (!matched(secret, row) || !row?.active) {
      const failures = (attempt?.failures ?? 0) + 1
      const until = failures >= 5 ? new Date(Date.parse(now) + 5 * 60_000).toISOString() : null
      this.workspace.db.prepare(`INSERT INTO login_attempts VALUES(?,?,?) ON CONFLICT(code)
        DO UPDATE SET failures=excluded.failures,blocked_until=excluded.blocked_until`).run(code, failures, until)
      throw new DemoPayrollError("Kode akun atau kata sandi salah", 401)
    }
    this.workspace.db.prepare("DELETE FROM login_attempts WHERE code=?").run(code)
    return publicUser(row)
  }

  issue(user: LocalUser) {
    const token = randomBytes(32).toString("hex")
    const now = this.workspace.clock()
    this.workspace.transaction(() => {
      this.workspace.db.prepare("DELETE FROM local_sessions WHERE expires_at<=?").run(now)
      this.workspace.db.prepare("INSERT INTO local_sessions VALUES(?,?,?,?)")
        .run(tokenHash(token), user.id, new Date(Date.parse(now) + 8 * 3_600_000).toISOString(), now)
    })
    return token
  }

  logout(request: Request) {
    const token = sessionToken(request)
    if (token) this.workspace.db.prepare("DELETE FROM local_sessions WHERE token_hash=?").run(tokenHash(token))
  }

  disable(id: number, actor: LocalUser) {
    requireRole(actor, ["admin"])
    if (id === actor.id) throw new DemoPayrollError("Akun yang sedang dipakai tidak dapat dinonaktifkan", 409)
    return this.workspace.transaction(() => {
      const target = this.workspace.db.prepare("SELECT * FROM local_users WHERE id=?").get(id) as UserRow | undefined
      if (!target) throw new DemoPayrollError("Akun tidak ditemukan", 404)
      this.workspace.db.prepare("UPDATE local_users SET active=0 WHERE id=?").run(id)
      this.workspace.db.prepare("DELETE FROM local_sessions WHERE user_id=?").run(id)
      this.workspace.audit(actor, null, "account-disabled", `${target.code}: akses dinonaktifkan.`)
    })
  }

  activate(id: number, actor: LocalUser) {
    requireRole(actor, ["admin"])
    return this.workspace.transaction(() => {
      const target = this.workspace.db.prepare("SELECT * FROM local_users WHERE id=?").get(id) as UserRow | undefined
      if (!target) throw new DemoPayrollError("Akun tidak ditemukan", 404)
      if (!target.active) {
        this.workspace.db.prepare("UPDATE local_users SET active=1 WHERE id=?").run(id)
        this.workspace.audit(actor, null, "account-activated", `${target.code}: akses lokal diaktifkan kembali.`)
      }
      return publicUser({ ...target, active: 1 })
    })
  }

  resetPassword(id: number, actor: LocalUser, input: Record<string, unknown>) {
    requireRole(actor, ["admin"])
    if (id === actor.id) throw new DemoPayrollError("Gunakan perubahan kata sandi sendiri untuk akun ini", 409)
    const confirmation = password(input.adminPassword)
    const next = password(input.newPassword)
    return this.workspace.transaction(() => {
      const admin = this.workspace.db.prepare("SELECT * FROM local_users WHERE id=?").get(actor.id) as UserRow
      if (!matched(confirmation, admin)) throw new DemoPayrollError("Konfirmasi kata sandi admin tidak sesuai", 403)
      const target = this.workspace.db.prepare("SELECT * FROM local_users WHERE id=?").get(id) as UserRow | undefined
      if (!target) throw new DemoPayrollError("Akun tidak ditemukan", 404)
      const salt = randomBytes(16).toString("hex")
      this.workspace.db.prepare("UPDATE local_users SET salt=?,password_hash=? WHERE id=?")
        .run(salt, hash(next, salt), id)
      this.workspace.db.prepare("DELETE FROM local_sessions WHERE user_id=?").run(id)
      this.workspace.audit(actor, null, "account-password-reset", `${target.code}: kata sandi lokal diatur ulang dan sesi dicabut.`)
    })
  }

  changePassword(actor: LocalUser, input: Record<string, unknown>) {
    const current = password(input.currentPassword)
    const next = password(input.newPassword)
    const row = this.workspace.db.prepare("SELECT * FROM local_users WHERE id=?").get(actor.id) as UserRow
    if (!matched(current, row)) throw new DemoPayrollError("Kata sandi saat ini tidak sesuai", 403)
    this.workspace.transaction(() => {
      const salt = randomBytes(16).toString("hex")
      this.workspace.db.prepare("UPDATE local_users SET salt=?,password_hash=? WHERE id=?").run(salt, hash(next, salt), actor.id)
      this.workspace.db.prepare("DELETE FROM local_sessions WHERE user_id=?").run(actor.id)
      this.workspace.audit(actor, null, "password-changed", "Kata sandi diperbarui dan semua sesi dicabut.")
    })
  }
}

export async function handleAuthRequest(request: Request, workspace = workspaceDatabase()): Promise<Response> {
  try {
    sameOrigin(request)
    const auth = new LocalAuthentication(workspace)
    const path = new URL(request.url).pathname.replace(/^\/api\/auth\/?/, "")
    if (request.method === "GET" && path === "session") {
      return jsonResponse({ user: auth.current(request, false), setupRequired: auth.setupRequired() })
    }
    if (request.method === "POST" && (path === "setup" || path === "login")) {
      const input = await requestPayload(request)
      const user = path === "setup" ? auth.create(input) : auth.login(input)
      return jsonResponse({ user }, 200, { "Set-Cookie": sessionCookie(auth.issue(user), request) })
    }
    const actor = auth.current(request)!
    if (request.method === "POST" && path === "logout") {
      auth.logout(request)
      return jsonResponse({ success: true }, 200, { "Set-Cookie": sessionCookie("", request, 0) })
    }
    if (request.method === "GET" && path === "users") return jsonResponse({ users: auth.users(actor) })
    if (request.method === "POST" && path === "users") return jsonResponse({ user: auth.create(await requestPayload(request), actor) }, 201)
    if (request.method === "POST" && /^users\/\d+\/disable$/.test(path)) {
      auth.disable(positiveId(path.split("/")[1]), actor)
      return jsonResponse({ success: true })
    }
    const accountAction = /^users\/(\d+)\/(activate|reset-password)$/.exec(path)
    if (request.method === "POST" && accountAction) {
      const id = positiveId(accountAction[1])
      if (accountAction[2] === "activate") return jsonResponse({ user: auth.activate(id, actor) })
      auth.resetPassword(id, actor, await requestPayload(request))
      return jsonResponse({ success: true })
    }
    if (request.method === "POST" && path === "password") {
      auth.changePassword(actor, await requestPayload(request))
      return jsonResponse({ success: true }, 200, { "Set-Cookie": sessionCookie("", request, 0) })
    }
    return jsonResponse({ error: "Endpoint tidak ditemukan" }, 404)
  } catch (error) {
    return failureResponse(error)
  }
}
