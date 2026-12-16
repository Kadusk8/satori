// Versão do app (uma por deploy) e recuperação de "versão velha aberta".
//
// Problema: a aba/app instalado aberto durante um deploy continua com o JS antigo. As Server
// Actions mudam de identificador a cada build, então a primeira chamada depois do deploy falha com
// `Server Action "…" was not found on the server` (visto em produção ao carregar o kanban). A
// solução é recarregar a página — aqui isso acontece sozinho.

/** Build que gerou o JS desta página (inlined no build via next.config `env`). */
export const CLIENT_BUILD_ID: string | null = process.env.NEXT_PUBLIC_BUILD_ID ?? null

const STALE_ACTION_RE = /server action .* was not found|failed-to-find-server-action|failed to find server action/i

/** Erro de Server Action que só acontece quando o JS aberto é de um deploy anterior. */
export function isStaleDeploymentError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return STALE_ACTION_RE.test(message)
}

/** Build que está no servidor agora (null se não deu pra saber — offline, sessão expirada...). */
export async function fetchServerBuildId(): Promise<string | null> {
  try {
    const res = await fetch('/api/version', { cache: 'no-store' })
    if (!res.ok) return null
    const body: unknown = await res.json()
    if (typeof body !== 'object' || body === null) return null
    const { buildId } = body as { buildId?: unknown }
    return typeof buildId === 'string' && buildId ? buildId : null
  } catch {
    return null
  }
}

const RELOAD_GUARD_KEY = 'satori:version-reload-at'
const RELOAD_GUARD_MS = 30_000
const RELOADED_FOR_KEY = 'satori:version-reloaded-for'

/**
 * Já recarregamos por causa desta build do servidor e o JS continua diferente? Então recarregar
 * de novo não resolve (ex: ID inconsistente entre navegador e servidor) — não insiste até o
 * servidor mudar de build outra vez.
 */
export function alreadyReloadedFor(serverBuildId: string): boolean {
  try {
    return sessionStorage.getItem(RELOADED_FOR_KEY) === serverBuildId
  } catch {
    return false
  }
}

/**
 * Recarrega a página pra pegar a versão nova. No máximo uma vez a cada 30s, pra nunca entrar em
 * loop se o servidor estiver no meio de um deploy (ou se o erro tiver outra causa).
 */
export function reloadForNewVersion(serverBuildId?: string): boolean {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) ?? 0)
    if (Date.now() - last < RELOAD_GUARD_MS) return false
    sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()))
    if (serverBuildId) sessionStorage.setItem(RELOADED_FOR_KEY, serverBuildId)
  } catch {
    // sessionStorage indisponível (modo privado antigo): recarrega mesmo assim
  }
  window.location.reload()
  return true
}
