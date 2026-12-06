import { handleAuthRequest } from "@/lib/local-auth"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export async function GET(request: Request) {
  return handleAuthRequest(request)
}
export async function POST(request: Request) {
  return handleAuthRequest(request)
}
