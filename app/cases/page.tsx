"use client"

import { useEffect, useState } from "react"
import type { FormEvent } from "react"
import Link from "next/link"
import { AppLayout } from "@/components/layout/app-layout"
import { Header } from "@/components/layout/header"
import { useLocalSession } from "@/components/workspace-gate"
import { workspaceRequest } from "@/lib/workspace-client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"

type CaseSummary = {
  id: number
  runId: number
  entryId: number
  employeeId: number
  topic: string
  status: string
  version: number
  snapshot: {
    employeeCode: string
    employeeName: string
    periodStart: string
    periodEnd: string
    type: string
    netSalary: number
    components: { name: string; type: string; amount: number }[]
  }
  assignee: { id: number; code: string; active: number } | null
  createdAt: string
  updatedAt: string
  resolvedAt: string | null
  resolution: string
}
type CaseDetail = CaseSummary & {
  messages: { id: number; kind: string; body: string; created_at: string; actor_code: string; actor_role: string }[]
}
type CaseList = {
  cases: CaseSummary[]
  pagination: { page: number; limit: number; total: number; pages: number }
  summary: { open: number; inReview: number; waitingEmployee: number; resolved: number; unassigned: number; assignedToMe: number }
}
type SlipOption = { id: number; type: string; periodStart: string; periodEnd: string }
type Assignee = { id: number; code: string }
type Workload = {
  asOf: string
  staleAfterDays: number
  summary: { active: number; stale: number; unassigned: number; resolved: number }
  rows: { id: number; code: string; active: boolean; open: number; inReview: number; waitingEmployee: number; resolved: number; stale: number; oldestDays: number; averageResolutionHours: number | null }[]
}

const statuses: Record<string, string> = {
  open: "Terbuka",
  in_review: "Sedang ditangani",
  waiting_employee: "Menunggu karyawan",
  resolved: "Selesai",
}
const topics: Record<string, string> = {
  component: "Komponen atau nominal",
  payment: "Status pembayaran demo",
  period: "Periode penggajian",
  other: "Pertanyaan lainnya",
}
const events: Record<string, string> = {
  opened: "Pertanyaan dibuka",
  assigned: "Penanggung jawab ditetapkan",
  reply: "Balasan",
  request_information: "Meminta informasi",
  resolve: "Penyelesaian",
  reopen: "Pertanyaan dibuka kembali",
}

function rupiah(value: number) {
  return new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR", maximumFractionDigits: 0 }).format(value)
}

function time(value: string) {
  return new Date(value).toLocaleString("id-ID")
}

function QuestionForm({ slips, onCreated, blocked }: { slips: SlipOption[]; onCreated: (value: CaseDetail) => Promise<void>; blocked: boolean }) {
  const [entryId, setEntryId] = useState("")
  const [topic, setTopic] = useState("component")
  const [body, setBody] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!entryId && slips.length) setEntryId(String(slips[0].id))
  }, [slips, entryId])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (blocked) return
    setBusy(true)
    setError("")
    try {
      const result = await workspaceRequest<CaseDetail>("/api/payslip-cases", {
        method: "POST",
        body: JSON.stringify({ entryId: Number(entryId), topic, body }),
      })
      setBody("")
      await onCreated(result)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Pertanyaan tidak dapat dibuka")
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="rounded-xl border bg-white p-5">
      <h2 className="text-lg font-semibold">Buka pertanyaan tentang slip</h2>
      <p className="mt-2 text-sm text-slate-600">Pilih slip milik Anda yang sudah diterbitkan. Satu topik pada satu slip hanya dapat memiliki satu pertanyaan aktif.</p>
      {!slips.length ? <p className="mt-4 text-sm">Belum ada slip yang tersedia untuk pertanyaan baru. Percakapan lama tetap dapat Anda baca di bawah.</p> : (
        <form className="mt-4 grid gap-4 md:grid-cols-2" onSubmit={submit}>
          <div className="space-y-2">
            <Label htmlFor="question-slip">Slip terkait</Label>
            <select id="question-slip" className="w-full rounded-md border p-2 text-sm" value={entryId} onChange={event => setEntryId(event.target.value)} required>
              {slips.map(slip => <option key={slip.id} value={slip.id}>{slip.type.toUpperCase()} · {slip.periodStart} – {slip.periodEnd}</option>)}
            </select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="question-topic">Topik pertanyaan</Label>
            <select id="question-topic" className="w-full rounded-md border p-2 text-sm" value={topic} onChange={event => setTopic(event.target.value)}>
              {Object.entries(topics).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          <div className="space-y-2 md:col-span-2">
            <Label htmlFor="question-body">Pertanyaan sintetis</Label>
            <textarea id="question-body" disabled={busy || blocked} className="min-h-24 w-full rounded-md border p-3 text-sm" value={body} onChange={event => setBody(event.target.value)} minLength={3} maxLength={1000} required placeholder="Jelaskan rincian yang ingin diperiksa tanpa menambahkan informasi pribadi." />
          </div>
          {error ? <p role="alert" className="text-sm text-red-700 md:col-span-2">{error}</p> : null}
          <Button disabled={busy || blocked}>{busy ? "Membuka…" : "Kirim pertanyaan slip"}</Button>
        </form>
      )}
    </section>
  )
}

