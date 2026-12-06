import { handleReviewRequest } from "@/lib/payroll-workspace"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export async function GET(request: Request) {
  return handleReviewRequest(request)
}
export async function POST(request: Request) {
  return handleReviewRequest(request)
}
