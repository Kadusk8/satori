// Processa follow-ups pendentes — porta de
// supabase/functions/process-follow-ups/index.ts. Antes disparado por
// pg_cron+pg_net a cada 60min; aqui via node-cron no mesmo processo.
// Antes delegava o envio pra send-whatsapp via fetch interno; aqui chama a
// função diretamente (mesmo processo).

import { getTenantLlmKeys, getAgentLlmKey, pool } from '../db/index.js'
import { callLLM, type LLMProvider } from '../shared/llm-client.js'
import { recordLLMUsage } from '../shared/llm-usage.js'
import { sendWhatsAppMessage } from '../core/send-whatsapp.js'
import { isContactBlockedByTags } from '../shared/contact-block.js'
import { isBlockedByTestMode } from '../shared/test-mode.js'
import { isWithinBusinessHours, isConversationClosing, type BusinessHours } from '../core/process-message.js'

const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? null

interface FollowUpRow {
  id: string
  tenant_id: string
  contact_id: string
  conversation_id: string
  ai_agent_id: string
  attempt_number: number
  context: string | null
  contact_number: string
  contact_whatsapp_name: string | null
  contact_custom_name: string | null
  contact_tags: string[]
  whatsapp_label_names: string[] | null
  blocked_labels: string[]
  agent_model: string
  agent_system_prompt: string
  agent_follow_up_delay_hours: number
  agent_follow_up_max_attempts: number
  agent_follow_up_message_template: string | null
  agent_llm_provider: LLMProvider
  tenant_name: string
  tenant_anthropic_key: string | null
  tenant_openai_key: string | null
  tenant_gemini_key: string | null
  tenant_business_hours: BusinessHours
  tenant_timezone: string
}

async function generateFollowUpMessage(row: FollowUpRow, llmKeys: { anthropic_api_key: string | null; openai_api_key: string | null; gemini_api_key: string | null; openrouter_api_key: string | null }): Promise<string> {
  const contactName = row.contact_custom_name ?? row.contact_whatsapp_name ?? 'cliente'

  if (row.agent_follow_up_message_template) {
    return row.agent_follow_up_message_template
      .replace('{nome_cliente}', contactName)
      .replace('{nome_empresa}', row.tenant_name)
      .replace('{tentativa}', String(row.attempt_number))
  }

  // Follow-ups já enviados nesta conversa. Sem isso o LLM gerava três mensagens quase idênticas
  // em dias seguidos ("Olá, {nome}! Espero que esteja bem. Gostaria de saber se ainda tem
  // interesse...") — o cliente lê como spam automático, e foi exatamente essa a reclamação.
  const previousRes = await pool.query<{ message_content: string | null }>(
    `select message_content from follow_ups
     where conversation_id = $1 and message_content is not null and sent_at is not null
     order by sent_at asc limit 5`,
    [row.conversation_id]
  )
  const previousMessages = previousRes.rows.map((r) => r.message_content).filter((m): m is string => !!m)

  const systemPrompt = `${row.agent_system_prompt}

## Tarefa específica
Você está enviando uma mensagem de follow-up para um cliente que não respondeu.
A mensagem deve ser:
- Curta (máx 2 linhas)
- Simpática e não invasiva
- Mencionar o contexto anterior (o produto que ele estava vendo) se disponível — é o motivo do contato
- Não deve parecer uma mensagem automática/robô
- Não usar listas ou formatação complexa — apenas texto natural
- Terminar com uma pergunta aberta simples

PROIBIDO: abrir com "Espero que esteja bem" / "Espero que esteja tudo bem com você", usar
"Gostaria de saber se..." ou qualquer fórmula de e-mail formal. Escreva como um vendedor
digitando rápido no WhatsApp.
${previousMessages.length > 0 ? `
## Follow-ups que você JÁ mandou para este cliente (ele não respondeu a nenhum)
${previousMessages.map((m, i) => `${i + 1}. "${m}"`).join('\n')}

A nova mensagem tem que ser CLARAMENTE diferente dessas — outra abertura, outro ângulo, mais
curta que as anteriores. Repetir a mesma pergunta de novo só reforça que é um robô.
` : ''}
Esta é a tentativa número ${row.attempt_number}. Ajuste o tom conforme necessário
(tentativa 1: descontraído; tentativa 2: mais breve; tentativa 3: apenas perguntar se ainda há interesse).`

  const userMessage = row.context
    ? `Envie um follow-up para ${contactName}. Contexto da última conversa: "${row.context}"`
    : `Envie um follow-up para ${contactName}, que entrou em contato recentemente mas não respondeu.`

  try {
    const response = await callLLM({
      model: row.agent_model ?? 'claude-sonnet-4-20250514',
      system: systemPrompt,
      messages: [{ role: 'user', content: userMessage }],
      maxTokens: 200,
      temperature: 0.8,
      provider: row.agent_llm_provider ?? 'anthropic',
      anthropicApiKey: llmKeys.anthropic_api_key ?? undefined,
      openaiApiKey: llmKeys.openai_api_key ?? undefined,
      geminiApiKey: llmKeys.gemini_api_key ?? undefined,
      openrouterApiKey: llmKeys.openrouter_api_key ?? undefined,
    })
    await recordLLMUsage({
      tenantId: row.tenant_id,
      aiAgentId: row.ai_agent_id,
      conversationId: row.conversation_id,
      provider: row.agent_llm_provider ?? 'anthropic',
      source: 'follow_up',
      usage: response.usage,
    })
    return response.text || `Oi ${contactName}! Tudo bem? Precisou de algo? 😊`
  } catch (err) {
    console.error('[process-follow-ups] Erro ao gerar mensagem:', err)
    return `Oi ${contactName}! Ainda posso te ajudar com algo? 😊`
  }
}

