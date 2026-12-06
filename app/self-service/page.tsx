"use client"

import { useEffect, useState } from "react"
import { AppLayout } from "@/components/layout/app-layout"
import { Header } from "@/components/layout/header"
import { workspaceRequest } from "@/lib/workspace-client"
import { Button } from "@/components/ui/button"

type Slip = {
  id: number
  runId: number
  type: string
  employee_name: string
  employee_code: string
  periodStart: string
  periodEnd: string
  runStatus: string
  gross_salary: number
  total_deductions: number
  net_salary: number
  acknowledgedAt: string | null
  components: { name: string; type: string; amount: number }[]
}

function rupiah(value: number) {
  return new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR", maximumFractionDigits: 0 }).format(value)
}

function EmployeeSlips() {
  const [slips, setSlips] = useState<Slip[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState<number | null>(null)

  useEffect(() => {
    let active = true
    workspaceRequest<{ slips: Slip[] }>("/api/self-service").then(result => {
      if (active) {
        setSlips(result.slips)
        setLoading(false)
      }
    }).catch(failure => {
      if (active) {
        setError(failure instanceof Error ? failure.message : "Slip tidak dapat dimuat")
        setLoading(false)
      }
    })
    return () => { active = false }
  }, [])

  async function acknowledge(id: number) {
    setBusy(id)
    setError("")
    try {
      const result = await workspaceRequest<{ slip: Slip }>(`/api/self-service/${id}/acknowledge`, { method: "POST" })
      setSlips(current => current.map(slip => slip.id === id ? result.slip : slip))
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Tanda baca tidak dapat disimpan")
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-6">
      <Header title="Slip saya" description="Rincian penggajian dan THR sintetis yang telah ditinjau dan diterbitkan untuk akun Anda." />
      {error ? <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-red-800">{error}</p> : null}
      {loading ? <p role="status">Memuat slip Anda…</p> : null}
      {!loading && !slips.length && !error ? <section className="rounded-xl border bg-white p-6"><h2 className="font-semibold">Belum ada slip tersedia</h2><p className="mt-2 text-sm text-slate-600">Slip muncul setelah peninjau terpisah menyetujui rincian terbaru dan penggajian diterbitkan. Draf dan data karyawan lain tidak ditampilkan.</p></section> : null}
      {slips.map(slip => <article key={slip.id} className="rounded-xl border bg-white p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div><p className="text-sm font-medium text-teal-700">{slip.type.toUpperCase()} · {slip.runStatus === "paid" ? "Sudah dibayar" : "Diterbitkan"}</p><h2 className="mt-1 text-lg font-semibold">{slip.periodStart} – {slip.periodEnd}</h2><p className="mt-1 text-sm text-slate-600">{slip.employee_name} · {slip.employee_code}</p></div>
          <p className="text-xl font-semibold">{rupiah(slip.net_salary)}</p>
        </div>
        <div className="mt-5 overflow-x-auto">
          <table className="w-full text-left text-sm"><thead><tr className="border-b"><th className="py-2">Komponen</th><th>Jenis</th><th className="text-right">Nominal</th></tr></thead><tbody>{slip.components.map((line, index) => <tr key={`${index}-${line.name}`} className="border-b"><td className="py-3">{line.name}</td><td>{line.type === "deduction" ? "Potongan" : "Pendapatan"}</td><td className="text-right">{rupiah(line.amount)}</td></tr>)}</tbody></table>
        </div>
        <dl className="mt-4 space-y-2 text-sm"><div className="flex justify-between"><dt>Total pendapatan</dt><dd>{rupiah(slip.gross_salary)}</dd></div><div className="flex justify-between"><dt>Total potongan</dt><dd>{rupiah(slip.total_deductions)}</dd></div><div className="flex justify-between font-semibold"><dt>Gaji bersih</dt><dd>{rupiah(slip.net_salary)}</dd></div></dl>
        <div className="mt-5 border-t pt-4">
          {slip.acknowledgedAt ? <p role="status" className="text-sm text-teal-700">Anda menandai slip ini sudah dibaca pada {new Date(slip.acknowledgedAt).toLocaleString("id-ID")}.</p> : <Button variant="outline" disabled={busy !== null} onClick={() => acknowledge(slip.id)}>{busy === slip.id ? "Menyimpan…" : "Tandai sudah saya baca"}</Button>}
          <p className="mt-2 text-xs text-slate-500">Tanda baca adalah konfirmasi bahwa slip sudah dilihat, bukan persetujuan perhitungan atau bukti transfer bank.</p>
        </div>
      </article>)}
    </div>
  )
}

export default function SelfServicePage() {
  return <AppLayout><EmployeeSlips /></AppLayout>
}
