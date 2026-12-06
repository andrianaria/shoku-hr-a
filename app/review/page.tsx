"use client"

import { useEffect, useState } from "react"
import type { FormEvent } from "react"
import Link from "next/link"
import { AppLayout } from "@/components/layout/app-layout"
import { Header } from "@/components/layout/header"
import { useLocalSession } from "@/components/workspace-gate"
import { workspaceRequest } from "@/lib/workspace-client"
import type { LocalUser, Role } from "@/lib/workspace-db"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"

type Run = {
  id: number
  type: string
  status: string
  period_start: string
  period_end: string
  total_gross: number
  total_deductions: number
  total_net: number
}
type PayrollEntry = {
  id: number
  employee_code: string
  employee_name: string
  location_name: string
  gross_salary: number
  total_deductions: number
  net_salary: number
}
type ReviewData = {
  run: Run
  details: PayrollEntry[]
  thrSlips: PayrollEntry[]
  breakdown: { id: number; employeeCode: string; lines: { name: string; type: string; amount: number }[] }[]
  review: { status: string; current: boolean; submissionToken: string | null; fingerprint: string; submittedBy?: number; submittedAt?: string; decidedBy?: number; decidedAt?: string; comment?: string }
  history: { id: number; action: string; summary: string; created_at: string; actor_code: string }[]
}

function rupiah(value: number) {
  return new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR", maximumFractionDigits: 0 }).format(value)
}

function displayTime(value?: string) {
  return value ? new Date(value).toLocaleString("id-ID") : "—"
}

