// Lógica de processamento de eventos da Evolution Go — porta de
// supabase/functions/webhook-evolution/index.ts. Troca Supabase Storage por
// Cloudinary pro áudio, e a invocação de process-message via fetch por uma
// chamada de função direta (mesmo processo Node).

import { and, desc, eq, ne } from 'drizzle-orm'
import { db, pool, getDecryptedEvolutionKey } from '../db/index.js'
import { contacts, conversations, messages, users } from '../db/schema.js'
import { uploadAudio, uploadDocument, uploadImage } from '../shared/cloudinary.js'
import { processMessage } from './process-message.js'
import { triggerEvent, tenantChannel, conversationChannel } from '../shared/realtime.js'
import { isContactBlockedByTags } from '../shared/contact-block.js'
import { createConnectionWatcher } from '../shared/connection-watch.js'
import { buildConnectionAlert, sendAlertEmail, UNAUTHORIZED_HINT } from '../shared/alert-email.js'
import { getEvolutionClient } from '../shared/evolution-client.js'
import { HUMAN_STATUSES, messagePushRecipients } from '../shared/push-recipients.js'

// Reação a quedas do WhatsApp: espera uma janela (o Evolution já tenta voltar sozinho), manda
// reconectar uma vez e avisa por e-mail se não voltar ou se o aparelho foi deslogado.
// Exportado pro cron check-connections alimentar o mesmo estado (sem alerta duplicado).
export const connectionWatcher = createConnectionWatcher({
  graceMs: Number(process.env.CONNECTION_GRACE_MS) || 150_000,
  retryWaitMs: Number(process.env.CONNECTION_RETRY_WAIT_MS) || 20_000,
  checkStatus: async (tenantId) => (await (await getEvolutionClient(tenantId, process.env.ENCRYPTION_KEY)).checkConnection()).connected,
  reconnect: async (tenantId) => (await getEvolutionClient(tenantId, process.env.ENCRYPTION_KEY)).reconnect(),
  setFlag: async (tenantId, connected) => {
    await pool.query(`update tenants set whatsapp_connected = $1 where id = $2`, [connected, tenantId])
  },
  notify: async (tenantId, kind, detail) => {
    const res = await pool.query<{ name: string }>(`select name from tenants where id = $1`, [tenantId])
    // Sem detalhe, tenta dizer a causa: chave recusada não se resolve reconectando.
    if (kind === 'not_recovered' && !detail) {
      const state = await getEvolutionClient(tenantId, process.env.ENCRYPTION_KEY)
        .then((c) => c.checkConnection())
        .then((s) => s.state)
        .catch(() => null)
      if (state === 'unauthorized') detail = UNAUTHORIZED_HINT
    }
    const { subject, html } = buildConnectionAlert(kind, res.rows[0]?.name ?? 'empresa', tenantId, detail)
    await sendAlertEmail(subject, html)
  },
  schedule: (fn, ms) => setTimeout(fn, ms),
  cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
  log: (msg) => console.warn(`[connection-watch] ${msg}`),
})

const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? null

export interface TenantRow {
  id: string
  status: string
  evolution_api_url: string | null
  evolution_api_key: string | null
  evolution_instance_name: string | null
  webhook_secret: string
}

// Referral de anúncio Click-to-WhatsApp — mesmo proto do WhatsApp usado pelo
// Baileys/whatsmeow (contextInfo.externalAdReply), presente em qualquer tipo
// de mensagem que o cliente mande como primeira mensagem ao clicar num
// anúncio do Facebook/Instagram. Formato confirmado contra payload real da
// Evolution Go em 2026-07-12: sourceID/sourceURL vêm com ID/URL maiúsculos
// (não sourceId/sourceUrl como no proto Baileys "clássico"), e ctwaClid é o
// click ID do Meta (mais útil que sourceID pra Conversions API).
interface ExternalAdReplyInfo {
  title?: string
  body?: string
  sourceID?: string
  sourceURL?: string
  ctwaClid?: string
  thumbnailUrl?: string
  mediaType?: number
}

interface ContextInfo {
  externalAdReply?: ExternalAdReplyInfo
}

// Formato real da Evolution Go (baseada na lib Go `whatsmeow`, não no formato
// Baileys clássico) — campos em PascalCase dentro de `Info`/`Message`.
interface EvolutionMessageData {
  Info?: {
    Chat: string
    Sender: string
    SenderAlt?: string
    IsFromMe: boolean
    IsGroup: boolean
    ID: string
    PushName?: string
  }
  Message?: {
    conversation?: string
    extendedTextMessage?: { text: string; contextInfo?: ContextInfo }
    imageMessage?: { caption?: string; url?: string; fileLength?: number | string; contextInfo?: ContextInfo }
    audioMessage?: { url?: string; fileLength?: number | string }
    pttMessage?: { url?: string; fileLength?: number | string }
    documentMessage?: { title?: string; url?: string; fileLength?: number | string }
  }
}

