"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import { createContext, useCallback, useContext, useEffect, useState } from "react"
import type { FormEvent, ReactNode } from "react"
import type { LocalUser } from "@/lib/workspace-db"
import { workspaceRequest } from "@/lib/workspace-client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"

const SessionContext = createContext<{ user: LocalUser; refresh: () => Promise<void> } | null>(null)

export function useLocalSession() {
  const session = useContext(SessionContext)
  if (!session) throw new Error("Sesi workspace belum tersedia")
  return session
}

function LoginPanel({ setup, onDone }: { setup: boolean; onDone: () => Promise<void> }) {
  const [code, setCode] = useState("")
  const [password, setPassword] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError("")
    try {
      await workspaceRequest(`/api/auth/${setup ? "setup" : "login"}`, {
        method: "POST",
        body: JSON.stringify({ code, password }),
      })
      setPassword("")
      await onDone()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Gagal masuk")
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md items-center px-6 py-12">
      <section className="w-full rounded-xl border bg-white p-7 shadow-sm">
        <p className="text-sm font-medium text-teal-700">Shoku HR · Workspace lokal</p>
        <h1 className="mt-2 text-2xl font-semibold">{setup ? "Siapkan admin pertama" : "Masuk ke workspace"}</h1>
        <p className="mt-3 text-sm text-slate-600">
          {setup
            ? "Pilih kode akun sintetis dan kata sandi Anda sendiri. Tidak ada kredensial bawaan. Admin dapat membuat akun peninjau dan karyawan setelah masuk."
            : "Gunakan akun lokal yang disiapkan admin. Karyawan hanya dapat melihat slip yang sudah disetujui dan diterbitkan untuk dirinya."}
        </p>
        <form className="mt-6 space-y-4" onSubmit={submit}>
          <div className="space-y-2">
            <Label htmlFor="login-code">Kode akun sintetis</Label>
            <Input id="login-code" value={code} onChange={event => setCode(event.target.value)} placeholder="DEMO-ADMIN" autoComplete="username" required maxLength={31} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="login-password">Kata sandi</Label>
            <Input id="login-password" type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete={setup ? "new-password" : "current-password"} minLength={10} maxLength={128} required />
          </div>
          {error ? <p role="alert" className="text-sm text-red-700">{error}</p> : null}
          <Button className="w-full" disabled={busy}>{busy ? "Memproses…" : setup ? "Buat admin lokal" : "Masuk"}</Button>
        </form>
        <p className="mt-5 text-xs text-slate-500">Seluruh data karyawan dan nominal demo bersifat sintetis. Jangan gunakan data pribadi atau kata sandi layanan lain.</p>
      </section>
    </main>
  )
}

function PasswordPanel() {
  const { refresh } = useLocalSession()
  const [current, setCurrent] = useState("")
  const [next, setNext] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  async function change(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError("")
    try {
      await workspaceRequest("/api/auth/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword: current, newPassword: next }),
      })
      await refresh()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Gagal mengganti kata sandi")
    } finally {
      setBusy(false)
    }
  }

  return (
    <details className="mx-auto max-w-7xl px-4 pb-3 md:px-8">
      <summary className="cursor-pointer text-sm text-slate-600">Ganti kata sandi dan cabut semua sesi</summary>
      <form onSubmit={change} className="mt-3 grid max-w-xl gap-3 rounded-lg border p-4 sm:grid-cols-2">
        <Label className="space-y-2">Kata sandi saat ini
          <Input type="password" autoComplete="current-password" value={current} onChange={event => setCurrent(event.target.value)} required minLength={10} maxLength={128} />
        </Label>
        <Label className="space-y-2">Kata sandi baru
          <Input type="password" autoComplete="new-password" value={next} onChange={event => setNext(event.target.value)} required minLength={10} maxLength={128} />
        </Label>
        {error ? <p role="alert" className="text-sm text-red-700 sm:col-span-2">{error}</p> : null}
        <Button disabled={busy}>{busy ? "Menyimpan…" : "Ganti dan keluar"}</Button>
      </form>
    </details>
  )
}

export function WorkspaceGate({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  const [user, setUser] = useState<LocalUser | null>(null)
  const [setup, setSetup] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const refresh = useCallback(async () => {
    const result = await workspaceRequest<{ user: LocalUser | null; setupRequired: boolean }>("/api/auth/session")
    setUser(result.user)
    setSetup(result.setupRequired)
    setLoading(false)
  }, [])

  useEffect(() => {
    let active = true
    workspaceRequest<{ user: LocalUser | null; setupRequired: boolean }>("/api/auth/session").then(result => {
      if (!active) return
      setUser(result.user)
      setSetup(result.setupRequired)
      setLoading(false)
    }).catch(failure => {
      if (active) {
        setError(failure instanceof Error ? failure.message : "Sesi tidak dapat dimuat")
        setLoading(false)
      }
    })
    return () => { active = false }
  }, [])

  if (loading) return <p role="status" className="p-8">Memuat sesi lokal…</p>
  if (error) return <main className="p-8"><p role="alert">{error}</p><Button onClick={() => window.location.reload()}>Coba lagi</Button></main>
  if (!user) return <LoginPanel setup={setup} onDone={refresh} />
  const employee = user.role === "employee"
  const permitted = employee ? ["/self-service", "/cases"].includes(pathname) : pathname !== "/self-service"

  async function logout() {
    try {
      await workspaceRequest("/api/auth/logout", { method: "POST" })
      await refresh()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Gagal keluar")
    }
  }

  return (
    <SessionContext.Provider value={{ user, refresh }}>
      <div className="min-h-screen bg-slate-50">
        <div className="border-b bg-white">
          <nav aria-label="Navigasi utama" className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-4 md:px-8">
            <Link href={employee ? "/self-service" : "/payroll"} className="font-semibold text-slate-900">Shoku HR Demo</Link>
            <div className="flex flex-wrap items-center gap-4 text-sm">
              {employee ? <Link href="/self-service">Slip saya</Link> : <><Link href="/payroll">Penggajian</Link><Link href="/review">Peninjauan & akun</Link></>}
              <Link href="/cases">Pertanyaan slip</Link>
              <span className="text-slate-500">{user.code} · {user.role}</span>
              <Button variant="outline" size="sm" onClick={logout}>Keluar</Button>
            </div>
          </nav>
          <PasswordPanel />
        </div>
        <div className="mx-auto max-w-7xl px-4 py-6 md:px-8">
          {permitted ? children : <section className="rounded-lg border bg-white p-6">
            <h1 className="text-xl font-semibold">Halaman ini tidak tersedia untuk peran Anda</h1>
            <Link className="mt-4 inline-block text-teal-700 underline" href={employee ? "/self-service" : "/payroll"}>Buka workspace akun</Link>
          </section>}
        </div>
      </div>
    </SessionContext.Provider>
  )
}
