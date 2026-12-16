// Relatório diário de saúde do WhatsApp por empresa, por e-mail.
//
// Por que existe: o alerta do connection-watch manda UM e-mail por queda. Na pane de
// 19/11 a 04/12/2026 a Evolution Go recriou as instâncias (token novo, webhook vazio) e
// nenhum cliente recebeu mensagem por 15 dias — o único aviso se perdeu. Este relatório
// se repete todo dia enquanto houver problema, e pega também o caso "conectado mas sem
// receber nada" (webhook vazio/errado), que o status da conexão não mostra.

import { pool } from '../db/index.js'
import { getEvolutionClient } from '../shared/evolution-client.js'
import { escapeHtml, sendAlertEmail, UNAUTHORIZED_HINT } from '../shared/alert-email.js'

export interface TenantHealthInput {
  id: string
  name: string
  /** state do checkConnection: open | connecting | close | unauthorized | not_found | error */
  state: string
  lastCustomerMessageAt: Date | null
  /** mensagens de cliente nos 14 dias antes da janela de silêncio — mede se a empresa costuma receber */
  recentCustomerMessages: number
}

export interface HealthProblem {
  id: string
  name: string
  kind: 'unauthorized' | 'disconnected' | 'silent'
  detail: string
}

const SILENT_HOURS = 24

export function diagnoseTenants(tenants: TenantHealthInput[], now: Date): HealthProblem[] {
  const problems: HealthProblem[] = []
  for (const t of tenants) {
    if (t.state === 'unauthorized') {
      problems.push({ id: t.id, name: t.name, kind: 'unauthorized', detail: UNAUTHORIZED_HINT })
      continue
    }
    if (t.state !== 'open') {
      problems.push({
        id: t.id,
        name: t.name,
        kind: 'disconnected',
        detail: `WhatsApp fora (estado: ${t.state}). Se estiver deslogado, precisa ler o QR de novo.`,
      })
      continue
    }
    // Conectado: só estranha o silêncio se a empresa costuma receber mensagem.
    if (t.recentCustomerMessages === 0) continue
    const hours = t.lastCustomerMessageAt ? (now.getTime() - t.lastCustomerMessageAt.getTime()) / 3_600_000 : Infinity
    if (hours > SILENT_HOURS) {
      const since = t.lastCustomerMessageAt ? `há ${Math.floor(hours / 24)}d ${Math.floor(hours % 24)}h` : 'nunca'
      problems.push({
        id: t.id,
        name: t.name,
        kind: 'silent',
        detail: `Conectado, mas nenhuma mensagem de cliente chegou ${since}. Pode ser o webhook da instância vazio ou apontando pra outro lugar — use "Reconectar" no painel.`,
      })
    }
  }
  return problems
}

const KIND_LABEL: Record<HealthProblem['kind'], string> = {
  unauthorized: '🔑 Chave recusada',
  disconnected: '📵 Desconectado',
  silent: '🔇 Sem mensagens',
}

export function buildHealthReportEmail(problems: HealthProblem[], appUrl: string): { subject: string; html: string } {
  const base = appUrl.replace(/\/$/, '')
  const items = problems
    .map(
      (p) =>
        `<li><strong>${escapeHtml(p.name.trim())}</strong> — ${KIND_LABEL[p.kind]}<br>${escapeHtml(p.detail)}<br><a href="${base}/admin/tenants/${p.id}">Abrir no painel</a></li>`,
    )
    .join('\n')
  const n = problems.length
  return {
    subject: `⚠️ Satori: ${n} empresa${n > 1 ? 's' : ''} com problema no WhatsApp`,
    html: `<p>Relatório diário — este e-mail se repete todo dia enquanto o problema existir.</p>
<ul>
${items}
</ul>
<p>Enquanto isso, a IA não recebe nem responde mensagens dessas empresas.</p>`,
  }
}

export async function runDailyHealthReport(): Promise<void> {
  const { rows } = await pool.query<{
    id: string
    name: string
    last_at: Date | null
    recent: string
  }>(
    `select t.id, t.name,
            (select max(m.created_at) from messages m
               join conversations c on c.id = m.conversation_id
              where m.tenant_id = t.id and m.sender_type = 'customer' and not c.is_sandbox) as last_at,
            (select count(*) from messages m
               join conversations c on c.id = m.conversation_id
              where m.tenant_id = t.id and m.sender_type = 'customer' and not c.is_sandbox
                and m.created_at > now() - interval '${14 + SILENT_HOURS / 24} days'
                and m.created_at <= now() - interval '${SILENT_HOURS} hours') as recent
       from tenants t
      where t.status = 'active' and t.evolution_api_url is not null and t.evolution_api_key is not null`,
  )

  const inputs: TenantHealthInput[] = []
  for (const r of rows) {
    const state = await getEvolutionClient(r.id, process.env.ENCRYPTION_KEY)
      .then((c) => c.checkConnection())
      .then((s) => s.state)
      .catch(() => 'error')
    inputs.push({
      id: r.id,
      name: r.name,
      state,
      lastCustomerMessageAt: r.last_at,
      recentCustomerMessages: Number(r.recent),
    })
  }

  const problems = diagnoseTenants(inputs, new Date())
  if (problems.length === 0) {
    console.log(`[daily-health-report] ${inputs.length} empresa(s) ok`)
    return
  }
  console.warn(`[daily-health-report] ${problems.length} problema(s): ${problems.map((p) => `${p.name.trim()}=${p.kind}`).join(', ')}`)
  const { subject, html } = buildHealthReportEmail(problems, process.env.APP_PUBLIC_URL ?? 'https://satori.ia.br')
  await sendAlertEmail(subject, html)
}