export interface AdReferral {
  title: string | null
  body: string | null
  sourceId: string | null
  sourceUrl: string | null
  ctwaClid: string | null
}

/**
 * Extrai o referral de anúncio (Click-to-WhatsApp) do payload cru, se houver.
 * Loga o contextInfo bruto sempre que presente — é o que permite confirmar/
 * corrigir o mapeamento de campo real da Evolution Go assim que o primeiro
 * lead de anúncio chegar em produção, sem precisar instrumentar depois.
 */
export function extractAdReferral(data: EvolutionMessageData): AdReferral | null {
  const contextInfo = data.Message?.extendedTextMessage?.contextInfo ?? data.Message?.imageMessage?.contextInfo
  if (!contextInfo) return null

  console.log('[webhook] contextInfo bruto recebido (validação de referral de anúncio):', JSON.stringify(contextInfo))

  const ad = contextInfo.externalAdReply
  if (!ad) return null

  return {
    title: ad.title ?? null,
    body: ad.body ?? null,
    sourceId: ad.sourceID ?? null,
    sourceUrl: ad.sourceURL ?? null,
    ctwaClid: ad.ctwaClid ?? null,
  }
}

interface EvolutionConnectionData {
  state?: 'open' | 'close' | 'connecting'
  connected?: boolean
}

function normalizeEventType(rawEventType: string): 'MESSAGE' | 'CONNECTION' | 'LABEL_EDIT' | 'LABEL_ASSOCIATION_CHAT' | 'UNKNOWN' {
  const t = (rawEventType ?? '').toLowerCase()
  if (t === 'message' || t === 'messages_upsert' || t === 'messages.upsert') return 'MESSAGE'
  if (
    t === 'connected' || t === 'disconnected' || t === 'loggedout' || t === 'logged_out' ||
    t === 'connection_update' || t === 'connection.update' || t === 'pairsuccess' || t === 'pair_success'
  ) return 'CONNECTION'
  // Etiquetas nativas do WhatsApp (whatsmeow events.LabelEdit / events.LabelAssociationChat).
  if (t === 'labeledit' || t === 'label_edit' || t === 'label.edit') return 'LABEL_EDIT'
  if (t === 'labelassociationchat' || t === 'label_association_chat' || t === 'label.association.chat' || t === 'labels_association') return 'LABEL_ASSOCIATION_CHAT'
  return 'UNKNOWN'
}

function extractNumber(jid: string, jidAlt?: string): string {
  const resolved = jid.endsWith('@lid') && jidAlt ? jidAlt : jid
  return resolved.replace(/@.*$/, '').replace(/:\d+$/, '')
}

// Normaliza um jid @lid pro formato "<user>@lid", removendo o sufixo de device
// (":N"), pra bater exatamente com o jid gravado nas associações de etiqueta.
// No-op em jid já limpo ou que não termina em @lid.
function normalizeLid(jid: string): string {
  return jid.replace(/:\d+(?=@lid$)/, '')
}

function normalizeBrazilianNumber(phone: string): string {
  if (/^55\d{11}$/.test(phone)) return phone.slice(0, 4) + phone.slice(5)
  return phone
}

function readEnvelope(data: EvolutionMessageData): { remoteJid: string; remoteJidAlt?: string; fromMe: boolean; isGroup: boolean; id: string; pushName?: string } | null {
  if (!data.Info) return null
  return {
    remoteJid: data.Info.Chat,
    remoteJidAlt: data.Info.SenderAlt,
    fromMe: data.Info.IsFromMe,
    isGroup: data.Info.IsGroup,
    id: data.Info.ID,
    pushName: data.Info.PushName,
  }
}

function parseMessage(data: EvolutionMessageData): { text: string | null; contentType: MediaContentType } {
  const msg = data.Message ?? {}
  if (msg.conversation) return { text: msg.conversation, contentType: 'text' }
  if (msg.extendedTextMessage?.text) return { text: msg.extendedTextMessage.text, contentType: 'text' }
  if (msg.imageMessage) return { text: msg.imageMessage.caption ?? null, contentType: 'image' }
  if (msg.audioMessage) return { text: null, contentType: 'audio' }
  if (msg.pttMessage) return { text: null, contentType: 'audio' }
  if (msg.documentMessage) return { text: msg.documentMessage.title ?? null, contentType: 'document' }
  return { text: null, contentType: 'text' }
}