function AccountManagement() {
  const { user } = useLocalSession()
  const [users, setUsers] = useState<LocalUser[]>([])
  const [code, setCode] = useState("")
  const [password, setPassword] = useState("")
  const [role, setRole] = useState<Role>("reviewer")
  const [employeeId, setEmployeeId] = useState("1")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState("")
  const [resetTarget, setResetTarget] = useState<LocalUser | null>(null)
  const [adminPassword, setAdminPassword] = useState("")
  const [replacementPassword, setReplacementPassword] = useState("")

  useEffect(() => {
    let active = true
    workspaceRequest<{ users: LocalUser[] }>("/api/auth/users").then(result => {
      if (active) setUsers(result.users)
    }).catch(failure => {
      if (active) setError(failure instanceof Error ? failure.message : "Akun tidak dapat dimuat")
    })
    return () => { active = false }
  }, [])

  async function reloadUsers() {
    setUsers((await workspaceRequest<{ users: LocalUser[] }>("/api/auth/users")).users)
  }

  async function createAccount(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError("")
    setNotice("")
    try {
      await workspaceRequest("/api/auth/users", {
        method: "POST",
        body: JSON.stringify({ code, password, role, employeeId: Number(employeeId) }),
      })
      setCode("")
      setPassword("")
      await reloadUsers()
      setNotice("Akun lokal berhasil dibuat. Kata sandi tidak ditampilkan atau disimpan di browser.")
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Gagal membuat akun")
    } finally {
      setBusy(false)
    }
  }

  async function disableAccount(target: LocalUser) {
    if (!window.confirm(`Nonaktifkan akun ${target.code} dan cabut semua sesinya?`)) return
    setBusy(true)
    setError("")
    try {
      await workspaceRequest(`/api/auth/users/${target.id}/disable`, { method: "POST" })
      await reloadUsers()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Gagal menonaktifkan akun")
    } finally {
      setBusy(false)
    }
  }

  async function activateAccount(target: LocalUser) {
    setBusy(true)
    setError("")
    try {
      await workspaceRequest(`/api/auth/users/${target.id}/activate`, { method: "POST" })
      await reloadUsers()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Gagal mengaktifkan akun")
    } finally {
      setBusy(false)
    }
  }

  function clearPasswordReset() {
    setResetTarget(null)
    setAdminPassword("")
    setReplacementPassword("")
  }

  async function resetAccountPassword(event: FormEvent) {
    event.preventDefault()
    if (!resetTarget) return
    setBusy(true)
    setError("")
    try {
      await workspaceRequest(`/api/auth/users/${resetTarget.id}/reset-password`, {
        method: "POST",
        body: JSON.stringify({ adminPassword, newPassword: replacementPassword }),
      })
      clearPasswordReset()
      setNotice("Kata sandi akun diatur ulang. Semua sesi akun tersebut dicabut; status aktifnya tetap sama.")
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Gagal mengatur ulang kata sandi")
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="rounded-xl border bg-white p-5">
      <h2 className="text-lg font-semibold">Akun lokal & pemisahan tugas</h2>
      <p className="mt-2 text-sm text-slate-600">Operator menyiapkan dan mengajukan rincian. Peninjau menyetujui, menerbitkan, dan menandai pembayaran. Pengaju tidak dapat menyetujui pengajuannya sendiri. Karyawan hanya mengakses slipnya sendiri.</p>
      <form className="mt-5 grid gap-4 md:grid-cols-2" onSubmit={createAccount}>
        <div className="space-y-2">
          <Label htmlFor="new-code">Kode akun sintetis</Label>
          <Input id="new-code" value={code} onChange={event => setCode(event.target.value)} placeholder="DEMO-REVIEWER" autoComplete="off" required maxLength={31} />
        </div>
        <div className="space-y-2">
          <Label htmlFor="new-password">Kata sandi awal pilihan Anda</Label>
          <Input id="new-password" type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} required minLength={10} maxLength={128} />
        </div>
        <div className="space-y-2">
          <Label htmlFor="new-role">Peran akun</Label>
          <select id="new-role" className="w-full rounded-md border p-2 text-sm" value={role} onChange={event => setRole(event.target.value as Role)}>
            <option value="reviewer">Peninjau</option>
            <option value="operator">Operator payroll</option>
            <option value="employee">Karyawan</option>
            <option value="admin">Admin</option>
          </select>
        </div>
        {role === "employee" ? <div className="space-y-2">
          <Label htmlFor="new-employee">Karyawan terkait</Label>
          <select id="new-employee" className="w-full rounded-md border p-2 text-sm" value={employeeId} onChange={event => setEmployeeId(event.target.value)}>
            <option value="1">Employee A · DEMO-A</option>
            <option value="2">Employee B · DEMO-B</option>
          </select>
        </div> : null}
        <div className="md:col-span-2"><Button disabled={busy}>{busy ? "Memproses…" : "Buat akun lokal"}</Button></div>
      </form>
      {error ? <p role="alert" className="mt-3 text-sm text-red-700">{error}</p> : null}
      {notice ? <p role="status" className="mt-3 text-sm text-teal-700">{notice}</p> : null}
      {resetTarget ? <form className="mt-5 grid gap-3 rounded-lg border bg-slate-50 p-4 md:grid-cols-2" onSubmit={resetAccountPassword}>
        <h3 className="font-medium md:col-span-2">Atur ulang sandi {resetTarget.code}</h3>
        <div className="space-y-2">
          <Label htmlFor="reset-admin-password">Konfirmasi kata sandi admin</Label>
          <Input id="reset-admin-password" type="password" autoComplete="current-password" value={adminPassword} onChange={event => setAdminPassword(event.target.value)} required minLength={10} maxLength={128} />
        </div>
        <div className="space-y-2">
          <Label htmlFor="reset-new-password">Kata sandi pengganti pilihan Anda</Label>
          <Input id="reset-new-password" type="password" autoComplete="new-password" value={replacementPassword} onChange={event => setReplacementPassword(event.target.value)} required minLength={10} maxLength={128} />
        </div>
        <div className="flex flex-wrap gap-2 md:col-span-2">
          <Button disabled={busy}>Atur ulang dan cabut sesi</Button>
          <Button type="button" variant="outline" disabled={busy} onClick={clearPasswordReset}>Batalkan</Button>
        </div>
      </form> : null}
      <div className="mt-5 overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead><tr className="border-b"><th className="py-2">Akun</th><th>Peran</th><th>Karyawan</th><th>Status</th><th>Akses</th></tr></thead>
          <tbody>{users.map(target => <tr key={target.id} className="border-b">
            <td className="py-3">{target.code}</td><td>{target.role}</td><td>{target.employeeId ? `Employee ${target.employeeId === 1 ? "A" : "B"}` : "—"}</td>
            <td>{target.active ? "Aktif" : "Nonaktif"}</td>
            <td>{target.id === user.id ? "Sesi Anda" : <div className="flex flex-wrap gap-2">
              {target.active ? <Button size="sm" variant="outline" disabled={busy} onClick={() => disableAccount(target)}>Nonaktifkan</Button> : <Button size="sm" variant="outline" disabled={busy} onClick={() => activateAccount(target)}>Aktifkan kembali</Button>}
              <Button size="sm" variant="outline" disabled={busy} onClick={() => { clearPasswordReset(); setResetTarget(target) }}>Atur ulang sandi</Button>
            </div>}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </section>
  )
}

function ReviewPanel() {
  const { user } = useLocalSession()
  const [runs, setRuns] = useState<Run[]>([])
  const [selected, setSelected] = useState("")
  const [data, setData] = useState<ReviewData | null>(null)
  const [note, setNote] = useState("")
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const canPrepare = ["admin", "operator"].includes(user.role)
  const canReview = ["admin", "reviewer"].includes(user.role)

  useEffect(() => {
    let active = true
    workspaceRequest<{ runs: Run[] }>("/api/payroll").then(result => {
      if (!active) return
      setRuns(result.runs)
      setSelected(result.runs[0] ? String(result.runs[0].id) : "")
      setLoading(false)
    }).catch(failure => {
      if (active) {
        setError(failure instanceof Error ? failure.message : "Periode tidak dapat dimuat")
        setLoading(false)
      }
    })
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (!selected) return
    let active = true
    setData(null)
    setError("")
    workspaceRequest<ReviewData>(`/api/reviews?runId=${selected}`).then(result => {
      if (active) setData(result)
    }).catch(failure => {
      if (active) setError(failure instanceof Error ? failure.message : "Peninjauan tidak dapat dimuat")
    })
    return () => { active = false }
  }, [selected])

  async function action(name: string, transition = false) {
    if (!data) return
    const seen = data
    setBusy(true)
    setError("")
    try {
      let next: ReviewData
      if (transition) {
        await workspaceRequest(`/api/payroll/${data.run.id}/${name}`, { method: "POST" })
        next = await workspaceRequest<ReviewData>(`/api/reviews?runId=${data.run.id}`)
      } else {
        next = await workspaceRequest<ReviewData>(`/api/reviews?runId=${data.run.id}`, {
          method: "POST",
          body: JSON.stringify({ action: name, note, expectedSubmissionToken: seen.review.submissionToken, expectedFingerprint: seen.review.fingerprint }),
        })
      }
      setData(next)
      setRuns(current => current.map(run => run.id === next.run.id ? next.run : run))
      setNote("")
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Tindakan tidak dapat disimpan")
    } finally {
      setBusy(false)
    }
  }

  async function reloadReview() {
    if (!selected) return
    setBusy(true)
    setError("")
    try {
      const latest = await workspaceRequest<ReviewData>(`/api/reviews?runId=${selected}`)
      setData(latest)
      setRuns(current => current.map(run => run.id === latest.run.id ? latest.run : run))
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Peninjauan tidak dapat dimuat ulang")
    } finally {
      setBusy(false)
    }
  }

  const entries = data ? [...data.details, ...data.thrSlips] : []
  return (
    <div className="space-y-6">
      <Header title="Peninjauan penggajian" description="Tinjau rincian yang tersimpan, pisahkan pengajuan dan persetujuan, lalu ikuti jejak perubahan." />
      <section className="rounded-xl border bg-white p-5">
        <Label htmlFor="review-run">Periode untuk ditinjau</Label>
        <select id="review-run" className="mt-2 w-full rounded-md border p-3 text-sm" value={selected} onChange={event => setSelected(event.target.value)} disabled={busy || loading}>
          {!runs.length ? <option value="">Belum ada penggajian</option> : null}
          {runs.map(run => <option key={run.id} value={run.id}>{run.type.toUpperCase()} · {run.period_start} – {run.period_end} · {run.status}</option>)}
        </select>
        <Button className="mt-3" variant="outline" disabled={busy || !selected} onClick={reloadReview}>Muat ulang peninjauan</Button>
        <p className="mt-3 text-sm text-slate-600">Persetujuan mengikat rincian nominal terbaru. Perubahan komponen, penyegaran data, atau pengembalian ke draf membatalkan persetujuan lama. Rincian dikunci selama menunggu peninjauan.</p>
      </section>
      {error ? <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-red-800">{error}</p> : null}
      {loading || (selected && !data && !error) ? <p role="status">Memuat rincian peninjauan…</p> : null}
      {data ? <>
        <section className="rounded-xl border bg-white p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div><h2 className="text-lg font-semibold">Status peninjauan: {data.review.status}</h2><p className="mt-1 text-sm text-slate-600">Penggajian {data.run.status} · {data.run.type.toUpperCase()}</p></div>
            <div className="text-right text-sm"><p>Bruto: {rupiah(data.run.total_gross)}</p><p>Potongan: {rupiah(data.run.total_deductions)}</p><p className="font-semibold">Bersih: {rupiah(data.run.total_net)}</p></div>
          </div>
          <div className="mt-4 grid gap-2 text-sm text-slate-600 sm:grid-cols-2">
            <p>Diajukan: {displayTime(data.review.submittedAt)}</p><p>Keputusan: {displayTime(data.review.decidedAt)}</p>
          </div>
          {data.review.comment ? <p className="mt-3 rounded-md bg-slate-50 p-3 text-sm">{data.review.comment}</p> : null}
          {data.review.submittedBy === user.id && data.review.status === "submitted" ? <p className="mt-3 text-sm text-amber-800">Pengajuan Anda memerlukan peninjau dengan akun lain.</p> : null}
          <div className="mt-5 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead><tr className="border-b"><th className="py-2">Karyawan</th><th>Bruto</th><th>Potongan</th><th>Bersih</th></tr></thead>
              <tbody>{entries.map(entry => <tr key={entry.id} className="border-b"><td className="py-3">{entry.employee_name}<div className="text-xs text-slate-500">{entry.employee_code} · {entry.location_name}</div></td><td>{rupiah(entry.gross_salary)}</td><td>{rupiah(entry.total_deductions)}</td><td className="font-medium">{rupiah(entry.net_salary)}</td></tr>)}</tbody>
            </table>
          </div>
          <div className="mt-4 grid gap-3 md:grid-cols-2">{data.breakdown.map(entry => <details className="rounded-lg border p-3" key={entry.id}>
            <summary className="cursor-pointer text-sm font-medium">Komponen {entry.employeeCode}</summary>
            <ul className="mt-3 space-y-2 text-sm">{entry.lines.map((line, index) => <li className="flex justify-between gap-3" key={`${index}-${line.name}`}><span>{line.name} · {line.type === "deduction" ? "potongan" : "pendapatan"}</span><span>{rupiah(line.amount)}</span></li>)}</ul>
          </details>)}</div>
          <div className="mt-5 space-y-2">
            <Label htmlFor="review-note">Catatan peninjauan sintetis</Label>
            <textarea id="review-note" disabled={busy} className="min-h-24 w-full rounded-md border p-3 text-sm" value={note} onChange={event => setNote(event.target.value)} maxLength={1000} placeholder="Tuliskan alasan pemeriksaan atau perbaikan; hindari informasi pribadi." />
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button variant="outline" disabled={busy || note.trim().length < 3} onClick={() => action("comment")}>Tambahkan catatan</Button>
            {canPrepare && data.run.status === "draft" && data.review.status !== "submitted" ? <Button disabled={busy} onClick={() => action("submit")}>Ajukan peninjauan</Button> : null}
            {canPrepare && data.review.status === "submitted" && (data.review.submittedBy === user.id || user.role === "admin") ? <Button variant="outline" disabled={busy} onClick={() => action("withdraw")}>Tarik pengajuan</Button> : null}
            {canReview && data.review.status === "submitted" && data.review.submittedBy !== user.id ? <><Button disabled={busy} onClick={() => action("approve")}>Setujui rincian</Button><Button variant="outline" disabled={busy || note.trim().length < 3} onClick={() => action("reject")}>Kembalikan untuk perbaikan</Button></> : null}
            {canReview && data.review.status === "approved" && data.review.current && data.run.status === "draft" ? <Button disabled={busy} onClick={() => action("publish", true)}>Terbitkan</Button> : null}
            {canReview && data.review.status === "approved" && data.review.current && data.run.status === "published" ? <Button disabled={busy} onClick={() => action("mark-paid", true)}>Tandai dibayar</Button> : null}
            {canPrepare && data.run.status === "published" ? <Button variant="outline" disabled={busy} onClick={() => action("revert-to-draft", true)}>Kembalikan ke draf</Button> : null}
            {canPrepare && data.run.status === "draft" && data.review.status !== "submitted" ? <Button variant="outline" asChild><Link href={`/payroll/${data.run.id}/edit`}>Edit rincian</Link></Button> : null}
          </div>
          {busy ? <p role="status" className="mt-3 text-sm text-slate-500">Menyimpan perubahan…</p> : null}
        </section>
        <section className="rounded-xl border bg-white p-5">
          <h2 className="text-lg font-semibold">Jejak penggajian</h2>
          <p className="mt-2 text-sm text-slate-600">100 peristiwa terbaru untuk periode ini. Perubahan dan keputusan disimpan bersama state penggajian.</p>
          {!data.history.length ? <p className="mt-4 text-sm">Belum ada peristiwa pada periode ini.</p> : <ol className="mt-4 divide-y">{data.history.map(event => <li key={event.id} className="py-3 text-sm"><div className="flex flex-wrap justify-between gap-2"><strong>{event.actor_code} · {event.action}</strong><time dateTime={event.created_at} className="text-slate-500">{displayTime(event.created_at)}</time></div><p className="mt-1 text-slate-600">{event.summary}</p></li>)}</ol>}
        </section>
      </> : null}
      {user.role === "admin" ? <AccountManagement /> : null}
    </div>
  )
}

export default function ReviewPage() {
  return <AppLayout><ReviewPanel /></AppLayout>
}