async function processFollowUp(row: FollowUpRow): Promise<void> {
  const convRes = await pool.query<{ status: string; last_message_at: Date | null }>(
    `select status, last_message_at from conversations where id = $1`,
    [row.conversation_id]
  )
  const convStatus = convRes.rows[0]?.status
  if (convStatus === 'closed') {
    await pool.query(`update follow_ups set status = 'cancelled' where id = $1`, [row.id])
    return
  }

  // Humano assumiu (ou está pra assumir) o atendimento — a IA nunca manda
  // follow-up nesse caso. Cancela todos os follow-ups pendentes dessa conversa
  // pra não ficar reprocessando a cada execução do cron.
  if (convStatus === 'human_handling' || convStatus === 'waiting_human') {
    await pool.query(`update follow_ups set status = 'cancelled' where conversation_id = $1 and status = 'pending'`, [row.conversation_id])
    return
  }

  // Modo de teste (AI_TEST_ONLY): sem follow-up pra quem não está na lista liberada.
  if (isBlockedByTestMode(row.tenant_id, row.contact_number)) return

  // Trava configurável por tenant: contato com qualquer uma das etiquetas
  // cadastradas em tenants.blocked_labels (CRM ou nativas do WhatsApp) —
  // nunca recebe follow-up automático.
  if (isContactBlockedByTags(row.blocked_labels, row.contact_tags, row.whatsapp_label_names)) {
    await pool.query(`update follow_ups set status = 'cancelled' where id = $1`, [row.id])
    return
  }

  // Cliente encerrou explicitamente o papo na última mensagem dele ("vou aguardar", "depois te
  // chamo", "obrigado por enquanto") — cancela todos os follow-ups pendentes da conversa. Rede
  // de segurança pro caso do cancelamento no process-message ter falhado ou o encerramento ter
  // vindo por um canal que não passou por lá.
  const lastCustomerRes = await pool.query<{ content: string | null }>(
    `select content from messages
     where conversation_id = $1 and sender_type = 'customer' and content is not null
     order by created_at desc limit 1`,
    [row.conversation_id]
  )
  if (isConversationClosing(lastCustomerRes.rows[0]?.content)) {
    await pool.query(`update follow_ups set status = 'cancelled' where conversation_id = $1 and status = 'pending'`, [row.conversation_id])
    console.log(`[process-follow-ups] Cliente encerrou a conversa ${row.conversation_id} ("${lastCustomerRes.rows[0]?.content?.slice(0, 40)}") — follow-ups pendentes cancelados`)
    return
  }

  // Conversa com movimento recente: o cliente voltou a falar (ou nós falamos com ele) depois de
  // este follow-up ter sido agendado. Mandar "ainda posso te ajudar?" em cima de uma conversa
  // viva é o que mais irrita o cliente — e acontecia porque o cancelamento por resposta pode
  // falhar/correr em paralelo com o cron. Reagenda pro delay cheio contado da última mensagem,
  // sem gastar tentativa. O silêncio real de `delayHours` é o único gatilho válido.
  const delayHoursGuard = row.agent_follow_up_delay_hours ?? 24
  const lastMessageAt = convRes.rows[0]?.last_message_at
  if (lastMessageAt) {
    const silentMs = Date.now() - new Date(lastMessageAt).getTime()
    if (silentMs < delayHoursGuard * 60 * 60 * 1000) {
      const nextAt = new Date(new Date(lastMessageAt).getTime() + delayHoursGuard * 60 * 60 * 1000)
      await pool.query(`update follow_ups set scheduled_at = $1 where id = $2`, [nextAt.toISOString(), row.id])
      console.log(`[process-follow-ups] Conversa ${row.conversation_id} teve mensagem há ${Math.round(silentMs / 60000)}min — follow-up ${row.id} reagendado para ${nextAt.toISOString()}`)
      return
    }
  }

  // Fora do horário comercial do tenant: não manda agora. Empurra 1h (mesma
  // cadência do cron horário) sem incrementar attempt_number nem mudar status —
  // a próxima execução reavalia. Evita follow-up chegando de madrugada.
  if (!isWithinBusinessHours(row.tenant_business_hours, row.tenant_timezone)) {
    await pool.query(`update follow_ups set scheduled_at = now() + interval '1 hour' where id = $1`, [row.id])
    return
  }

  const llmKeysRaw = await getTenantLlmKeys(row.tenant_id, ENCRYPTION_KEY)
  const agentLlmKey = await getAgentLlmKey(row.ai_agent_id, ENCRYPTION_KEY)
  const provider = row.agent_llm_provider ?? 'anthropic'
  const llmKeys = {
    anthropic_api_key: (provider === 'anthropic' ? agentLlmKey : null) ?? llmKeysRaw?.anthropic_api_key ?? row.tenant_anthropic_key,
    openai_api_key: (provider === 'openai' ? agentLlmKey : null) ?? llmKeysRaw?.openai_api_key ?? row.tenant_openai_key,
    gemini_api_key: (provider === 'gemini' ? agentLlmKey : null) ?? llmKeysRaw?.gemini_api_key ?? row.tenant_gemini_key,
    openrouter_api_key: provider === 'openrouter' ? agentLlmKey : null,
  }

  const message = await generateFollowUpMessage(row, llmKeys)

  try {
    await sendWhatsAppMessage({
      tenantId: row.tenant_id,
      to: row.contact_number,
      type: 'text',
      text: message,
      conversationId: row.conversation_id,
    })
  } catch (err) {
    console.error(`[process-follow-ups] Falha ao enviar WhatsApp para follow-up ${row.id}:`, err)
    // Não cancela — tenta novamente na próxima execução do cron
    return
  }

  const maxAttempts = row.agent_follow_up_max_attempts ?? 3
  const nextAttempt = row.attempt_number + 1

  if (nextAttempt > maxAttempts) {
    await pool.query(`update follow_ups set status = 'max_reached', sent_at = now(), message_content = $1 where id = $2`, [message, row.id])
  } else {
    const delayHours = row.agent_follow_up_delay_hours ?? 24
    const nextScheduledAt = new Date(Date.now() + delayHours * 60 * 60 * 1000)

    await pool.query(`update follow_ups set status = 'sent', sent_at = now(), message_content = $1 where id = $2`, [message, row.id])
    await pool.query(
      `insert into follow_ups (tenant_id, contact_id, conversation_id, ai_agent_id, scheduled_at, attempt_number, status, context)
       values ($1, $2, $3, $4, $5, $6, 'pending', $7)`,
      [row.tenant_id, row.contact_id, row.conversation_id, row.ai_agent_id, nextScheduledAt.toISOString(), nextAttempt, row.context]
    )
  }
}