type MediaContentType = 'text' | 'image' | 'audio' | 'document'

/**
 * Baixa a mídia de uma mensagem (áudio, imagem ou documento) pela Evolution Go e sobe pro
 * Cloudinary. Retorna a URL do nosso upload, ou null (texto, falha, tenant sem Evolution).
 * A URL que vem no protobuf é do remetente e criptografada (mmg.whatsapp.net/.enc) — nunca é
 * persistida nem buscada: antes só áudio passava por aqui e toda imagem chegava no painel como
 * "(sem conteúdo)".
 */
// Teto de mídia baixada pro painel: o arquivo inteiro passa pela memória (base64 no JSON da
// Evolution + Buffer), e o WhatsApp aceita documento de até 100MB. Acima disso não baixa — a
// mensagem fica registrada e o painel mostra "não disponível — veja no WhatsApp".
const MAX_MEDIA_BYTES = 20 * 1024 * 1024

function declaredMediaSize(data: EvolutionMessageData): number | null {
  const m = data.Message ?? {}
  const raw = m.imageMessage?.fileLength ?? m.audioMessage?.fileLength ?? m.pttMessage?.fileLength ?? m.documentMessage?.fileLength
  const n = typeof raw === 'string' ? Number(raw) : raw
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

async function storeIncomingMedia(tenant: TenantRow, messageId: string, data: EvolutionMessageData, contentType: MediaContentType): Promise<string | null> {
  if (contentType === 'text' || !tenant.evolution_api_url || !tenant.evolution_api_key) return null
  const declaredSize = declaredMediaSize(data)
  if (declaredSize !== null && declaredSize > MAX_MEDIA_BYTES) {
    console.warn(`[webhook] Mídia (${contentType}) de ${declaredSize} bytes acima do teto — não baixada (msg ${messageId})`)
    return null
  }
  try {
    const evoUrl = tenant.evolution_api_url.replace(/\/$/, '')
    // tenant.evolution_api_key vem cru da query em findTenantByWebhookSecret — na prática é
    // sempre o texto CIFRADO (pgp_sym_encrypt), não a chave real. Sem descriptografar aqui,
    // o header `apikey` ia com o ciphertext e o fetch quebrava. Mesma descriptografia (com
    // fallback pro valor cru) já usada em evolution-client.ts.
    let evoApiKey = tenant.evolution_api_key
    try {
      const decrypted = await getDecryptedEvolutionKey(tenant.id, ENCRYPTION_KEY)
      if (decrypted) evoApiKey = decrypted
    } catch {
      // chave em texto plano ou sem criptografia — usa valor cru
    }
    const mediaRes = await fetch(`${evoUrl}/message/downloadmedia`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: evoApiKey },
      body: JSON.stringify({ message: data.Message }),
    })
    if (!mediaRes.ok) {
      console.error(`[webhook] Erro downloadmedia (${contentType}):`, (await mediaRes.text()).slice(0, 500))
      return null
    }
    // Sem fileLength confiável no payload: confere o tamanho da resposta (base64 ≈ 4/3 do binário).
    const responseLength = Number(mediaRes.headers.get('content-length') ?? NaN)
    if (Number.isFinite(responseLength) && responseLength > MAX_MEDIA_BYTES * 1.4) {
      console.warn(`[webhook] Resposta de downloadmedia (${contentType}) com ${responseLength} bytes acima do teto — ignorada (msg ${messageId})`)
      await mediaRes.body?.cancel()
      return null
    }
    const mediaBody = (await mediaRes.json()) as { data?: { base64?: unknown } } | null
    const dataUri = typeof mediaBody?.data?.base64 === 'string' ? mediaBody.data.base64 : undefined
    // Data URI real da Evolution Go vem com parâmetro extra no mimetype (ex:
    // "data:audio/ogg; codecs=opus;base64,XXXX") — parseia pela vírgula (delimitador entre
    // header e payload — base64 nunca contém vírgula) em vez de regex.
    const commaIdx = dataUri?.indexOf(',') ?? -1
    const header = commaIdx > -1 ? dataUri!.slice('data:'.length, commaIdx) : ''
    if (commaIdx === -1 || !/base64$/i.test(header)) {
      console.error('[webhook] Resposta de downloadmedia sem base64 reconhecível:', Object.keys((mediaBody ?? {}) as object).join(','))
      return null
    }
    const declaredMime = header.split(';')[0].trim()
    const bytes = Buffer.from(dataUri!.slice(commaIdx + 1), 'base64')
    if (bytes.length > MAX_MEDIA_BYTES) {
      console.warn(`[webhook] Mídia (${contentType}) de ${bytes.length} bytes acima do teto — não enviada ao Cloudinary (msg ${messageId})`)
      return null
    }
    if (contentType === 'audio') return await uploadAudio(tenant.id, messageId, bytes, declaredMime || 'audio/ogg')
    if (contentType === 'image') return await uploadImage(tenant.id, messageId, bytes, declaredMime || 'image/jpeg')
    return await uploadDocument(tenant.id, messageId, bytes, declaredMime || 'application/octet-stream')
  } catch (err) {
    console.error(`[webhook] Erro ao buscar mídia (${contentType}) da Evolution Go:`, err)
    return null
  }
}