function CaseThread({ detail, assignees, onSaved, onReload, onBusy }: {
  detail: CaseDetail
  assignees: Assignee[]
  onSaved: (value: CaseDetail) => Promise<void>
  onReload: () => Promise<void>
  onBusy: (value: boolean) => void
}) {
  const { user } = useLocalSession()
  const [body, setBody] = useState("")
  const [assigneeId, setAssigneeId] = useState(String(detail.assignee?.id ?? user.id))
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const employee = user.role === "employee"
  const canManage = user.role === "admin" || (user.role === "reviewer" && detail.assignee?.id === user.id)
  const canClaim = user.role === "reviewer" && !detail.assignee

  async function mutate(endpoint: string, input: Record<string, unknown>) {
    setBusy(true)
    onBusy(true)
    setError("")
    try {
      const next = await workspaceRequest<CaseDetail>(`/api/payslip-cases/${detail.id}/${endpoint}`, {
        method: "POST",
        body: JSON.stringify({ ...input, version: detail.version }),
      })
      await onSaved(next)
      setBody("")
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Perubahan tidak dapat disimpan")
    } finally {
      setBusy(false)
      onBusy(false)
    }
  }

  function reply(event: FormEvent) {
    event.preventDefault()
    void mutate("reply", { body })
  }

  return (
    <section className="min-w-0 rounded-xl border bg-white p-5" aria-label={`Percakapan pertanyaan ${detail.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Pertanyaan #{detail.id}</h2>
          <p className="mt-1 text-sm text-teal-700">{statuses[detail.status]} · {topics[detail.topic]}</p>
        </div>
        <Button variant="outline" size="sm" disabled={busy} onClick={onReload}>Muat ulang percakapan</Button>
      </div>
      <p className="mt-3 text-sm">{detail.snapshot.employeeName} · {detail.snapshot.employeeCode}</p>
      <p className="mt-1 text-sm text-slate-600">{detail.snapshot.type.toUpperCase()} · {detail.snapshot.periodStart} – {detail.snapshot.periodEnd}</p>
      <p className="mt-1 text-sm text-slate-600">Penanggung jawab: {detail.assignee?.code ?? "Belum ditetapkan"}{detail.assignee && !detail.assignee.active ? " (akun nonaktif)" : ""}</p>
      <a href={`/api/payslip-cases/${detail.id}/export`} className="mt-3 inline-block text-sm text-teal-700 underline">Unduh jejak pertanyaan CSV</a>
      <p className="mt-1 text-xs text-slate-500">Dibuka {time(detail.createdAt)} · revisi {detail.version}</p>
      <details className="mt-4 rounded-md border p-3">
        <summary className="cursor-pointer text-sm font-medium">Snapshot slip saat pertanyaan dibuka · {rupiah(detail.snapshot.netSalary)}</summary>
        <ul className="mt-3 space-y-2 text-sm">
          {detail.snapshot.components.map((line, index) => (
            <li key={`${index}-${line.name}`} className="flex flex-wrap justify-between gap-2">
              <span>{line.name} · {line.type === "deduction" ? "potongan" : "pendapatan"}</span>
              <span>{rupiah(line.amount)}</span>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-xs text-slate-500">Snapshot ini mempertahankan konteks pertanyaan. Perbaikan penggajian tetap melalui operator dan peninjauan terpisah.</p>
      </details>

      {!employee && detail.status !== "resolved" ? <div className="mt-4 rounded-md bg-slate-50 p-3">
        {user.role === "admin" ? <div className="space-y-2">
          <Label htmlFor="case-assignee">Tetapkan penanggung jawab</Label>
          <select id="case-assignee" className="w-full rounded-md border bg-white p-2 text-sm" value={assigneeId} onChange={event => setAssigneeId(event.target.value)}>
            {assignees.map(person => <option key={person.id} value={person.id}>{person.code}</option>)}
          </select>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => mutate("assign", { assigneeId: Number(assigneeId) })}>Tetapkan penanganan</Button>
        </div> : canClaim ? <Button size="sm" variant="outline" disabled={busy} onClick={() => mutate("assign", { assigneeId: user.id })}>Ambil penanganan</Button> : <p className="text-sm text-slate-600">Operator dapat menambah balasan. Keputusan ditangani peninjau yang ditetapkan atau admin.</p>}
      </div> : null}

      <ol className="mt-5 space-y-4" aria-label="Riwayat percakapan">
        {detail.messages.map(message => <li key={message.id} className="rounded-lg border p-3 text-sm">
          <div className="flex flex-wrap justify-between gap-2">
            <strong>{message.actor_code} · {events[message.kind] ?? message.kind}</strong>
            <time dateTime={message.created_at} className="text-xs text-slate-500">{time(message.created_at)}</time>
          </div>
          <p className="mt-2 whitespace-pre-wrap break-words text-slate-700">{message.body}</p>
        </li>)}
      </ol>
      {detail.resolution ? <div className="mt-4 rounded-md bg-teal-50 p-3 text-sm text-teal-900"><strong>Hasil penanganan</strong><p className="mt-1 whitespace-pre-wrap">{detail.resolution}</p></div> : null}
      <form className="mt-5 space-y-3" onSubmit={reply}>
        <Label htmlFor="case-reply">{detail.status === "resolved" ? "Alasan membuka kembali" : "Balasan atau alasan tindakan"}</Label>
        <textarea id="case-reply" disabled={busy} className="min-h-24 w-full rounded-md border p-3 text-sm" value={body} onChange={event => setBody(event.target.value)} minLength={3} maxLength={1000} required />
        {error ? <p role="alert" className="text-sm text-red-700">{error}</p> : null}
        <div className="flex flex-wrap gap-2">
          {detail.status !== "resolved" ? <Button disabled={busy || body.trim().length < 3}>Kirim balasan</Button> : null}
          {canManage && detail.status === "in_review" ? <Button type="button" variant="outline" disabled={busy || body.trim().length < 3} onClick={() => mutate("transition", { action: "request_information", body })}>Minta informasi karyawan</Button> : null}
          {canManage && detail.status !== "resolved" ? <Button type="button" variant="outline" disabled={busy || body.trim().length < 3} onClick={() => mutate("transition", { action: "resolve", body })}>Selesaikan pertanyaan</Button> : null}
          {detail.status === "resolved" && (employee || canManage) ? <Button type="button" variant="outline" disabled={busy || body.trim().length < 3} onClick={() => mutate("transition", { action: "reopen", body })}>Buka kembali pertanyaan</Button> : null}
        </div>
      </form>
      {!employee ? <Link href="/review" className="mt-4 inline-block text-sm text-teal-700 underline">Buka peninjauan penggajian</Link> : null}
    </section>
  )
}

function CaseWorkspace() {
  const { user } = useLocalSession()
  const employee = user.role === "employee"
  const [listing, setListing] = useState<CaseList | null>(null)
  const [status, setStatus] = useState("")
  const [mine, setMine] = useState(false)
  const [page, setPage] = useState(1)
  const [topicFilter, setTopicFilter] = useState("")
  const [search, setSearch] = useState("")
  const [searchDraft, setSearchDraft] = useState("")
  const [loadingList, setLoadingList] = useState(false)
  const [threadBusy, setThreadBusy] = useState(false)
  const [workload, setWorkload] = useState<Workload | null>(null)
  const [selected, setSelected] = useState<number | null>(null)
  const [detail, setDetail] = useState<CaseDetail | null>(null)
  const [slips, setSlips] = useState<SlipOption[]>([])
  const [assignees, setAssignees] = useState<Assignee[]>([])
  const [error, setError] = useState("")
  const query = new URLSearchParams({ status, mine: String(mine), page: String(page), topic: topicFilter, search }).toString()

  useEffect(() => {
    const controller = new AbortController()
    setError("")
    setLoadingList(true)
    workspaceRequest<CaseList>(`/api/payslip-cases?${query}`, { signal: controller.signal }).then(result => {
      setListing(result)
      setSelected(current => result.cases.some(item => item.id === current) ? current : result.cases[0]?.id ?? null)
    }).catch(failure => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Daftar tidak dapat dimuat")
    }).finally(() => {
      if (!controller.signal.aborted) setLoadingList(false)
    })
    return () => controller.abort()
  }, [query])

  useEffect(() => {
    let active = true
    const request = employee
      ? workspaceRequest<{ slips: SlipOption[] }>("/api/self-service")
      : workspaceRequest<{ users: Assignee[] }>("/api/payslip-cases/assignees")
    request.then(result => {
      if (!active) return
      if ("slips" in result) setSlips(result.slips)
      else setAssignees(result.users)
    }).catch(failure => {
      if (active) setError(failure instanceof Error ? failure.message : "Pilihan akun tidak dapat dimuat")
    })
    return () => { active = false }
  }, [employee])

  useEffect(() => {
    if (employee) return
    let active = true
    workspaceRequest<Workload>("/api/payslip-cases/workload").then(result => {
      if (active) setWorkload(result)
    }).catch(failure => {
      if (active) setError(failure instanceof Error ? failure.message : "Beban penanganan tidak dapat dimuat")
    })
    return () => { active = false }
  }, [employee])

  useEffect(() => {
    if (!selected) {
      setDetail(null)
      return
    }
    let active = true
    setDetail(null)
    workspaceRequest<CaseDetail>(`/api/payslip-cases/${selected}`).then(result => {
      if (active) setDetail(result)
    }).catch(failure => {
      if (active) setError(failure instanceof Error ? failure.message : "Percakapan tidak dapat dimuat")
    })
    return () => { active = false }
  }, [selected])

  async function saved(value: CaseDetail) {
    setDetail(value)
    const result = await workspaceRequest<CaseList>(`/api/payslip-cases?${query}`)
    setListing(result)
    if (result.pagination.page > result.pagination.pages) setPage(result.pagination.pages)
    if (!employee) setWorkload(await workspaceRequest<Workload>("/api/payslip-cases/workload"))
  }

  async function created(value: CaseDetail) {
    setStatus("")
    setMine(false)
    setPage(1)
    setTopicFilter("")
    setSearch("")
    setSearchDraft("")
    setSelected(value.id)
    setDetail(value)
    setListing(await workspaceRequest<CaseList>("/api/payslip-cases?page=1"))
  }

  async function reloadDetail() {
    try {
      if (selected) await saved(await workspaceRequest<CaseDetail>(`/api/payslip-cases/${selected}`))
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Percakapan tidak dapat dimuat ulang")
    }
  }

  return (
    <div className="space-y-6">
      <Header title="Pertanyaan slip" description="Percakapan terarah tentang rincian slip sintetis, dengan penanggung jawab, tindak lanjut, dan hasil yang tercatat." />
      {employee ? <QuestionForm slips={slips} onCreated={created} blocked={threadBusy} /> : null}
      {error ? <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-red-800">{error}</p> : null}
      {listing ? <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {[["Terbuka", listing.summary.open], ["Sedang ditangani", listing.summary.inReview], ["Menunggu karyawan", listing.summary.waitingEmployee], ["Selesai", listing.summary.resolved]].map(([label, count]) => <div key={label} className="rounded-lg border bg-white p-4"><p className="text-sm text-slate-600">{label}</p><p className="mt-1 text-2xl font-semibold">{count}</p></div>)}
      </div> : <p role="status">Memuat daftar pertanyaan…</p>}
      {!employee && listing ? <p className="text-sm text-slate-600">{listing.summary.unassigned} pertanyaan aktif belum ditetapkan · {listing.summary.assignedToMe} pertanyaan aktif ditangani akun Anda.</p> : null}
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(260px,0.8fr)_minmax(0,1.5fr)]">
        <section className="rounded-xl border bg-white p-4">
          <Label htmlFor="case-status">Filter status pertanyaan</Label>
          <select id="case-status" className="mt-2 w-full rounded-md border p-2 text-sm" value={status} disabled={threadBusy} onChange={event => { setStatus(event.target.value); setPage(1) }}>
            <option value="">Semua status</option>
            {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <Label htmlFor="case-topic-filter" className="mt-4 block">Filter topik</Label>
          <select id="case-topic-filter" className="mt-2 w-full rounded-md border p-2 text-sm" value={topicFilter} disabled={threadBusy} onChange={event => { setTopicFilter(event.target.value); setPage(1) }}>
            <option value="">Semua topik</option>
            {Object.entries(topics).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          {!employee ? <form className="mt-4 space-y-2" onSubmit={event => { event.preventDefault(); setSearch(searchDraft); setPage(1) }}>
            <Label htmlFor="case-search">Kode karyawan sintetis</Label>
            <Input id="case-search" value={searchDraft} onChange={event => setSearchDraft(event.target.value)} maxLength={40} placeholder="DEMO-A" />
            <Button size="sm" variant="outline" disabled={threadBusy}>Cari pertanyaan</Button>
          </form> : null}
          {!employee ? <label className="mt-3 flex items-center gap-2 text-sm"><Input type="checkbox" className="h-4 w-4" checked={mine} disabled={threadBusy} onChange={event => { setMine(event.target.checked); setPage(1) }} />Ditugaskan kepada saya</label> : null}
          <div className="mt-4 space-y-2">
            {listing?.cases.map(item => <button key={item.id} type="button" disabled={threadBusy} onClick={() => setSelected(item.id)} className={`w-full rounded-lg border p-3 text-left text-sm ${selected === item.id ? "border-teal-600 bg-teal-50" : "hover:bg-slate-50"}`} aria-pressed={selected === item.id}>
              <span className="font-semibold">#{item.id} · {item.snapshot.employeeCode}</span>
              <span className="mt-1 block">{topics[item.topic]}</span>
              <span className="mt-1 block text-xs text-slate-600">{item.snapshot.periodStart} · {statuses[item.status]}</span>
              <span className="mt-1 block text-xs text-slate-500">{item.assignee?.code ?? "Belum ditetapkan"}</span>
            </button>)}
            {listing && !listing.cases.length ? <p className="py-4 text-sm text-slate-600">Tidak ada pertanyaan pada filter ini.</p> : null}
          </div>
          {listing ? <div className="mt-4 border-t pt-3 text-sm">
            <p>{listing.pagination.total} pertanyaan · halaman {listing.pagination.page}/{listing.pagination.pages}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={threadBusy || loadingList || listing.pagination.page <= 1} onClick={() => setPage(listing.pagination.page - 1)}>Sebelumnya</Button>
              <Button size="sm" variant="outline" disabled={threadBusy || loadingList || listing.pagination.page >= listing.pagination.pages} onClick={() => setPage(listing.pagination.page + 1)}>Berikutnya</Button>
            </div>
            {loadingList ? <p role="status" className="mt-2 text-xs text-slate-500">Memuat halaman…</p> : null}
          </div> : null}
        </section>
        {detail ? <CaseThread key={detail.id} detail={detail} assignees={assignees} onSaved={saved} onReload={reloadDetail} onBusy={setThreadBusy} /> : selected ? <p role="status">Memuat percakapan…</p> : <section className="rounded-xl border bg-white p-5 text-sm text-slate-600">Pilih pertanyaan untuk membaca snapshot slip dan percakapannya.</section>}
      </div>
      {!employee && workload ? <section className="rounded-xl border bg-white p-5">
        <h2 className="text-lg font-semibold">Beban penanganan workspace</h2>
        <p className="mt-2 text-sm text-slate-600">Semua pertanyaan, terlepas dari filter daftar. {workload.summary.stale} pertanyaan aktif belum diperbarui selama sedikitnya {workload.staleAfterDays} hari; ini indikator tindak lanjut demo, bukan tenggat layanan kontraktual.</p>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b">
                <th className="py-2">Penanggung jawab</th>
                <th>Terbuka</th>
                <th>Ditangani</th>
                <th>Menunggu karyawan</th>
                <th>Perlu tindak lanjut</th>
                <th>Usia tertua</th>
                <th>Selesai</th>
                <th>Rerata durasi selesai</th>
              </tr>
            </thead>
            <tbody>
              {workload.rows.map(row => <tr key={row.id} className="border-b">
                <td className="py-3">{row.code}{!row.active ? " (nonaktif)" : ""}</td>
                <td>{row.open}</td>
                <td>{row.inReview}</td>
                <td>{row.waitingEmployee}</td>
                <td className={row.stale ? "font-medium text-amber-800" : ""}>{row.stale}</td>
                <td>{row.oldestDays} hari</td>
                <td>{row.resolved}</td>
                <td>{row.averageResolutionHours === null ? "Belum ada" : `${row.averageResolutionHours} jam`}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-xs text-slate-500">Durasi menghitung waktu sejak pertanyaan dibuka hingga penyelesaian terakhir untuk pertanyaan yang kini selesai. Pertanyaan yang dibuka kembali dihitung aktif. Akun penanggung jawab nonaktif tetap terlihat agar dapat ditugaskan ulang.</p>
      </section> : null}
    </div>
  )
}

export default function PayslipCasePage() {
  return <AppLayout><CaseWorkspace /></AppLayout>
}
