import { handlePayslipCaseRequest } from "@/lib/payslip-cases"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: Request) {
  return handlePayslipCaseRequest(request)
}

export async function POST(request: Request) {
  return handlePayslipCaseRequest(request)
}