// Bloqueio por etiqueta usando os JIDs VIVOS da mensagem que acabou de chegar
// (o @lid do próprio remetente + o número), sem depender de mapeamento salvo
// antes no contato. "Pesquisa as etiquetas" desses JIDs direto na tabela de
// associações (fonte confiável, vinda dos eventos) + tags de CRM, e compara com
// tenants.blocked_labels. É o único identificador que o WhatsApp entrega pra
// etiqueta nativa, mas aqui usamos o mais fresco possível.
async function isMessageBlockedByLabel(tenantId: string, contactId: string, liveJids: string[]): Promise<boolean> {
  const res = await pool.query<{ blocked_labels: string[]; contact_tags: string[]; label_names: string[] | null }>(
    `select t.blocked_labels, c.tags as contact_tags,
       (select array_agg(distinct lower(wl.name))
        from whatsapp_label_associations wla
        join whatsapp_labels wl on wl.tenant_id = wla.tenant_id and wl.label_id = wla.label_id and wl.deleted = false
        where wla.tenant_id = t.id and wla.labeled = true and wla.jid = any($3::text[])) as label_names
     from tenants t join contacts c on c.id = $2
     where t.id = $1`,
    [tenantId, contactId, liveJids]
  )
  const row = res.rows[0]
  if (!row) return false
  return isContactBlockedByTags(row.blocked_labels, row.contact_tags, row.label_names)
}

