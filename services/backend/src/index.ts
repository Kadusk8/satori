import Fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'
import cron from 'node-cron'
import { webhookEvolutionRoutes } from './routes/webhook-evolution.js'
import { sendWhatsappRoutes } from './routes/send-whatsapp.js'
import { metaCapiRoutes } from './routes/meta-capi.js'
import { sandboxRoutes } from './routes/sandbox.js'
import { runScheduleReminder } from './cron/schedule-reminder.js'
import { runProcessFollowUps } from './cron/process-follow-ups.js'
import { runResetMonthlyMessageCounts } from './cron/reset-monthly-counts.js'
import { runMonitorAiQuality } from './cron/monitor-ai-quality.js'
import { runCheckConnections } from './cron/check-connections.js'
import { runDailyHealthReport } from './cron/daily-health-report.js'

// Sem BACKEND_TOKEN as rotas internas ficariam abertas: aborta em vez de subir inseguro.
if (!process.env.BACKEND_TOKEN) {
  console.error('[startup] BACKEND_TOKEN é obrigatório — abortando.')
  process.exit(1)
}

// bodyLimit acima do default (1MB) — a Evolution às vezes envia mídia (áudio/imagem)
// embutida em base64 direto no payload do webhook, e o default rejeitava com 413 antes
// mesmo de chegar na nossa lógica. Sem isso, a Evolution ficava em loop de retry
// infinito tentando entregar o mesmo evento pra sempre (visto em produção: mesmo
// tenant, mesmo evento, repetindo a cada ~15-30s por horas).
// - logger: o segredo do webhook vem em ?ts= — nunca vai pro log (redige a query string).
// - trustProxy: process.env.TRUST_PROXY ?? 'loopback,linklocal,uniquelocal', // confia só em proxies de rede privada (Docker/Swarm)
//   limit seria um balde único compartilhado por todos os tenants. Ajuste TRUST_PROXY se necessário.
const app = Fastify({
  logger: {
    serializers: {
      req(req) {
        return { method: req.method, url: req.url?.split('?')[0], remoteAddress: req.ip }
      },
    },
  },
  trustProxy: process.env.TRUST_PROXY ?? 'loopback,linklocal,uniquelocal', // confia só em proxies de rede privada (Docker/Swarm)
  bodyLimit: 25 * 1024 * 1024,
})

// Proteção básica contra brute-force do webhook_secret (?ts=) e abuso geral —
// ambas as rotas são públicas (a Evolution Go não autentica webhooks de saída).
await app.register(rateLimit, {
  max: 100,
  timeWindow: '1 minute',
})

app.get('/health', async () => ({ ok: true }))

await app.register(webhookEvolutionRoutes)
await app.register(sendWhatsappRoutes)
await app.register(metaCapiRoutes)
await app.register(sandboxRoutes)

// Lembretes de agendamento: a cada 15 minutos (equivalente ao pg_cron antigo)
cron.schedule('*/15 * * * *', () => {
  runScheduleReminder().catch((err) => app.log.error({ err }, '[cron] schedule-reminder falhou'))
})

// Follow-ups pendentes: a cada 60 minutos
cron.schedule('0 * * * *', () => {
  runProcessFollowUps().catch((err) => app.log.error({ err }, '[cron] process-follow-ups falhou'))
})

// Reset do contador mensal de mensagens: meia-noite do dia 1 de cada mês
// (equivalente ao job pg_cron 'reset-monthly-message-counts', comentado em
// db/schema.sql por depender de pg_net/pg_cron indisponíveis no Neon).
cron.schedule('0 0 1 * *', () => {
  runResetMonthlyMessageCounts().catch((err) => app.log.error({ err }, '[cron] reset-monthly-counts falhou'))
})

// Status real do WhatsApp de cada empresa ativa: a cada 2 minutos. Rede de segurança pro
// caso do Evolution Go cair sem mandar (ou sem conseguir tratar) o evento de desconexão.
cron.schedule('*/2 * * * *', () => {
  runCheckConnections().catch((err) => app.log.error({ err }, '[cron] check-connections falhou'))
})

// Relatório diário de saúde do WhatsApp (chave recusada, desconectado, sem mensagens há 24h):
// 8h de Brasília, repete todo dia enquanto houver problema.
cron.schedule(
  '0 8 * * *',
  () => {
    runDailyHealthReport().catch((err) => app.log.error({ err }, '[cron] daily-health-report falhou'))
  },
  { timezone: 'America/Sao_Paulo' },
)

// Monitor de qualidade da IA: 1x/dia às 9:00 AM (WORKSTREAM B)
cron.schedule('0 9 * * *', () => {
  runMonitorAiQuality().catch((err) => app.log.error({ err }, '[cron] monitor-ai-quality falhou'))
})

const port = Number(process.env.PORT ?? 3001)
app.listen({ port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err)
  process.exit(1)
})