export async function runProcessFollowUps(): Promise<{ processed: number; failed: number }> {
  const res = await pool.query<FollowUpRow>(
    `select f.id, f.tenant_id, f.contact_id, f.conversation_id, f.ai_agent_id, f.attempt_number, f.context,
            c.whatsapp_number as contact_number, c.whatsapp_name as contact_whatsapp_name, c.custom_name as contact_custom_name,
            c.tags as contact_tags,
            (select array_agg(distinct lower(wl.name)) from whatsapp_label_associations wla
             join whatsapp_labels wl on wl.tenant_id = wla.tenant_id and wl.label_id = wla.label_id and wl.deleted = false
             where wla.tenant_id = c.tenant_id and wla.labeled = true
               and wla.jid in (c.whatsapp_lid, c.whatsapp_number || '@s.whatsapp.net')) as whatsapp_label_names,
            t.blocked_labels as blocked_labels,
            ag.model as agent_model, ag.system_prompt as agent_system_prompt,
            ag.follow_up_delay_hours as agent_follow_up_delay_hours, ag.follow_up_max_attempts as agent_follow_up_max_attempts,
            ag.follow_up_message_template as agent_follow_up_message_template,
            ag.llm_provider as agent_llm_provider,
            t.name as tenant_name, t.anthropic_api_key as tenant_anthropic_key,
            t.openai_api_key as tenant_openai_key, t.gemini_api_key as tenant_gemini_key,
            t.business_hours as tenant_business_hours, t.timezone as tenant_timezone
     from follow_ups f
     join contacts c on c.id = f.contact_id
     join ai_agents ag on ag.id = f.ai_agent_id
     join tenants t on t.id = f.tenant_id
     where f.status = 'pending' and f.scheduled_at <= now()
     limit 50`
  )

  if (res.rows.length === 0) return { processed: 0, failed: 0 }

  console.log(`[process-follow-ups] Processando ${res.rows.length} follow-up(s)...`)

  let processed = 0
  let failed = 0
  for (const row of res.rows) {
    try {
      await processFollowUp(row)
      processed++
    } catch (err) {
      failed++
      console.error(`[process-follow-ups] Erro ao processar ${row.id}:`, err)
    }
  }

  return { processed, failed }
}