// Mensagem `fromMe` (enviada pela própria conta). Pode ser eco de um envio nosso
// (IA/painel) — nesse caso ignora — ou uma resposta que o dono digitou direto no
// celular. No segundo caso, conta como "humano assumiu": salva a mensagem no
// histórico, pausa a IA (status human_handling) e cancela follow-ups pendentes.
async function handleOwnOutgoingMessage(tenant: TenantRow, envelope: NonNullable<ReturnType<typeof readEnvelope>>, phoneNumber: string, data: EvolutionMessageData): Promise<void> {
  const { text, contentType } = parseMessage(data)

  // Eco de um envio nosso? Casa pelo ID da mensagem OU (proteção contra corrida
  // entre o eco e a gravação do ID) por conteúdo idêntico enviado por nós há
  // pouco. Se for eco, não faz nada — senão a própria IA se desligaria.
  const known = await pool.query<{ x: number }>(
    `select 1 as x from messages
     where tenant_id = $1
       and ( whatsapp_message_id = $2
          or ($3::text is not null and sender_type in ('ai','human') and content = $3 and created_at > now() - interval '2 minutes') )
     limit 1`,
    [tenant.id, envelope.id, text]
  )
  if (known.rows[0]) return

  // Resposta manual no celular — resolve contato e conversa ativa.
  let contactId = (await pool.query<{ id: string }>(`select id from contacts where tenant_id = $1 and whatsapp_number = $2 limit 1`, [tenant.id, phoneNumber])).rows[0]?.id
  if (!contactId) {
    const normalized = normalizeBrazilianNumber(phoneNumber)
    if (normalized !== phoneNumber) {
      contactId = (await pool.query<{ id: string }>(`select id from contacts where tenant_id = $1 and whatsapp_number = $2 limit 1`, [tenant.id, normalized])).rows[0]?.id
    }
  }

  // Dono abriu a conversa com um lead novo (sem contato cadastrado): cria o contato
  // pra a mensagem não se perder e a IA ter o contexto quando o lead responder.
  if (!contactId) {
    if (!text && contentType !== 'image' && contentType !== 'audio') return
    const createdContact = await pool.query<{ id: string }>(
      `insert into contacts (tenant_id, whatsapp_number, last_contact_at) values ($1, $2, now()) returning id`,
      [tenant.id, phoneNumber]
    )
    contactId = createdContact.rows[0].id
  }

  let conv = (await pool.query<{ id: string; status: string }>(
    `select id, status from conversations where tenant_id = $1 and contact_id = $2 and status <> 'closed' order by created_at desc limit 1`,
    [tenant.id, contactId]
  )).rows[0]

  // Sem conversa aberta: o dono está iniciando o contato. Cria já em ai_handling —
  // a IA fica ativa e continua a conversa quando o lead responder, com a abordagem
  // do dono no histórico.
  let startedByOwner = false
  if (!conv) {
    startedByOwner = true
    const agentRes = await pool.query<{ id: string }>(
      `select id from ai_agents where tenant_id = $1 and is_default = true and is_active = true limit 1`,
      [tenant.id]
    )
    const stageRes = await pool.query<{ id: string }>(`select id from kanban_stages where tenant_id = $1 and slug = 'novo_lead' limit 1`, [tenant.id])
    conv = (await pool.query<{ id: string; status: string }>(
      `insert into conversations (tenant_id, contact_id, ai_agent_id, kanban_stage_id, status, priority, metadata, last_message_at, created_at)
       values ($1, $2, $3, $4, 'ai_handling', 'normal', '{"source":"owner_outbound"}'::jsonb, now(), now())
       returning id, status`,
      [tenant.id, contactId, agentRes.rows[0]?.id ?? null, stageRes.rows[0]?.id ?? null]
    )).rows[0]
  }

  // Mídia que a equipe mandou pelo celular (foto da peça, áudio, comprovante) — mesma rota da
  // mídia do cliente, senão aparece "(sem conteúdo)" no painel.
  const mediaUrl = await storeIncomingMedia(tenant, envelope.id, data, contentType)

  // Salva a mensagem do humano pra aparecer no painel.
  await pool.query(
    `insert into messages (tenant_id, conversation_id, contact_id, sender_type, content, content_type, media_url, whatsapp_message_id, created_at)
     values ($1, $2, $3, 'human', $4, $5, $6, $7, now())`,
    [tenant.id, conv.id, contactId, text, contentType, mediaUrl, envelope.id]
  )

  // Se a IA ainda estava no comando, passa pra atendimento humano e para os follow-ups.
  if (conv.status === 'ai_handling' && !startedByOwner) {
    await pool.query(`update conversations set status = 'human_handling', autonomous_mode = false, last_message_at = now() where id = $1`, [conv.id])
    await pool.query(`update follow_ups set status = 'cancelled' where conversation_id = $1 and status = 'pending'`, [conv.id])
  } else {
    await pool.query(`update conversations set last_message_at = now() where id = $1`, [conv.id])
  }

  try {
    await triggerEvent(conversationChannel(conv.id), 'message:new', {
      sender_type: 'human', content: text, content_type: contentType, media_url: mediaUrl, created_at: new Date().toISOString(), contact_id: contactId,
    })
    await triggerEvent(tenantChannel(tenant.id), 'conversation:changed', { conversationId: conv.id })
  } catch (err) {
    console.warn('[webhook] Erro ao disparar Realtime (msg manual do dono):', err)
  }
}

