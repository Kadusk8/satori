import { NextResponse } from 'next/server'

// Build em produção agora — o app aberto compara com a build do JS que está rodando e se
// atualiza sozinho quando há deploy novo (ver lib/pwa/app-version.ts). Sem dado sensível.
export const dynamic = 'force-dynamic'

export function GET() {
  return NextResponse.json(
    { buildId: process.env.NEXT_PUBLIC_BUILD_ID ?? null },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } }
  )
}
