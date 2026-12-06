export async function workspaceRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...options,
    cache: "no-store",
    headers: { "Content-Type": "application/json", ...options.headers },
  })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error || "Permintaan gagal")
  return payload as T
}