async function handleMessageEvent(tenant: TenantRow, data: EvolutionMessageData): Promise<{ conversationId: string; whatsappMessageId: string } | null> {
  const envelope = readEnvelope(data)
  if (!envelope) {
    console.error('[webhook] payload de mensagem sem Info reconhecível:', JSON.stringify(data))
    return null
  }
  if (envelope.isGroup || envelope.remoteJid.includes('@g.us')) return null

  // Diagnóstico: confirma que este build do Evolution Go entrega o SenderAlt
  // (de onde extraímos o @lid pra casar etiqueta nativa). Remover se ficar ruidoso.
  console.log(`[webhook] msg jids: chat=${envelope.remoteJid} senderAlt=${envelope.remoteJidAlt ?? '(vazio)'} fromMe=${envelope.fromMe}`)

  const phoneNumber = extractNumber(envelope.remoteJid, envelope.remoteJidAlt)

  // Mensagem enviada pela própria conta (fromMe): ou é eco de um envio nosso
  // (IA/painel) — ignorado — ou uma resposta que o dono digitou direto no
  // celular. Nesse segundo caso conta como "humano assumiu": pausa IA/follow-up.
  if (envelope.fromMe) {
    await handleOwnOutgoingMessage(tenant, envelope, phoneNumber, data)
    return null
  }

  const { text, contentType } = parseMessage(data)
  const adReferral = extractAdReferral(data)

  if (!text && contentType !== 'image' && contentType !== 'audio') return null
  if (tenant.status === 'suspended' || tenant.status === 'cancelled') return null

  const tenantId = tenant.id

  // Busca ou cria contato
  let contactId: string
  const existing = await db
    .select({ id: contacts.id })
    .from(contacts)
    .where(and(eq(contacts.tenantId, tenantId), eq(contacts.whatsappNumber, phoneNumber)))
    .limit(1)

  let existingContact = existing[0]
  if (!existingContact) {
    const normalized = normalizeBrazilianNumber(phoneNumber)
    if (normalized !== phoneNumber) {
      const fallback = await db
        .select({ id: contacts.id })
        .from(contacts)
        .where(and(eq(contacts.tenantId, tenantId), eq(contacts.whatsappNumber, normalized)))
        .limit(1)
      existingContact = fallback[0]
    }
  }

  // JID @lid: identificador interno do WhatsApp, sem relação com o número de
  // telefone. Eventos de etiqueta (LabelAssociationChat) só trazem o contato
  // nesse formato, então precisamos capturar o @lid de TODA mensagem pra poder
  // casar a etiqueta depois. Em mensagem normal o `Chat` é o número
  // (@s.whatsapp.net) e o @lid vem no `SenderAlt` (=remoteJidAlt); em alguns
  // casos é o inverso. Pegamos de qualquer um dos dois e normalizamos.
  const rawLid = envelope.remoteJid.endsWith('@lid')
    ? envelope.remoteJid
    : envelope.remoteJidAlt?.endsWith('@lid')
      ? envelope.remoteJidAlt
      : null
  const lidValue = rawLid ? normalizeLid(rawLid) : null

  if (existingContact) {
    contactId = existingContact.id
    await db
      .update(contacts)
      .set({
        lastContactAt: new Date(),
        ...(envelope.pushName ? { whatsappName: envelope.pushName } : {}),
        ...(lidValue ? { whatsappLid: lidValue } : {}),
      })
      .where(eq(contacts.id, contactId))
  } else {
    const created = await db
      .insert(contacts)
      .values({
        tenantId,
        whatsappNumber: phoneNumber,
        whatsappName: envelope.pushName ?? null,
        lastContactAt: new Date(),
        ...(lidValue ? { whatsappLid: lidValue } : {}),
      })
      .returning({ id: contacts.id })
    contactId = created[0].id
  }

  // Bloqueio por etiqueta com o @lid VIVO desta mensagem (+ número). Se o
  // remetente tem etiqueta de bloqueio, a IA não responde — a mensagem ainda é
  // salva e aparece no painel pro humano tratar.
  const blockedByLabel = await isMessageBlockedByLabel(
    tenantId,
    contactId,
    [lidValue, `${phoneNumber}@s.whatsapp.net`].filter((j): j is string => Boolean(j))
  )

  // Busca ou cria conversa ativa
  const existingConvRows = await db
    .select({ id: conversations.id, status: conversations.status, assignedTo: conversations.assignedTo })
    .from(conversations)
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.contactId, contactId), ne(conversations.status, 'closed')))
    .orderBy(desc(conversations.createdAt))
    .limit(1)

  let conversationId: string
  let conversationStatus: string

  if (existingConvRows[0]) {
    conversationId = existingConvRows[0].id
    conversationStatus = existingConvRows[0].status
    await db.update(conversations).set({ lastMessageAt: new Date() }).where(eq(conversations.id, conversationId))
  } else {
    const agentRes = await pool.query<{ id: string }>(
      `select id from ai_agents where tenant_id = $1 and is_default = true and is_active = true limit 1`,
      [tenantId]
    )
    const stageRes = await pool.query<{ id: string }>(`select id from kanban_stages where tenant_id = $1 and slug = 'novo_lead' limit 1`, [tenantId])

    const created = await db
      .insert(conversations)
      .values({
        tenantId,
        contactId,
        aiAgentId: agentRes.rows[0]?.id ?? null,
        kanbanStageId: stageRes.rows[0]?.id ?? null,
        status: 'ai_handling',
        priority: 'normal',
        metadata: adReferral ? { source: 'ctwa_ad', ad_referral: adReferral } : {},
        lastMessageAt: new Date(),
        createdAt: new Date(),
      })
      .returning({ id: conversations.id, status: conversations.status })

    conversationId = created[0].id
    conversationStatus = created[0].status
  }

  // Mídia (áudio, imagem, documento): busca na Evolution Go e sobe pro Cloudinary. A URL do
  // protobuf é controlada pelo remetente (e criptografada, inútil no painel) — nunca persiste.
  const finalMediaUrl = await storeIncomingMedia(tenant, envelope.id, data, contentType)

  // Salva mensagem do cliente
  const savedMsg = await db
    .insert(messages)
    .values({
      tenantId,
      conversationId,
      contactId,
      senderType: 'customer',
      content: text,
      contentType,
      mediaUrl: finalMediaUrl,
      whatsappMessageId: envelope.id,
      createdAt: new Date(),
    })
    .returning()

  // Dispara evento Realtime pra atualizar o chat
  if (savedMsg[0]) {
    try {
      const msgData = {
        id: savedMsg[0].id,
        sender_type: 'customer',
        content: savedMsg[0].content,
        content_type: savedMsg[0].contentType,
        media_url: savedMsg[0].mediaUrl,
        created_at: savedMsg[0].createdAt.toISOString(),
        contact_id: contactId,
      }
      await triggerEvent(conversationChannel(conversationId), 'message:new', msgData)
    } catch (err) {
      console.warn('[webhook] Erro ao disparar evento de mensagem (Realtime):', err)
    }
  }

  // Se é conversa nova, avisa o kanban também
  if (conversationStatus === 'ai_handling') {
    try {
      await triggerEvent(tenantChannel(tenantId), 'conversation:changed', { conversationId })
    } catch (err) {
      console.warn('[webhook] Erro ao disparar evento de conversa (Realtime):', err)
    }
  }

  // Notificação Push
  try {
    // Regra de destinatários em shared/push-recipients.ts (só quando há humano envolvido).
    const assignedTo = existingConvRows[0]?.assignedTo ?? null
    const needsHuman = Boolean(assignedTo) || HUMAN_STATUSES.has(conversationStatus)
    if (needsHuman) {
      const activeUsers = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.tenantId, tenantId), eq(users.active, true)))
      const targetUserIds = messagePushRecipients({
        assignedTo,
        conversationStatus,
        activeUserIds: activeUsers.map((u) => u.id),
      })

      if (targetUserIds.length > 0) {
        const contactName = envelope.pushName || phoneNumber
        const bodyText = text || (contentType === 'image' ? '📷 Imagem recebida' : (contentType === 'audio' ? '🎵 Áudio recebido' : 'Nova mensagem'))

        const { sendPushNotification } = await import('../shared/push-sender.js')
        sendPushNotification(tenantId, targetUserIds, {
          title: `Mensagem de ${contactName}`,
          body: bodyText.length > 100 ? bodyText.substring(0, 97) + '...' : bodyText,
          conversationId,
          kind: 'message',
        }, { assignedUserId: assignedTo }).catch(err => console.error('[webhook] Erro não tratado no push:', err))
      }
    }
  } catch (err) {
    console.error('[webhook] Erro ao tentar disparar notificação push:', err)
  }

  // Cancela follow-ups pendentes do contato que respondeu
  await pool.query(`update follow_ups set status = 'replied' where contact_id = $1 and status = 'pending'`, [contactId])

  return conversationStatus === 'ai_handling' && !blockedByLabel ? { conversationId, whatsappMessageId: envelope.id } : null
}

async function handleConnectionEvent(tenant: TenantRow, rawEventType: string, data: EvolutionConnectionData): Promise<void> {
  const t = rawEventType.toLowerCase()
  const connected = data.connected === true || data.state === 'open' || (t === 'connected' && data.state !== 'close')
  const disconnected = t === 'loggedout' || t === 'logged_out' || t === 'disconnected' || data.state === 'close'

  await pool.query(`update tenants set whatsapp_connected = $1 where id = $2`, [disconnected ? false : connected, tenant.id])

  // Reação ao evento (reconectar / avisar) — só pra empresa ativa e só pros 3 tipos que importam.
  if (tenant.status === 'active') {
    const kind = t === 'loggedout' || t === 'logged_out' ? 'logged_out' : t === 'disconnected' || data.state === 'close' ? 'disconnected' : t === 'connected' && connected ? 'connected' : null
    if (kind) await connectionWatcher.onEvent(tenant.id, kind)
  }
}

// Etiquetas nativas do WhatsApp (whatsmeow events.LabelEdit / events.LabelAssociationChat,
// repassados pela Evolution Go). Campos de topo em PascalCase confirmados contra a doc
// oficial (mesmo padrão de Info.Chat/Info.Sender já usado em EvolutionMessageData); o campo
// aninhado `Action` é gerado a partir de protobuf (waSyncAction.LabelEditAction /
// LabelAssociationAction) e serializa em camelCase minúsculo — por isso o parsing abaixo
// checa as duas casings. Loga sempre o payload cru: há issues abertas no próprio Evolution
// API relatando que esses webhooks às vezes não disparam ou mudam de formato, então esse log
// é o que permite corrigir rápido em produção sem re-investigar do zero.

interface LabelEditActionData {
  name?: string
  Name?: string
  color?: number
  Color?: number
  deleted?: boolean
  Deleted?: boolean
}

interface LabelEditEventData {
  LabelID?: string
  labelId?: string
  Action?: LabelEditActionData
}

interface LabelAssociationActionData {
  labeled?: boolean
  Labeled?: boolean
}

interface LabelAssociationChatEventData {
  JID?: string
  Jid?: string
  jid?: string
  LabelID?: string
  labelId?: string
  Action?: LabelAssociationActionData
}

async function handleLabelEditEvent(tenant: TenantRow, data: LabelEditEventData): Promise<void> {
  console.log('[webhook] payload de LabelEdit recebido:', JSON.stringify(data))

  const labelId = data.LabelID ?? data.labelId
  const action = data.Action
  const name = action?.name ?? action?.Name
  if (!labelId || !name) return

  const deleted = action?.deleted ?? action?.Deleted ?? false
  const color = action?.color ?? action?.Color ?? null

  await pool.query(
    `insert into whatsapp_labels (tenant_id, label_id, name, color, deleted, updated_at)
     values ($1, $2, $3, $4, $5, now())
     on conflict (tenant_id, label_id) do update set
       name = excluded.name, color = excluded.color, deleted = excluded.deleted, updated_at = now()`,
    [tenant.id, labelId, name, color, deleted]
  )
}

async function handleLabelAssociationChatEvent(tenant: TenantRow, data: LabelAssociationChatEventData): Promise<void> {
  console.log('[webhook] payload de LabelAssociationChat recebido:', JSON.stringify(data))

  const rawJid = data.JID ?? data.Jid ?? data.jid
  const labelId = data.LabelID ?? data.labelId
  if (!rawJid || !labelId) return
  // Normaliza pro mesmo formato do @lid capturado das mensagens (sem device),
  // pra garantir o casamento exato na checagem de bloqueio.
  const jid = normalizeLid(rawJid)

  const labeled = data.Action?.labeled ?? data.Action?.Labeled ?? false

  // Grava a associação bruta (etiqueta <-> JID) direto, sem tentar casar com
  // um contato agora — isso nunca falha, mesmo que o contato ainda não
  // exista ou o JID venha num formato inesperado (@lid, número, etc). O
  // cruzamento com o contato certo acontece na hora de checar o bloqueio
  // (ver isContactBlockedByTags), com o contato já existente e atualizado.
  await pool.query(
    `insert into whatsapp_label_associations (tenant_id, jid, label_id, labeled, updated_at)
     values ($1, $2, $3, $4, now())
     on conflict (tenant_id, jid, label_id) do update set labeled = excluded.labeled, updated_at = now()`,
    [tenant.id, jid, labelId, labeled]
  )
}

export async function findTenantByWebhookSecret(secret: string): Promise<TenantRow | null> {
  const res = await pool.query<TenantRow>(
    `select id, status, evolution_api_url, evolution_api_key, evolution_instance_name, webhook_secret
     from tenants where webhook_secret = $1`,
    [secret]
  )
  return res.rows[0] ?? null
}

/** Processa um evento já resolvido (tenant + payload) — chamado pela rota Fastify. */
export async function handleWebhookEvent(tenant: TenantRow, rawEventType: string, data: unknown): Promise<void> {
  const eventType = normalizeEventType(rawEventType)

  if (eventType === 'MESSAGE') {
    const result = await handleMessageEvent(tenant, data as EvolutionMessageData)
    if (result) {
      const { conversationId, whatsappMessageId } = result
      // Buffer de 6s pra agrupar mensagens rápidas do mesmo cliente — roda em
      // background, sem bloquear a resposta do webhook.
      setTimeout(() => {
        void (async () => {
          const latest = await pool.query<{ whatsapp_message_id: string | null }>(
            `select whatsapp_message_id from messages where conversation_id = $1 and sender_type = 'customer' order by created_at desc limit 1`,
            [conversationId]
          )
          if (latest.rows[0]?.whatsapp_message_id !== whatsappMessageId) return
          await processMessage(conversationId).catch((err) => console.error('[webhook] Erro ao processar mensagem:', err))
        })()
      }, 6000)
    }
    return
  }

  if (eventType === 'CONNECTION') {
    await handleConnectionEvent(tenant, rawEventType, data as EvolutionConnectionData)
    return
  }

  if (eventType === 'LABEL_EDIT') {
    await handleLabelEditEvent(tenant, data as LabelEditEventData)
    return
  }

  if (eventType === 'LABEL_ASSOCIATION_CHAT') {
    await handleLabelAssociationChatEvent(tenant, data as LabelAssociationChatEventData)
  }
}
