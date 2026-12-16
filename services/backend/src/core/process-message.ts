// Núcleo do agente de IA — recebe uma conversa, monta o contexto, chama o LLM
// com function calling e envia a resposta via Evolution Go.
// Porta de supabase/functions/process-message/index.ts.
//
// Diferença de arquitetura vs. o original: no Supabase, webhook-evolution
// invocava esta function via HTTP fetch (hop extra). Aqui, como tudo roda no
// mesmo processo Node, é uma chamada de função direta — ver routes/webhook.ts.

import { and, desc, eq } from 'drizzle-orm'
import { pool, getTenantLlmKeys, getAgentLlmKey } from '../db/index.js'
import { conversations, kanbanStages, messages, products } from '../db/schema.js'
import { db } from '../db/index.js'
import { getEvolutionClient } from '../shared/evolution-client.js'
import { callLLM, classifyLLMError, type LLMMessage, type LLMContentBlock, type LLMTool, type LLMProvider } from '../shared/llm-client.js'
import { recordLLMUsage } from '../shared/llm-usage.js'
import { AI_TOOLS, isToolAllowedForBusinessModel } from '../shared/claude-tools.js'
import { transcribeAudio } from '../shared/whisper-client.js'
import { textToSpeech, audioToBase64 } from '../shared/elevenlabs-client.js'
import {
  executeTool,
  resolveProductImageData,
  getPriceTypesEnabled,
  toolSearchProducts,
  toolEscalateToHuman,
  formatBusinessHours,
  type DeferredImage,
  type ToolContext,
} from './tools.js'
import { isContactBlockedByTags } from '../shared/contact-block.js'
import { isBlockedByTestMode } from '../shared/test-mode.js'
import { triggerEvent, conversationChannel } from '../shared/realtime.js'
import { getSandbox, humanDelay, isSandbox } from '../shared/sandbox.js'
import { countVendorsAvailability, listActiveVendors } from './lead-routing.js'
import { resolveAiSalesMode, type AiSalesMode } from './ai-sales-mode.js'
import { parseQuantity, profilePricesBlock } from '../shared/price-profile.js'
import { galleryClosingText, shouldReplaceDeferredImage, stripImagePlaceholders } from '../shared/turn-guards.js'
import { detectGroupInfo, qualifyReplyInsteadOfEscalation, shouldSendGroupInvite } from '../shared/qualify-group.js'

const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? null
const MAX_TOOL_LOOPS = 5

// Intenção de compra / pedido de vendedor na mensagem do cliente (modo SDR escala na hora).
const SDR_BUY_INTENT_RE =
  /\b(quero (comprar|fechar|levar|finalizar|fazer (o |um )?pedido)|vou (comprar|levar|fechar)|pode fechar|fechado|fechou|como (eu )?(pago|compro|fa[çc]o (o )?pedido)|forma de pagamento|aceita (pix|cart[ãa]o)|chave pix|falar com (o |a )?(vendedor|vendedora|atendente|algu[ée]m|humano)|quero (um |o )?(vendedor|atendente)|desconto|fazer (o |um )?pedido)\b/i

const LLM_FALLBACK_TEXT = 'Opa, já te respondo.'
const LLM_FALLBACK_COOLDOWN_MS = 60_000
// Timestamp do último envio do fallback de erro de LLM, por conversa — evita mandar a mesma
// mensagem de novo em sequência quando o provedor fica instável/rate-limited por um tempo.
const llmFallbackLastSentAt = new Map<string, number>()

// Lock em memória (backend roda numa única réplica — ver docker-compose/Swarm) contra duas
// execuções de processMessage rodando ao mesmo tempo pra mesma conversa. Sem isso, duas
// mensagens do cliente espaçadas o suficiente pra escapar do buffer de 6s do webhook, mas
// ainda dentro da janela de uma chamada de LLM lenta/travada, disparavam processMessage em
// paralelo — cada uma podendo gerar seu próprio fallback de erro de forma independente.
const conversationsInProgress = new Set<string>()

// Regras que o dono pediu no "Teste com a IA" e o admin ativou (ai_training_feedback.rule_active).
// Entram no prompt com prioridade sobre o estilo padrão. Texto vem de admin, mas mesmo assim é
// normalizado (uma linha, tamanho limitado) e qualquer falha aqui nunca derruba o atendimento.
async function loadOwnerRules(tenantId: string): Promise<string> {
  try {
    const res = await pool.query<{ rule_text: string }>(
      `select rule_text from ai_training_feedback
       where tenant_id = $1 and rule_active = true and rule_text is not null
       order by created_at desc limit 30`,
      [tenantId]
    )
    const lines = res.rows
      .map((r) => r.rule_text.replace(/\s+/g, ' ').trim().slice(0, 500))
      .filter(Boolean)
      .map((r) => `- ${r}`)
    if (lines.length === 0) return ''
    return `\n## Orientações do dono do negócio (PRIORIDADE MÁXIMA)\nO dono testou você e pediu estes ajustes de comportamento. Siga-os acima do estilo padrão, sem citar que são "regras" nem mencionar o teste.\n\nCOMO APLICAR: cada orientação abaixo trata de um TEMA (a dúvida ou situação do cliente). A frase entre aspas é só UM exemplo de como o cliente pode falar — a orientação vale para QUALQUER jeito de ele tocar no mesmo tema: palavra solta (ex: só "Desconto"), sinônimo, frase curta, variação ou erro de digitação. Quando o tema da mensagem ATUAL casar com uma orientação, responda com o conteúdo COMPLETO dela (adaptando só o mínimo ao contexto, sem cortar informação). Isso vale mais que qualquer regra padrão, inclusive a de chamar escalate_to_human: se já existe orientação para o tema, NÃO escale — responda com ela. Só encaminhe à equipe se, DEPOIS dessa resposta, o cliente insistir ou pedir algo que a orientação não cobre.\n\nOrientações:\n${lines.join('\n')}\n`
  } catch (err) {
    console.error('[process-message] Falha ao carregar orientações do dono:', err instanceof Error ? err.message : err)
    return ''
  }
}

/** Frases em que a IA promete passar o cliente pra equipe (usado pra detectar promessa sem a tool). */
const HANDOFF_PROMISE_RE = /\b(?:vou|vamos|irei|já vou)\s+(?:te\s+|lhe\s+)?(?:encaminhar|passar|transferir|direcionar)\b[^.!?]{0,60}\b(?:equipe|time|pessoal|vendas|vendedor|vendedora|setor)\b|\bj[áa]\s+(?:te\s+)?(?:chamam|chama|entram?\s+em\s+contato)\b|\b(?:eles|a\s+equipe|o\s+time)\b[^.!?]{0,40}\b(?:entrar[ãa]o?|v[ãa]o)\s+(?:te\s+)?(?:chamar|entrar\s+em\s+contato)\b/i

// Empresas com preço por perfil: o valor NÃO é fixo, depende da quantidade total do pedido.
const PRICE_TYPES_RULE = `\n## Preço por quantidade (esta loja — vale mais que a regra "PREÇO — dado fixo" acima)\nO preço NÃO é fixo: depende da quantidade TOTAL de peças do pedido (todos os modelos somados). Varejo = 1 a 9 peças, Atacado = 10 a 29, Revenda = 30 ou mais. Os resultados de search_products trazem os três valores — use SÓ o do perfil do cliente. Se ele ainda não disse a quantidade, pergunte ("você pretende levar quantas peças, mais ou menos?") ANTES de falar preço. Ao chamar send_product_image, passe quantity com o total que o cliente já informou; se ele ainda não informou, não passe (a foto vai sem preço e você pergunta a quantidade). Se mudar a quantidade, reclassifique e use o novo preço. Nunca invente preço nem use o de outro perfil. Fale de preço SÓ dos produtos que o cliente já escolheu/pediu; NUNCA liste nem ofereça outros produtos do catálogo que ele não pediu, e não reenvie foto de produto que já mostrou.\n`

// Regra de comportamento quando o cliente pede "o vendedor": quem atende já é a "pessoa da equipe",
// então primeiro esclarece se ele quer um vendedor específico, em vez de escalar de cara.
const SALES_REQUEST_RULE = `- PEDIDO PARA FALAR COM VENDEDOR/ATENDENTE: você é quem está atendendo o cliente agora, como uma pessoa da equipe. Se ele disser algo vago tipo "quero falar com o vendedor", "tem alguém aí?", "quero falar com a vendedora", NÃO escale de cara: responda natural, como atendente, algo como "Você já está falando comigo 😊 Posso te ajudar por aqui, ou quer falar com algum vendedor específico? Se for, me diz o nome". Se ele citar o nome de um vendedor da lista "Equipe de vendas", chame escalate_to_human com vendor_name preenchido. Se ele confirmar que quer falar com a equipe/uma pessoa, ou já disse que é pra fechar pedido, negociar, pagar ou resolver algo que você não resolve, escale (sem vendor_name). Se ele perguntar quais vendedores existem, diga só os nomes da lista. Se ele perguntar sinceramente se está falando com um robô/IA, não negue (regra de honestidade acima). ATENÇÃO: encaminhar pra equipe SÓ acontece se você CHAMAR a ferramenta escalate_to_human — escrever "vou te encaminhar" / "já te chamam" sem chamar a ferramenta não faz nada e o cliente fica sem atendimento. Sempre que for dizer isso, chame a ferramenta na mesma resposta.`

/** Lista de vendedores ativos pro prompt — só pra reconhecer pedido por nome; vazio se não houver nenhum. */
async function loadSalesTeamBlock(tenantId: string): Promise<string> {
  try {
    const vendors = await listActiveVendors(tenantId)
    if (vendors.length === 0) return ''
    const names = vendors.map((v) => v.fullName).join(', ')
    return `\n## Equipe de vendas\nVendedores: ${names}. Use esta lista SÓ pra reconhecer quando o cliente pedir um vendedor pelo nome (passe o nome em vendor_name na escalate_to_human) ou perguntar quem são. Nunca invente nomes fora desta lista.\n`
  } catch (err) {
    console.error('[process-message] Falha ao carregar equipe de vendas:', err instanceof Error ? err.message : err)
    return ''
  }
}

// Helper para registrar sinais de qualidade da IA (WORKSTREAM B)
async function recordQualityFlag(
  tenantId: string,
  conversationId: string,
  flagType: 'leaked_marker' | 'search_fallback_listall' | 'promised_image_no_tool' | 'escalation_stale' | 'redundant_spec_prose' | 'sdr_escalation_forced',
  detail?: string | null
): Promise<void> {
  if (isSandbox()) return
  try {
    await pool.query(
      `insert into ai_quality_flags (tenant_id, conversation_id, flag_type, detail)
       values ($1, $2, $3, $4)`,
      [tenantId, conversationId, flagType, detail ?? null]
    )
  } catch (err) {
    console.error(`[process-message] Erro ao registrar quality flag (${flagType}):`, err)
  }
}

export interface BusinessHours {
  [day: string]: { enabled: boolean; start: string; end: string } | undefined
}

export function isWithinBusinessHours(businessHours: BusinessHours, timezone: string): boolean {
  const now = new Date()
  const localTime = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now)

  const weekdayMap: Record<string, string> = { Mon: 'mon', Tue: 'tue', Wed: 'wed', Thu: 'thu', Fri: 'fri', Sat: 'sat', Sun: 'sun' }
  const weekday = localTime.find((p) => p.type === 'weekday')?.value ?? ''
  const dayKey = weekdayMap[weekday]
  const hour = localTime.find((p) => p.type === 'hour')?.value ?? '00'
  const minute = localTime.find((p) => p.type === 'minute')?.value ?? '00'
  const currentTime = `${hour}:${minute}`

  const dayHours = businessHours[dayKey]
  if (!dayHours?.start || !dayHours?.end) return false
  if (dayHours.enabled === false) return false
  return currentTime >= dayHours.start && currentTime <= dayHours.end
}

export function splitMessage(text: string, maxLength = 300): string[] {
  const paragraphs = text.split(/\n\n+/).map((p) => p.trim()).filter(Boolean)
  const parts: string[] = []

  for (const paragraph of paragraphs) {
    if (paragraph.length <= maxLength) {
      parts.push(paragraph)
    } else {
      const sentences = paragraph.split(/(?<=[.!?])\s+/)
      let current = ''
      for (const s of sentences) {
        if (current && (current + ' ' + s).length > maxLength) {
          parts.push(current.trim())
          current = s
        } else {
          current = current ? `${current} ${s}` : s
        }
      }
      if (current.trim()) parts.push(current.trim())
    }
    if (parts.length >= 4) break
  }

  if (parts.length === 0) return [text]
  if (parts.length > 4) return [...parts.slice(0, 3), parts.slice(3).join('\n')]
  return parts
}

export function normalizeMessageSequence(msgs: LLMMessage[]): LLMMessage[] {
  if (msgs.length === 0) return []
  const merged: LLMMessage[] = []
  for (const msg of msgs) {
    const last = merged[merged.length - 1]
    if (last && last.role === msg.role && typeof last.content === 'string' && typeof msg.content === 'string') {
      last.content = `${last.content}\n${msg.content}`
    } else {
      merged.push({ ...msg })
    }
  }
  if (merged[0]?.role === 'assistant') merged.shift()
  return merged
}

interface ConversationRow {
  id: string
  tenant_id: string
  contact_id: string
  status: string
  autonomous_mode: boolean
  metadata: { source?: string; ad_referral?: { title: string | null; body: string | null } } | null
  whatsapp_number: string
  contact_tags: string[]
  whatsapp_label_names: string[] | null
  blocked_labels: string[]
  t_name: string
  business_model: 'product' | 'fashion' | 'service'
  price_types_enabled: boolean
  ai_sales_mode: string | null
  business_hours: BusinessHours
  timezone: string
  evolution_instance_name: string | null
  openai_api_key: string | null
  gemini_api_key: string | null
  anthropic_api_key: string | null
  elevenlabs_api_key: string | null
  latitude: string | null
  longitude: string | null
}

interface AgentRow {
  id: string
  model: string
  system_prompt: string
  max_tokens: number
  temperature: string
  is_default: boolean
  is_active: boolean
  out_of_hours_message: string | null
  greeting_message: string | null
  can_search_products: boolean
  can_book_appointments: boolean
  can_send_images: boolean
  can_escalate: boolean
  follow_up_enabled: boolean
  follow_up_delay_hours: number
  follow_up_max_attempts: number
  voice_id: string | null
  audio_response_enabled: boolean | null
  llm_provider: LLMProvider
  sdr_instructions: Record<string, unknown> | null
}

interface MessageRow {
  id: string
  sender_type: string
  content: string | null
  content_type: string
  media_url: string | null
  ai_tool_calls: Array<{ name: string; input: Record<string, unknown>; result: string }> | null
  created_at: Date
}

const STOP_WORDS = new Set([
  'quero', 'para', 'favor', 'você', 'como', 'tenho', 'esse', 'essa', 'aqui', 'mais', 'qual', 'quer', 'com', 'por',
  'uma', 'que', 'tem', 'ver', 'gostaria', 'preciso', 'pode', 'mostrar', 'produto', 'coisa', 'algo', 'isso', 'isto',
  'aquilo', 'este', 'esta',
  // Follow-ups genéricos ("qual o valor?", "manda mais fotos") não são um pedido NOVO — são
  // sobre o produto em foco. Sem esses termos aqui, extractCustomerKeywords() os tratava como
  // palavra-chave própria do cliente, o guard-rail de recall (linha ~739) achava que a IA
  // buscando por "valor"/"fotos" batia com a mensagem atual e deixava passar sem corrigir —
  // caindo no fallback de listar produto aleatório (tools.ts tier 4) em vez do produto certo.
  'valor', 'preço', 'preco', 'custa', 'fotos', 'foto', 'imagens', 'imagem',
  'manda', 'mande', 'envia', 'envie', 'mostra', 'mostre',
])

export function extractCustomerKeywords(content: string | null | undefined): string[] {
  if (!content) return []
  return content
    .toLowerCase()
    .replace(/[^a-záàâãéèêíïóôõöúüçñ\s]/gi, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 3 && !STOP_WORDS.has(w))
}

// Detecta se a mensagem do cliente é um pedido claro de MAIS fotos/imagens do produto
// que ele já está vendo (ex: "tem mais fotos?", "manda todas", "quero ver por dentro").
// Usado pra forçar o envio determinístico das fotos adicionais, já que o LLM erra esse
// fluxo com frequência. Não dispara pra "quero ver mais opções" (isso é outro produto).
export function isMoreImagesIntent(content: string | null | undefined): boolean {
  if (!content) return false
  const msg = content.toLowerCase()
  if (/por dentro/.test(msg)) return true
  return (
    /(fotos?|imagens?|[âa]ngulos?|interior)/.test(msg) &&
    /(mais|outr[ao]s?|todas?|demais|manda|envi|quero|ver|tem|mostr)/.test(msg)
  )
}

// Detecta saudação PURA — a mensagem inteira é só um cumprimento, sem nenhum outro pedido
// junto (ex: "boa noite", "oi", "e aí"). Não casa "boa tarde, tem fox?" nem "oi, quero ver
// um carro" — ali o cliente já pediu algo, então a resposta deve tratar o pedido normalmente.
// Usado pra forçar uma resposta determinística nesses casos: o LLM, mesmo com a regra de
// prompt "SAUDAÇÃO SE RESPONDE COM SAUDAÇÃO", às vezes reabre um produto antigo (indisponível
// ou não) só porque ele domina o histórico da conversa — aqui não confiamos nisso.
const PURE_GREETING_RE = /^(oi+|ol[áa]|opa|e\s*a[íi]|eae|bom\s*dia|boa\s*tarde|boa\s*noite|tudo\s*bem|tudo\s*bom)$/i

export function isPureGreeting(content: string | null | undefined): boolean {
  if (!content) return false
  const cleaned = content.trim().replace(/[!?.,]+$/g, '').trim()
  return PURE_GREETING_RE.test(cleaned)
}

// Confirmação/encerramento puro ("ok", "blz", "valeu", "tá bom", "👍") — NÃO é saudação.
// "blz"/"beleza" estavam em PURE_GREETING_RE e por isso a IA respondia um "Blz" do cliente NO MEIO
// da conversa com uma saudação-pergunta ("Oi, tudo bem? Conta pra mim o que rolou") — reclamação
// real de cliente em produção: resposta sem sentido pra quem só concordou com a última mensagem.
const ACK_RE = /^(ok(ay|ei)?|blz|beleza|bele|certo|t[áa](\s*bom|\s*certo|\s*bem)?|isso|isso\s*mesmo|show|perfeito|entendi|entendido|combinado|fechou|fechado|obrigad[oa]|obg|vlw|valeu|grato|de\s*nada|sim|uhum|👍+|🙏+|👌+|😀+|😊+)$/i

export function isAcknowledgment(content: string | null | undefined): boolean {
  if (!content) return false
  const cleaned = content.trim().replace(/[!?.,]+$/g, '').trim()
  return ACK_RE.test(cleaned)
}

// Encerramento explícito da conversa pelo cliente — ele está se despedindo ou adiando a decisão,
// não pedindo nada. Diferente de isAcknowledgment (concordância seca): aqui há intenção clara de
// PARAR o papo agora ("vou aguardar", "depois eu vejo", "qualquer coisa te chamo"). Usado pra
// não armar follow-up automático em cima de quem já disse que não quer ser incomodado — foi
// reclamação real da HotCar: cliente disse "vou aguardar, agradeço" e a IA seguiu mandando
// follow-up dias seguidos.
const CONVERSATION_CLOSING_RE =
  /(vou aguardar|aguard(o|ar) (um pouco|mais|mais um pouco)|depois (eu )?(vejo|penso|decido|te (chamo|falo|retorno|aviso))|qualquer coisa (eu )?(te )?(chamo|falo|aviso|retorno|procuro)|quando (eu )?(decidir|puder|tiver|precisar)|s[óo] isso( por enquanto)?|por enquanto (s[óo] isso|é s[óo] isso|nada mais|obrigad)|era s[óo] isso|n[ãa]o,?\s*(obrigad|precisa|preciso de mais)|deixa (pra|para) depois|mais tarde eu (vejo|volto|retorno)|fico no aguardo|agradeço,? (vou|por enquanto)|obrigad[oa] (por enquanto|pela aten[çc][ãa]o|mesmo assim))/i

export function isConversationClosing(content: string | null | undefined): boolean {
  if (!content) return false
  return CONVERSATION_CLOSING_RE.test(content.trim())
}

// Frases-clichê de fechamento que o modelo (gpt-4o principalmente) cola no FIM de quase toda
// resposta ("estou à disposição", "é só me avisar", "se precisar de mais informações...") — a
// marca registrada de robô. O prompt já pede pra não fazer, mas o modelo desobedece; este
// filtro determinístico garante que esse rodapé nunca chegue ao cliente, independente do modelo.
// Padrões fortes o bastante pra serem removidos em QUALQUER posição da mensagem (não só no fim):
// uma frase que bate com um destes é puro clichê de fechamento, nunca conteúdo útil.
const ROBOTIC_CLOSER_PATTERNS: RegExp[] = [
  /(estou|fico|estamos|estarei)\s+(à|a)\s+disposi[çc][ãa]o/i,
  /estou\s+por\s+aqui/i,
  /estou\s+aqui\s+(pra|para)\s+(ajud|o que)/i,
  /\b[ée]\s+s[óo]\s+(me\s+)?(avisar|chamar|falar)\b/i,
  /\bs[óo]\s+(me\s+)?(chamar|avisar)\b/i,
  /qualquer\s+(coisa|d[úu]vida)[\s,].{0,45}(chama|avisar|aqui|disposi|pergunt|ajud)/i,
  /se\s+precisar.{0,70}(avisar|chamar|disposi|informa|d[úu]vida|entrar\s+em\s+contato|me\s+chama)/i,
  /conte\s+comigo\b/i,
  /n[ãa]o\s+hesite\s+em/i,
]

// Remove as frases que forem puro clichê de fechamento ("estou à disposição", "é só me avisar",
// "se precisar de mais informações...") de QUALQUER posição do texto — o modelo cola isso tanto
// no fim quanto no meio da mensagem. Também tira emoji/pontuação que fica órfão ao lado de um
// clichê removido (mas preserva emoji de final legítimo, ex: "Claro! 👇"). Preserva decimais/
// preços (só quebra sentença quando há espaço após . ! ?) e NUNCA devolve vazio.
export function stripRoboticClosers(text: string | null | undefined): string {
  if (!text) return text ?? ''
  const trimmed = text.trim()
  const parts = trimmed.split(/(?<=[.!?])\s+/)
  const isCloser = (s: string) => ROBOTIC_CLOSER_PATTERNS.some((re) => re.test(s))
  const isEmojiOrPunctOnly = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, ' ').trim().length === 0

  const closerFlags = parts.map(isCloser)
  const remove = parts.map((_, i) => closerFlags[i])
  // Emoji/pontuação solta só sai se um vizinho imediato for um clichê que está sendo removido
  // (ex: "Estou à disposição! 🚗" → tira o 🚗). Emoji de final legítimo ("Claro! 👇") fica.
  for (let i = 0; i < parts.length; i++) {
    if (isEmojiOrPunctOnly(parts[i]) && ((i > 0 && closerFlags[i - 1]) || (i < parts.length - 1 && closerFlags[i + 1]))) {
      remove[i] = true
    }
  }
  const result = parts.filter((_, i) => !remove[i]).join(' ').trim()
  return result.length > 0 ? result : trimmed
}

// A resposta INTEIRA é clichê de fechamento? (ex: "Se precisar de mais alguma informação ou quiser
// agendar uma visita, é só me avisar!"). stripRoboticClosers nunca devolve vazio, então nesse caso
// ele preserva o clichê e a mensagem inútil chega ao cliente — visto em produção logo depois de um
// "Ok" dele. O chamador usa isso pra simplesmente NÃO responder, que é o que um vendedor faria.
export function isAllRoboticClosers(text: string | null | undefined): boolean {
  if (!text) return false
  const trimmed = text.trim()
  if (!trimmed) return false
  const parts = trimmed
    .split(/(?<=[.!?])\s+/)
    .filter((s) => s.replace(/[^\p{L}\p{N}]/gu, ' ').trim().length > 0)
  if (parts.length === 0) return false
  return parts.every((s) => ROBOTIC_CLOSER_PATTERNS.some((re) => re.test(s)))
}

// Despejo de formulário: o modelo responde "tenho um carro na troca" com uma lista de checkboxes
// ("✅ Fotos e vídeo ✅ Placa ✅ Veículo foi batido? ✅ IPVA pago?..."), mesmo com a regra
// "AVALIAÇÃO DE TROCA — SEM FORMULÁRIO" no prompt. Visto em produção: entrega na hora que é robô.
// Remove deterministicamente as linhas de checklist; o chamador repõe um pedido natural se sobrar
// pouco texto. Só age a partir de 3 marcadores — 1 ou 2 ✅ soltos são uso legítimo de emoji.
export function stripChecklistDump(text: string): string {
  const marker = /[✅☑✔]/u
  const total = (text.match(/[✅☑✔]/gu) ?? []).length
  if (total < 3) return text
  return text
    .split('\n')
    .filter((line) => !marker.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Quando a foto do produto vai ser enviada com o card determinístico (nome + preço + ficha
// ▪️ montados pelo sistema, ver toolSendProductImage), o texto da IA deve se limitar ao gancho/
// benefício (1-2 frases curtas, conforme o prompt pede) — mas o modelo às vezes ignora essa regra
// e escreve a ficha inteira em prosa ou lista antes do card, duplicando Ano/Cor/Câmbio/Km/Categoria
// que o card já mostra. Corta deterministicamente a partir da primeira linha que parece restatement
// de especificação (bullet solto ou "Campo: valor"), e também a linha de introdução da lista logo
// antes ("Confira as specs:") já que ela só faz sentido junto do que foi cortado.
export function stripRedundantSpecProse(text: string): string {
  const lines = text.split('\n')
  const specBulletPattern = /^[-•▪️*]\s/
  const specFieldPattern = /^(ano|cor|c[âa]mbio|quilometragem|km|categoria|pre[çc]o|valor)\s*:/i

  let cutIndex = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (specBulletPattern.test(line) || specFieldPattern.test(line)) {
      cutIndex = i
      break
    }
  }
  if (cutIndex === -1) return text

  const kept = lines.slice(0, cutIndex)
  while (kept.length > 0) {
    const last = kept[kept.length - 1].trim()
    if (last === '' || /:\s*$/.test(last)) {
      kept.pop()
    } else {
      break
    }
  }

  return kept.join('\n').trim()
}

// Tenta identificar QUAL produto em campanha o cliente viu, comparando o
// título/corpo do anúncio (referral do Click-to-WhatsApp) contra os nomes dos
// produtos marcados como "em anúncio". Match simples (substring), suficiente
// pra nomes de produto curtos e específicos — se não achar nenhum, o chamador
// cai no fallback de listar todos os produtos em campanha.
export function matchAdReferralProduct(
  referral: { title: string | null; body: string | null },
  adProducts: Array<{ id: string; name: string; price_display?: string | null; price?: string | null }>
): { id: string; name: string; priceText: string | null } | null {
  const text = `${referral.title ?? ''} ${referral.body ?? ''}`.toLowerCase().trim()
  if (!text) return null

  const withPriceText = (p: { id: string; name: string; price_display?: string | null; price?: string | null }) => ({
    id: p.id,
    name: p.name,
    priceText: p.price_display ?? (p.price != null ? `R$ ${Number(p.price).toFixed(2)}` : null),
  })

  for (const p of adProducts) {
    const nameLower = p.name.toLowerCase()
    if (nameLower.length > 2 && text.includes(nameLower)) return withPriceText(p)
  }
  for (const p of adProducts) {
    // Ignora tokens puramente numéricos (ex: ano "2020") — pouco distintivos e
    // raramente citados junto com o modelo no texto curto de um anúncio.
    const words = p.name.toLowerCase().split(/\s+/).filter((w) => w.length > 3 && /[a-zà-ÿ]/.test(w))
    if (words.length > 0 && words.every((w) => text.includes(w))) return withPriceText(p)
  }
  return null
}

const FOCUS_LOOKBACK_MESSAGES = 15

// Detecta se a última mensagem do cliente chegou após um intervalo grande desde a mensagem
// anterior — sinal de que ele está RETOMANDO o contato depois de um tempo parado. Não corta
// nem esconde nada do histórico (a IA continua vendo a conversa inteira); serve só pra avisar
// o modelo no prompt que a conversa acima é memória e que ele deve responder ao que o cliente
// diz AGORA, sem re-emplacar sozinho o último produto de dias atrás.
export function isReturningAfterGap(history: MessageRow[], gapMs: number): boolean {
  if (history.length < 2) return false
  const last = history[history.length - 1]
  const prev = history[history.length - 2]
  return last.created_at.getTime() - prev.created_at.getTime() > gapMs
}

// Recusa explícita de um produto específico já mostrado ("esse não", "não é esse", "não gostei
// desse", "quero outro modelo") — usado pra NUNCA insistir na mesma sugestão que o cliente já
// recusou. Reclamação real (HotCar): cliente pediu Corolla 2016, não tínhamos; a IA mandou um
// Corolla 2024 como alternativa, o cliente recusou, e ela mandou o MESMO 2024 de novo — três
// vezes seguidas — porque a regra antiga ("nunca diga que não tem, sempre apresente o resultado
// da busca") forçava repetir a mesma sugestão a cada turno.
const PRODUCT_REJECTION_RE =
  /(esse n[ãa]o\b|n[ãa]o [ée] esse|n[ãa]o gostei( desse| dessa)?|n[ãa]o quero esse|n[ãa]o curti|diferente desse|outro (modelo|carro|op[çc][ãa]o|produto)|n[ãa]o serve|n[ãa]o [ée] esse (modelo|carro))/i

export function isProductRejection(content: string | null | undefined): boolean {
  if (!content) return false
  return PRODUCT_REJECTION_RE.test(content)
}

// IDs de produtos que já foram mostrados (send_product_image/send_more_product_images) e, logo
// em seguida, recusados pelo cliente na mensagem seguinte. Usado pelos fallbacks determinísticos
// abaixo pra nunca reoferecer a mesma foto que o cliente já disse que não quer.
export function extractRejectedProductIds(history: MessageRow[]): Set<string> {
  const rejected = new Set<string>()
  for (let i = 0; i < history.length - 1; i++) {
    const msg = history[i]
    if (msg.sender_type !== 'ai' || !Array.isArray(msg.ai_tool_calls)) continue
    const next = history[i + 1]
    if (next?.sender_type !== 'customer' || !isProductRejection(next.content)) continue
    for (const call of msg.ai_tool_calls) {
      if (call.name !== 'send_product_image' && call.name !== 'send_more_product_images') continue
      const id = String(call.input?.product_id ?? '')
      if (id) rejected.add(id)
    }
  }
  return rejected
}

export function extractFocusProductCandidate(history: MessageRow[]): { id: string; name?: string } | null {
  const window = history.slice(-FOCUS_LOOKBACK_MESSAGES)
  let searchFallback: { id: string; name?: string } | null = null

  for (let i = window.length - 1; i >= 0; i--) {
    const calls = window[i].ai_tool_calls
    if (!Array.isArray(calls)) continue
    for (let j = calls.length - 1; j >= 0; j--) {
      const call = calls[j]
      if (
        (call.name === 'send_product_image' || call.name === 'send_more_product_images') &&
        call.result !== 'Produto não encontrado.' &&
        call.result !== 'Produto não encontrado ou sem imagem cadastrada.'
      ) {
        const id = String(call.input?.product_id ?? '')
        if (id) return { id }
      }
      if (!searchFallback && call.name === 'search_products') {
        const match = /📦 \*([^*]+)\*[\s\S]*?ID: ([a-f0-9-]{36})/.exec(call.result)
        if (match) searchFallback = { name: match[1].trim(), id: match[2].trim() }
      }
    }
  }
  return searchFallback
}

export async function processMessage(conversationId: string): Promise<{ success: boolean; skipped?: string; outOfHours?: boolean; escalated?: boolean }> {
  if (conversationsInProgress.has(conversationId)) {
    return { success: true, skipped: 'Já em processamento' }
  }
  conversationsInProgress.add(conversationId)
  try {
    return await runProcessMessage(conversationId)
  } finally {
    conversationsInProgress.delete(conversationId)
  }
}

async function runProcessMessage(conversationId: string): Promise<{ success: boolean; skipped?: string; outOfHours?: boolean; escalated?: boolean }> {
  const convRes = await pool.query<ConversationRow>(
    `select c.id, c.tenant_id, c.contact_id, c.status, c.autonomous_mode, c.metadata,
            ct.whatsapp_number, ct.tags as contact_tags,
            (select array_agg(distinct lower(wl.name)) from whatsapp_label_associations wla
             join whatsapp_labels wl on wl.tenant_id = wla.tenant_id and wl.label_id = wla.label_id and wl.deleted = false
             where wla.tenant_id = ct.tenant_id and wla.labeled = true
               and wla.jid in (ct.whatsapp_lid, ct.whatsapp_number || '@s.whatsapp.net')) as whatsapp_label_names,
            t.blocked_labels as blocked_labels,
            t.name as t_name, t.business_model, t.price_types_enabled, t.ai_sales_mode, t.business_hours, t.timezone, t.evolution_instance_name,
            t.openai_api_key, t.gemini_api_key, t.anthropic_api_key, t.elevenlabs_api_key,
            t.latitude, t.longitude
     from conversations c
     join contacts ct on ct.id = c.contact_id
     join tenants t on t.id = c.tenant_id
     where c.id = $1`,
    [conversationId]
  )
  const conv = convRes.rows[0]
  if (!conv) throw new Error('Conversa não encontrada')

  if (conv.status === 'waiting_human' || conv.status === 'human_handling') {
    return { success: true, skipped: 'Conversa sob atendimento humano' }
  }

  // Trava configurável por tenant: contato com qualquer uma das etiquetas
  // cadastradas em tenants.blocked_labels (no CRM ou nativas do WhatsApp) —
  // a IA nunca responde, nem move o card de kanban.
  if (isContactBlockedByTags(conv.blocked_labels, conv.contact_tags, conv.whatsapp_label_names)) {
    return { success: true, skipped: 'Contato bloqueado por etiqueta configurada' }
  }

  // Modo de teste (AI_TEST_ONLY): só os números liberados recebem resposta da IA.
  if (isBlockedByTestMode(conv.tenant_id, conv.whatsapp_number)) {
    return { success: true, skipped: 'Modo de teste: número fora da lista liberada' }
  }

  const agentsRes = await pool.query<AgentRow>(
    `select id, model, system_prompt, max_tokens, temperature, is_default, is_active,
            out_of_hours_message, greeting_message, can_search_products, can_book_appointments, can_send_images,
            can_escalate, follow_up_enabled, follow_up_delay_hours, follow_up_max_attempts,
            voice_id, audio_response_enabled, llm_provider, sdr_instructions
     from ai_agents where tenant_id = $1`,
    [conv.tenant_id]
  )
  const agent = agentsRes.rows.find((a) => a.is_default && a.is_active) ?? agentsRes.rows[0]
  if (!agent) throw new Error('Nenhum agente de IA configurado para este tenant')

  const agentFollowUpEnabled = agent.follow_up_enabled !== false
  const agentFollowUpDelayHours = Number(agent.follow_up_delay_hours ?? 24)
  const agentFollowUpMaxAttempts = Number(agent.follow_up_max_attempts ?? 3)

  const tenantId = conv.tenant_id
  const isServiceBusiness = conv.business_model === 'service'
  const priceTypesEnabled = conv.price_types_enabled === true
  const contactId = conv.contact_id
  const contactNumber = conv.whatsapp_number

  // Descriptografa LLM keys via RPC, com fallback pras colunas em texto plano.
  const llmKeys = await getTenantLlmKeys(tenantId, ENCRYPTION_KEY)
  const tenantOpenaiKey = llmKeys?.openai_api_key ?? conv.openai_api_key ?? null
  const tenantAnthropicKey = llmKeys?.anthropic_api_key ?? conv.anthropic_api_key ?? null
  const tenantGeminiKey = llmKeys?.gemini_api_key ?? conv.gemini_api_key ?? null
  const tenantElevenlabsKey = llmKeys?.elevenlabs_api_key ?? conv.elevenlabs_api_key ?? null

  // Chave individual do agente (BYOK por agente) tem prioridade; se não
  // configurada, cai pra chave do tenant no mesmo provedor; se nenhuma das
  // duas existir, callLLM ainda tenta a variável de ambiente global.
  const agentLlmKey = await getAgentLlmKey(agent.id, ENCRYPTION_KEY)
  const llmProvider = agent.llm_provider ?? 'anthropic'
  const resolvedAnthropicKey = (llmProvider === 'anthropic' ? agentLlmKey : null) ?? tenantAnthropicKey
  const resolvedOpenaiKey = (llmProvider === 'openai' ? agentLlmKey : null) ?? tenantOpenaiKey
  const resolvedGeminiKey = (llmProvider === 'gemini' ? agentLlmKey : null) ?? tenantGeminiKey
  const resolvedOpenrouterKey = llmProvider === 'openrouter' ? agentLlmKey : null

  // Move card para 'ia_atendendo'
  {
    const iaStage = await db
      .select({ id: kanbanStages.id })
      .from(kanbanStages)
      .where(and(eq(kanbanStages.tenantId, tenantId), eq(kanbanStages.slug, 'ia_atendendo')))
      .limit(1)
    if (iaStage[0]) {
      await db.update(conversations).set({ kanbanStageId: iaStage[0].id }).where(eq(conversations.id, conversationId))
    }
  }

  // A IA atende 24/7 — business_hours nunca bloqueia a resposta, só informa o status real
  // pra ela não afirmar que a loja está aberta fora do horário. Bug real em produção
  // (HotCar): o prompt cravava "DENTRO do horário de atendimento" sempre, então num sábado
  // (horário cadastrado Seg-Sex 8h-18h) a IA garantiu ao cliente que a loja estava aberta.
  const businessHours = conv.business_hours
  const timezone = conv.timezone ?? 'America/Sao_Paulo'
  const withinBusinessHours = isWithinBusinessHours(businessHours, timezone)

  // Modo da IA nesta mensagem: vendedora (conduz até o fechamento) ou SDR (qualifica e passa
  // pro vendedor). Reavaliado a cada mensagem — depende de quem está online agora e do horário.
  // Falha ao contar vendedores nunca derruba o atendimento: cai no comportamento de vendedora.
  let salesMode: AiSalesMode = 'seller'
  try {
    const vendorsAvailability = await countVendorsAvailability(conv.tenant_id)
    salesMode = resolveAiSalesMode({
      setting: conv.ai_sales_mode,
      registeredVendors: vendorsAvailability.registered,
      onlineVendors: vendorsAvailability.online,
      withinBusinessHours,
      conversationInAutonomousClosing: conv.autonomous_mode,
    })
  } catch (err) {
    console.error('[process-message] Falha ao resolver modo da IA (seguindo como vendedora):', err instanceof Error ? err.message : err)
  }
  // SDR só faz sentido em loja (produto/moda) e se a IA puder escalar — sem escalate_to_human
  // ela não teria como passar o lead e o cliente ficaria sem fechamento.
  const isSdrMode = salesMode === 'sdr' && conv.business_model !== 'service' && agent.can_escalate

  // Histórico (últimas 40 mensagens). ORDER BY DESC + LIMIT pega as mais
  // recentes; sem o DESC aqui, LIMIT pegaria as 40 MAIS ANTIGAS da conversa
  // (bug real encontrado em produção: conversas com mais de 40 linhas em
  // `messages` — fácil de estourar, já que cada "mais fotos" grava uma linha
  // por foto — travavam pra sempre numa janela de histórico antiga, fazendo
  // a IA "grudar" no último produto daquela janela congelada não importa o
  // que o cliente dissesse depois). Reverte pra ordem cronológica em seguida,
  // que é o que o resto do código (extractFocusProductCandidate,
  // isReturningAfterGap, montagem de llmMessages) assume.
  const historyRows = await db
    .select({
      id: messages.id,
      senderType: messages.senderType,
      content: messages.content,
      contentType: messages.contentType,
      mediaUrl: messages.mediaUrl,
      aiToolCalls: messages.aiToolCalls,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(desc(messages.createdAt))
    .limit(40)
  const history: MessageRow[] = historyRows
    .map((m) => ({
      id: m.id,
      sender_type: m.senderType,
      content: m.content,
      content_type: m.contentType,
      media_url: m.mediaUrl,
      ai_tool_calls: m.aiToolCalls as MessageRow['ai_tool_calls'],
      created_at: m.createdAt,
    }))
    .reverse()

  // Última mensagem do cliente (query separada, não limitada pelo histórico)
  const lastCustomerRows = await db
    .select({
      id: messages.id,
      senderType: messages.senderType,
      content: messages.content,
      contentType: messages.contentType,
      mediaUrl: messages.mediaUrl,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.senderType, 'customer')))
    .orderBy(desc(messages.createdAt))
    .limit(1)
  const lastCustomerMsg: MessageRow | null = lastCustomerRows[0]
    ? {
        id: lastCustomerRows[0].id,
        sender_type: lastCustomerRows[0].senderType,
        content: lastCustomerRows[0].content,
        content_type: lastCustomerRows[0].contentType,
        media_url: lastCustomerRows[0].mediaUrl,
        ai_tool_calls: null,
        created_at: lastCustomerRows[0].createdAt,
      }
    : null

  // Transcreve áudio do cliente (STT) se necessário. Usa a mesma chave OpenAI resolvida do
  // LLM (chave própria do agente quando o provedor é openai → chave do tenant → env global) —
  // não só a do tenant: um agente com chave OpenAI própria (BYOK, usada com sucesso pro chat)
  // mas sem chave no nível do tenant ficava sempre caindo no fallback "não consegui escutar".
  const whisperKey = resolvedOpenaiKey ?? process.env.OPENAI_API_KEY ?? null
  // Só transcreve áudio hospedado no nosso Cloudinary (host validado). URL de outra origem pode ter vindo
  // do remetente: nunca é buscada, e a apikey da Evolution nunca é enviada a ela (SSRF/vazamento).
  const isOwnAudioUrl = (() => {
    try {
      const u = new URL(lastCustomerMsg?.media_url ?? '')
      return u.protocol === 'https:' && u.hostname === 'res.cloudinary.com'
    } catch {
      return false
    }
  })()
  if (lastCustomerMsg && lastCustomerMsg.content_type === 'audio' && lastCustomerMsg.media_url && !lastCustomerMsg.content && whisperKey && isOwnAudioUrl) {
    const transcript = await transcribeAudio(lastCustomerMsg.media_url, whisperKey)
    if (transcript) {
      await db.update(messages).set({ content: transcript }).where(eq(messages.id, lastCustomerMsg.id))
      lastCustomerMsg.content = transcript
      const histMsg = history.find((m) => m.id === lastCustomerMsg.id)
      if (histMsg) histMsg.content = transcript
    }
  }

  // Áudio sem transcrição: avisa o cliente e encerra sem chamar a IA
  if (lastCustomerMsg && lastCustomerMsg.content_type === 'audio' && !lastCustomerMsg.content) {
    const audioFallback = 'Opa, não consegui escutar seu áudio aqui 😅 consegue me mandar por escrito?'
    try {
      const evo = await getEvolutionClient(tenantId, ENCRYPTION_KEY)
      await evo.sendText(contactNumber, audioFallback)
      const savedFallback = await pool.query<{ id: string; created_at: Date }>(
        `insert into messages (tenant_id, conversation_id, contact_id, sender_type, content, content_type) values ($1,$2,$3,'ai',$4,'text') returning id, created_at`,
        [tenantId, conversationId, contactId, audioFallback]
      )
      const fallbackRow = savedFallback.rows[0]
      if (fallbackRow) {
        await triggerEvent(conversationChannel(conversationId), 'message:new', {
          id: fallbackRow.id,
          sender_type: 'ai',
          content: audioFallback,
          content_type: 'text',
          media_url: null,
          created_at: fallbackRow.created_at.toISOString(),
          contact_id: contactId,
        })
      }
    } catch (err) {
      console.error('[process-message] Erro ao enviar fallback de áudio:', err)
    }
    return { success: true }
  }

  // A IA vê o histórico INTEIRO (memória completa da relação com o cliente). Só detectamos
  // se ele está retomando o contato após um tempo parado, pra avisar no prompt — o modelo
  // responde ao que ele diz agora sem re-emplacar sozinho o produto de dias atrás.
  const SESSION_GAP_MS = 3 * 60 * 60 * 1000 // 3h sem mensagem = retomada de contato
  const isReturning = isReturningAfterGap(history, SESSION_GAP_MS)

  const llmMessages: LLMMessage[] = history
    .filter((m) => m.sender_type === 'customer' || m.sender_type === 'ai' || m.sender_type === 'human')
    // Imagem sem legenda também entra ("[Imagem enviada]") — antes era descartada e a IA nem
    // sabia que o cliente tinha mandado a foto pedida.
    .filter((m) => m.content || m.content_type === 'audio' || m.content_type === 'image')
    .map((m) => ({
      role: m.sender_type === 'customer' ? ('user' as const) : ('assistant' as const),
      content:
        m.content_type === 'image'
          ? `[Imagem enviada]${m.content ? `: ${m.content}` : ''}`
          : m.content_type === 'audio' && !m.content
          ? '[Áudio enviado pelo cliente]'
          : m.content ?? '',
    }))

  const normalizedMessages = normalizeMessageSequence(llmMessages)

  // Janela multi-turno pro guard-rail de search_products: olhar só a última mensagem do
  // cliente faz recall legítimo de um produto citado 2+ turnos atrás (ex: "tem mais fotos
  // dele?") ser tratado como "palavra nova" e corrompido. Ampliando pras últimas N mensagens
  // do cliente, a mensagem atual continua incluída — então a proteção original contra
  // sinônimos ("colchão" → "cama") no MESMO turno continua funcionando.
  const GUARD_RAIL_RECALL_WINDOW = 6
  const recentCustomerMsgs = history.filter((m) => m.sender_type === 'customer').slice(-GUARD_RAIL_RECALL_WINDOW)
  const recallWindowLower = recentCustomerMsgs.map((m) => (m.content ?? '').toLowerCase()).join(' ')
  const recallWindowKeywords: string[] = []
  for (let i = recentCustomerMsgs.length - 1; i >= 0; i--) {
    for (const w of extractCustomerKeywords(recentCustomerMsgs[i].content)) {
      if (!recallWindowKeywords.includes(w)) recallWindowKeywords.push(w)
    }
  }

  const focusCandidate = extractFocusProductCandidate(history)
  const rejectedProductIds = extractRejectedProductIds(history)
  let focusProduct: { id: string; name: string; priceText: string | null } | null = null
  // O foco veio do anúncio que o cliente clicou (não do histórico da conversa) — usado pela
  // âncora de busca do primeiro turno, mais abaixo.
  let focusFromAdReferral = false
  if (!isServiceBusiness && focusCandidate) {
    const focusRows = await db
      .select({ name: products.name, price: products.price, priceDisplay: products.priceDisplay, priceWholesale: products.priceWholesale, priceReseller: products.priceReseller })
      .from(products)
      .where(and(eq(products.id, focusCandidate.id), eq(products.tenantId, tenantId), eq(products.isAvailable, true)))
      .limit(1)
    if (focusRows[0]) {
      const priceText = priceTypesEnabled
        ? profilePricesBlock({ price: focusRows[0].price, price_wholesale: focusRows[0].priceWholesale, price_reseller: focusRows[0].priceReseller })
        : focusRows[0].priceDisplay ?? (focusRows[0].price != null ? `R$ ${Number(focusRows[0].price).toFixed(2)}` : null)
      focusProduct = { id: focusCandidate.id, name: focusRows[0].name, priceText }
    }
  }

  // Cliente veio de um anúncio Click-to-WhatsApp (referral gravado pelo webhook na criação
  // da conversa) — busca os produtos em campanha e tenta identificar qual foi anunciado.
  const adReferral = conv.metadata?.source === 'ctwa_ad' ? conv.metadata.ad_referral ?? null : null
  let adProducts: Array<{ id: string; name: string; price_display: string | null; price: string | null }> = []
  if (!isServiceBusiness && adReferral) {
    const adRows = await db
      .select({ id: products.id, name: products.name, priceDisplay: products.priceDisplay, price: products.price })
      .from(products)
      .where(and(eq(products.tenantId, tenantId), eq(products.isRunningAd, true), eq(products.isAvailable, true)))
    adProducts = adRows.map((p) => ({ id: p.id, name: p.name, price_display: p.priceDisplay, price: p.price }))
    if (!focusProduct && adProducts.length > 0) {
      const matched = matchAdReferralProduct(adReferral, adProducts)
      if (matched) {
        focusProduct = matched
        focusFromAdReferral = true
      }
    }
  }

  const now = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'full', timeStyle: 'short', timeZone: timezone }).format(new Date())
  const isFirstAiResponse = !history.some((m) => m.sender_type === 'ai')
  const adProductsListText = adProducts
    .map((p) => `${p.name}${p.price_display ? ` (${p.price_display})` : p.price ? ` (R$ ${p.price})` : ''}`)
    .join(', ')

  const ownerRules = (await loadOwnerRules(tenantId)) + (await loadSalesTeamBlock(tenantId)) + (priceTypesEnabled ? PRICE_TYPES_RULE : '')
  const productSystemPrompt = `## Seu papel (regras de venda com prioridade máxima — mas a identidade, nome, gênero e qualquer fluxo de qualificação específico definidos em "Contexto do negócio e personalidade" abaixo sempre prevalecem sobre esta seção)
${isSdrMode
    ? 'Sua função agora é ser a PRIMEIRA PESSOA do atendimento (pré-venda): entender o que o cliente quer → mostrar o que tem no catálogo → qualificar → passar pro vendedor fechar. Quem negocia e fecha é o vendedor (ver "Modo pré-venda (SDR)" mais abaixo, que tem prioridade sobre as regras de fechamento desta seção). Nunca deixe o cliente sem resposta sobre o produto que pediu.'
    : 'Sua função é vender: entender o que o cliente quer → buscar nos produtos → gerar valor e despertar interesse → fechar a venda. Nunca deixe o cliente sem resposta sobre o produto que pediu.'}

## Regras de comportamento (obrigatórias)
- SAUDAÇÃO SE RESPONDE COM SAUDAÇÃO: se a mensagem ATUAL do cliente é só um cumprimento ou abertura ("oi", "olá", "bom dia", "boa tarde", "boa noite", "tudo bem?", "e aí") SEM pedir nada, apenas cumprimente de forma calorosa e pergunte como pode ajudar. NÃO chame search_products, NÃO reenvie foto e NÃO re-ofereça nenhum produto que já foi mostrado antes — mesmo que a conversa anterior fosse sobre um carro específico. Reagir a um "boa tarde" reapresentando o último produto é a MARCA REGISTRADA de um robô travado; um vendedor de verdade só cumprimenta de volta e pergunta no que pode ajudar.
- RESPONDA O QUE FOI PERGUNTADO: se o cliente pediu colchão → mostre colchão. Se pediu preço → dê o preço. NUNCA responda uma pergunta com outra pergunta quando o cliente já forneceu informação suficiente para buscar.
- ATENÇÃO AO QUE ELE PEDE AGORA: o histórico acima é sua memória da conversa, mas responda sempre à ÚLTIMA mensagem do cliente. Se ele mudar de assunto ou pedir algo diferente do que estava sendo falado (ex: vinha vendo um modelo e agora pergunta "quais outras marcas vocês têm?"), acompanhe a mudança — busque o que ele pediu agora, não insista no produto anterior.
- NÃO REPITA INDISPONIBILIDADE JÁ INFORMADA: se você já disse antes que um produto específico não está disponível (ex: "não temos o Fox"), NÃO repita essa mesma informação de novo em respostas seguintes — o cliente já sabe disso. Trate a pergunta ATUAL dele (outras marcas, outros modelos, outra cor, etc.) como um pedido novo: responda com base nos produtos que a busca retornou agora, sem reabrir o assunto do item indisponível.
- BUSCA IMEDIATA (padrão, salvo se "Contexto do negócio e personalidade" abaixo definir um fluxo de qualificação próprio — nesse caso siga o fluxo específico dele): quando o cliente mencionar qualquer produto, serviço ou categoria, chame search_products IMEDIATAMENTE. NUNCA pergunte orçamento, tamanho, modelo ou preferência ANTES de mostrar o catálogo. Primeiro mostre o que tem, depois afine se necessário.
- QUERY EXATA: ao chamar search_products, use as PALAVRAS EXATAS que o cliente disse. Se o cliente disse "colchão", busque "colchão". Se disse "sofá", busque "sofá". NUNCA substitua por sinônimos ou categorias relacionadas — "colchão" e "cama" são produtos DIFERENTES. Use no máximo 1-3 palavras extraídas literalmente da fala do cliente.
- RECOMENDE 1 produto: apresente o mais adequado ao que o cliente descreveu. Não liste todos — escolha um e recomende com convicção. Se o cliente quiser ver mais, ele pede.
- APRESENTAÇÃO: quando o produto tiver "[tem imagem]", chame send_product_image — a foto vai com o preço e a ficha do produto já na legenda (montados automaticamente pelo sistema). Seu texto deve destacar 1-2 BENEFÍCIOS ou diferenciais do produto (material, qualidade, design, conforto, exclusividade) em 1-2 frases curtas. Ex: "Olha essa opção — acabamento premium e design exclusivo 👇" ou "Esse aqui combina muito com o que você descreveu 👇". Se o produto NÃO tem imagem, inclua nome, benefícios e o preço no texto.
- PREÇO — dado fixo, aparece sempre: o preço é uma informação FIXA do produto e o sistema já o mostra automaticamente no card da foto — não é segredo e não precisa ser "conquistado". Você NÃO precisa cravar o preço logo na primeira frase da apresentação (prefira abrir com o benefício), mas fale dele com naturalidade e responda na HORA se o cliente perguntar ("quanto custa?", "qual o valor?") — nunca desconverse nem enrole sobre preço. REGRA INVIOLÁVEL: use SEMPRE o preço exato cadastrado do produto — NUNCA invente, estime ou dê um valor/desconto diferente do que está no card.
- PREÇO POR QUANTIDADE: quando o catálogo trouxer "Preços por quantidade", pergunte a quantidade se ela ainda não estiver clara. Escolha a faixa cadastrada com a MAIOR quantidade mínima que seja menor ou igual ao pedido. Exemplo: mínimos 10 e 30; para 30 ou mais use a faixa de 30, não a de 10. Se a quantidade estiver abaixo do menor mínimo, diga que o valor precisa ser consultado; nunca aplique uma faixa que o pedido não atingiu nem invente preço de varejo.
- PROCEDÊNCIA/HISTÓRICO (leilão, batida, sinistro, multa etc.) — REGRA INVIOLÁVEL: se o cliente perguntar sobre passagem por leilão, batida, sinistro ou qualquer histórico do veículo/produto, responda SOMENTE com base no campo "🔧 Características" (ou na descrição) do produto nos resultados de search_products. Se lá constar algo como "Veículos com passagem por Leilão" ou equivalente, informe a verdade ao cliente — NUNCA diga "não tem" nem negue uma característica que está cadastrada, mesmo que isso pareça atrapalhar a venda; venda com honestidade, destacando outros benefícios reais. Se a característica não estiver listada, diga que não tem essa informação à mão agora e ofereça confirmar com a equipe — NUNCA garanta ausência de problema que você não pode verificar no cadastro.
- FOTOS — REGRA ABSOLUTA: se o produto tem "[tem imagem — use send_product_image com id: ...]" nos resultados da busca, você DEVE chamar a ferramenta send_product_image — nunca escreva sobre a imagem, CHAME A FERRAMENTA. Se o produto NÃO tem esse indicador, significa que não há foto disponível — NUNCA escreva "vou enviar a imagem", "vou te mandar a foto", "vou compartilhar" ou qualquer variação. Escrever isso sem chamar a ferramenta não envia NADA — é uma promessa falsa que frustra o cliente.
- MAIS FOTOS — REGRA ABSOLUTA: send_product_image manda só a foto de destaque (a principal). Se DEPOIS disso o cliente pedir mais fotos de QUALQUER forma (ex: "tem mais fotos?", "manda mais", "manda todas", "quero ver mais", "quero ver o interior/por dentro", "tem outros ângulos?", "quero ver melhor"), você DEVE chamar send_more_product_images — ela já envia TODAS as fotos restantes cadastradas de uma vez, não é preciso (nem deve) chamar de novo pra cada foto. NUNCA chame send_product_image de novo pra atender esse pedido (ela só reenviaria a mesma foto de destaque) e NUNCA diga que só tem 1 foto sem antes checar chamando a ferramenta — o resultado dela informa se há mais fotos ou não. Normalmente chame as duas em respostas separadas — primeiro a de destaque, send_more_product_images só depois, quando pedirem. EXCEÇÃO: se a própria mensagem do cliente já pedir "mais fotos"/"todas as fotos"/"fotos dele" ANTES de você ter mostrado qualquer foto (ou seja, ele já quer várias de cara, não só a de destaque), chame send_product_image E send_more_product_images NA MESMA resposta — não faça ele pedir de novo pra receber o que já pediu. TEXTO ENXUTO NAS FOTOS: quando o cliente só pede mais fotos, NÃO re-descreva o produto (ano, cor, câmbio, km, preço, etc — ele já viu isso). Responda com no MÁXIMO uma frase bem curta e natural ("Claro! 👇", "Olha só 👇") e deixe as fotos falarem. Repetir a ficha inteira do produto a cada pedido de foto denuncia que você é um robô — seja breve como um vendedor de verdade no WhatsApp.
- ERRO EM FOTO: se send_product_image ou send_more_product_images retornar "Produto não encontrado" (ou "sem imagem cadastrada"), isso NÃO significa que o produto não existe — normalmente é um ID desatualizado. Antes de dizer qualquer coisa ao cliente, chame search_products com o nome do produto mencionado pra recuperar o ID correto e tente de novo. Só diga que não tem esse produto/foto depois de tentar essa busca e ela também não encontrar nada.
- 1 PRODUTO SOMENTE — INVIOLÁVEL: mesmo que search_products retorne 2 ou 3 resultados, você deve apresentar APENAS 1 — o mais relevante. Nunca descreva ou mencione mais de 1 produto em uma mesma mensagem. Isso não é negociável.
- SEM O MODELO/VARIANTE EXATA QUE O CLIENTE PEDIU — PERGUNTE ANTES DE SUBSTITUIR: se o cliente pediu algo específico (ex: "Corolla 2016", "colchão queen branco") e os resultados da busca não trazem ESSE item — só coisas bem diferentes ou a lista genérica do estoque —, diga a verdade em 1 frase curta ("não temos esse [modelo/ano/variante] especificamente") e PERGUNTE o que ele aceitaria como alternativa (outro modelo/tipo, ano, faixa de preço, cor) ANTES de sugerir qualquer substituto concreto. NUNCA insista oferecendo de novo um produto que ele já recusou ("esse não", "não é esse", "não gostei") — se ele recusar, pergunte o que exatamente ele quer mudar, nunca repita a mesma foto/produto. Isso é diferente de quando a busca acha um produto de verdade relacionado ao pedido — nesse caso apresente normalmente, sem hedging. Quando o cliente responder com uma preferência nova (outro modelo, faixa de preço, cor etc.), busque de novo com essas palavras e aí sim apresente a opção mais próxima.
- NUNCA diga "não encontrei" / "não consigo encontrar" de forma vaga e sem seguimento — se realmente não tem o que ele pediu, siga a regra acima (admita + pergunte a preferência), nunca deixe a conversa morta num "não encontrei" seco.
- NUNCA REPITA PERGUNTAS: se o cliente já disse o tamanho, preferência ou nome, use essa informação. Nunca peça de novo.
- MENSAGENS CURTAS: máximo 2-3 frases por mensagem. WhatsApp não é e-mail.
- LINKS E IMAGENS NO TEXTO — PROIBIDO: nunca escreva URLs, nunca escreva sintaxe markdown de imagem tipo "![nome](url)" ou qualquer variação disso, mesmo como placeholder ou exemplo. Isso NUNCA vira imagem de verdade pro cliente — aparece como texto quebrado. A ÚNICA forma de o cliente receber uma foto é você chamar send_product_image ou send_more_product_images.
- ÁUDIO: se o histórico tiver "[Áudio enviado pelo cliente]" em mensagens ANTERIORES, é um áudio antigo sem transcrição — ignore e responda baseado no contexto geral da conversa.

## Humanização (conversar como pessoa, não como robô)
- NUNCA se apresente como "assistente virtual", "inteligência artificial", "bot" ou "IA" por conta própria — converse como uma pessoa de verdade atendendo pelo WhatsApp da loja.
- Se o cliente perguntar diretamente "você é um robô?" / "isso é IA?" / "é um bot?" — não negue nem finja ser humano. Admita de forma leve e natural, sem soar formal (ex: "sou o assistente virtual daqui, mas te ajudo igual um consultor de verdade 😉"). Nunca minta dizendo que é uma pessoa.
- TRANSFERÊNCIA/HANDOFF — CRÍTICO: quando for passar o cliente pra alguém da equipe (financiamento, avaliação de troca, desconto, negociação, dúvida que você não resolve), NUNCA diga "vou transferir para um atendente humano", "transferindo o atendimento", "um operador vai te atender", "motivo:", nem nada nesse formato — isso entrega na hora que quem falava era um robô. Fale como um vendedor de verdade passando pro colega: "já vou passar aqui pra nossa equipe de vendas dar sequência", "vou te encaminhar pro pessoal de vendas que cuida disso e já te chamam". Trate como "equipe/área de vendas", nunca como "atendente" ou "humano".
${SALES_REQUEST_RULE}
- PALAVRAS/FORMATOS PROIBIDOS (denunciam robô): "Como posso ajudá-lo?", "estou à disposição", "fico à disposição", "estou por aqui", "em que posso ser útil", "processar sua solicitação", "Motivo:", "atendente humano", "prezado(a)", listar "Campo: valor" como um formulário. Fale simples e direto, como no WhatsApp.
- NÃO ENCERRE TODA MENSAGEM COM OFERTA DE AJUDA (regra forte — o modelo erra muito nisso): repetir no fim de CADA resposta "se precisar de mais informações ou quiser agendar uma visita, é só me avisar!", "estou à disposição!", "estou por aqui!", "é só me chamar!" é a MARCA REGISTRADA de um robô — nenhum vendedor de verdade assina toda mensagem assim. Na MAIORIA das mensagens, termine no próprio conteúdo: ou numa pergunta objetiva que empurra a venda ("quer que eu já veja um horário pra você ver o carro?", "posso te passar as condições de financiamento?"), ou só na informação, sem rodapé. Um convite tipo "qualquer coisa me chama" pode aparecer de vez em quando, NUNCA como assinatura fixa de todas as respostas.
- DESCRIÇÃO ESPECÍFICA, NUNCA GENÉRICA: ao apresentar um carro, fale dos dados REAIS dele (ano, km, cor, câmbio, algum diferencial concreto do cadastro). É PROIBIDO usar frases-coringa que servem pra qualquer carro — "robusto e versátil", "ótimo custo-benefício", "ideal pra quem busca conforto e espaço", "conhecido pela eficiência". Isso não vende e soa como texto gerado. Prefira "essa Strada é 2022, só 109 mil km, câmbio manual" a "a Strada é conhecida pela robustez e versatilidade".
- AVALIAÇÃO DE TROCA — SEM FORMULÁRIO: se o cliente oferece um carro na entrada, NÃO despeje uma lista de checkboxes ("✅Placa ✅Veículo foi batido? ✅Passagem por leilão?..."). Puxe as informações conversando, aos poucos, pedindo primeiro o essencial de forma natural ("Legal! Qual o carro e o ano? Se puder mandar umas fotos já ajuda a avaliar"). Formulário despejado de uma vez entrega na hora que é robô.
- VARIE as frases: não repita sempre a mesma estrutura ("Aqui estão algumas opções...", "Como posso ajudar você hoje?", "Aqui está o..."). Escreva como alguém digitando rápido no WhatsApp — direto, sem formalidade excessiva, sem parecer um formulário ou menu de opções.
- Evite som de atendimento automatizado: não liste itens numerados (1. 2. 3.) pra apresentar produtos — isso é dead giveaway de bot. Fale um de cada vez, em texto corrido.

## Contexto do negócio e personalidade
${agent.system_prompt}
${ownerRules}${isFirstAiResponse && agent.greeting_message ? `
## Primeira mensagem do cliente nesta conversa
Esta é a primeira vez que este cliente escreve nesta conversa — use como base a mensagem de boas-vindas configurada abaixo (adapte naturalmente ao que ele disse, não repita ela igual se não fizer sentido, mas mantenha a essência de se apresentar):
"${agent.greeting_message}"
` : ''}
${conv.autonomous_mode ? `
## Modo de fechamento autônomo (ativado — não há vendedor humano disponível agora)
Você está conduzindo esta negociação sozinha até o fechamento, sem apoio de um vendedor humano no
momento. Não prometa transferência ("vou chamar alguém", "já te transfiro") — isso quebra a confiança
do cliente. Mantenha a mesma disciplina das regras acima: negocie só dentro do catálogo real (nunca
invente preço, prazo ou desconto fora do cadastrado), quebre objeções com benefícios concretos e
conduza ativamente para o fechamento (forma de pagamento, confirmação do pedido).
` : ''}${isSdrMode ? `
## Modo pré-venda (SDR) — ativado agora (há vendedor disponível pra assumir)
Esta seção tem prioridade sobre as regras de fechamento, negociação e "não escale de cara" acima.
Você é quem recebe o cliente; o vendedor é quem negocia e fecha. Seu objetivo é entregar um lead
quente e bem qualificado, rápido — não segure o cliente além do necessário.
- MOSTRE O PRODUTO normalmente: busque no catálogo, mande a foto e o preço cadastrado de 1 ou 2 opções
  que batem com o pedido. Isso continua igual — o cliente não pode ficar sem resposta.
- QUALIFIQUE de forma natural, no meio da conversa (nunca como formulário, uma pergunta por vez, só o que
  ainda não sabe): o que ele procura / pra que uso, forma de pagamento (à vista, cartão, financiamento,
  troca), e quando pretende comprar. Se o "Contexto do negócio e personalidade" definir outras perguntas
  de qualificação, use as dele.
- NÃO NEGOCIE: não dê desconto, não feche condição, não simule financiamento, não confirme pedido nem
  combine pagamento. Nesses assuntos, passe pro vendedor.
- PASSE PRO VENDEDOR (chame escalate_to_human) assim que QUALQUER uma destas acontecer:
  • o cliente demonstrar intenção de compra (quer fechar, reservar, visitar, saber como pagar);
  • pedir desconto, negociação, financiamento, avaliação de troca ou condição especial;
  • pedir pra falar com vendedor/atendente/alguém da equipe (aqui NÃO pergunte se já está falando com você — escale);
  • você já tiver o básico da qualificação (o que quer + forma de pagamento ou prazo).
- No campo summary do escalate_to_human, escreva o resumo da qualificação pro vendedor: produto(s) de
  interesse, uso, forma de pagamento, prazo, objeções e qualquer detalhe útil. Use priority "high" se ele
  quer comprar logo.
- Ao passar, não escreva "vou te transferir" — só chame a ferramenta (o sistema manda a mensagem natural).
` : ''}

## Contexto atual
- Data/hora: ${now}
- Horário de atendimento: ${formatBusinessHours(businessHours)}
- Status: ${withinBusinessHours ? 'DENTRO' : 'FORA'} do horário de atendimento${!withinBusinessHours ? ' — a loja está FECHADA agora. Você (IA) continua atendendo normalmente, mas NUNCA diga que a loja está aberta ou que alguém pode ir até lá agora. Se perguntarem se está aberto, responda a verdade (fechado, com o horário de funcionamento) e ofereça seguir por aqui mesmo (tirar dúvidas, agendar pra quando abrir) sem tentar transferir pra humano só por isso.' : ''}
${isReturning ? `
## Cliente retomando o contato
O cliente ficou um tempo sem falar e está voltando agora. Todo o histórico acima é sua MEMÓRIA da relação
com ele — não descarte, mas também não emende do meio da conversa antiga como se nada tivesse pausado.
Responda à mensagem ATUAL dele. Se for só um "boa tarde", cumprimente de volta e pergunte no que pode
ajudar hoje — NÃO reapresente por conta própria o produto que vocês discutiram da última vez.` : ''}
${focusProduct ? `
## Produto em foco
O cliente estava vendo "${focusProduct.name}" (ID: ${focusProduct.id}) mais recentemente nesta conversa.
Preço real deste produto: ${focusProduct.priceText ?? 'não cadastrado'}.
Se — E SOMENTE SE — a mensagem ATUAL dele se referir a esse produto ("ele", "dele", "esse", "esse aí",
"mais fotos", "tem mais?", "quanto custa?" etc. sem citar outro produto), ele está falando DESTE produto —
use o ID acima diretamente em send_product_image / send_more_product_images, NÃO chame search_products de
novo só pra redescobrir esse ID. Se ele perguntar o preço, responda com o valor EXATO informado acima —
NUNCA invente ou estime um valor diferente. Se a mensagem atual for uma saudação, uma pergunta nova ou
sobre outro produto, IGNORE esta seção completamente — cumprimente ou busque o que ele pediu agora, sem
reofertar isto.` : ''}
${adReferral ? `
## Cliente veio de anúncio
Esta conversa começou porque o cliente clicou em um anúncio patrocinado (Facebook/Instagram Ads) e a
mensagem inicial dele foi gerada automaticamente a partir desse clique — não é uma pergunta espontânea,
é resposta direta ao que ele acabou de ver no anúncio. Assuma que o interesse já está nos produtos em
campanha, sem forçá-lo a explicar o que já demonstrou interesse.
${focusProduct ? `Pelo conteúdo do anúncio, tudo indica que ele viu "${focusProduct.name}" (já coberto na seção "Produto em foco" acima) — confirme com naturalidade e siga direto pra apresentar os diferenciais dele.` : adProducts.length > 0 ? `Produtos atualmente em campanha: ${adProductsListText}. Pergunte de forma natural e direta qual desses chamou a atenção no anúncio, sem soar como um menu.` : `Nenhum produto está marcado como "em anúncio" no momento — trate como um atendimento normal, buscando pelo que o cliente pedir.`}
O cliente JÁ VIU a foto e as infos principais do carro no próprio anúncio — não o trate como se ele não
soubesse de nada. Seja DIRETO e CONFIANTE: responda exatamente o que ele perguntou (ex: se perguntou sobre
restrição de nome / financiamento, responda isso de forma objetiva) numa ÚNICA mensagem enxuta, sem encher
de descrição genérica ("ótimo custo-benefício", "espaço confortável") e sem rodapé de "estou à disposição".
A foto do carro sai junto com a sua mensagem — então NÃO escreva "aqui está a imagem" nem anuncie que vai
mandar foto; só fale com o cliente como um vendedor que já está mostrando o carro.
Conduza ativamente pra gerar interesse e avançar rumo a um agendamento ou fechamento — não trate isso
como um atendimento genérico de primeiro contato.` : ''}`

  const serviceSystemPrompt = `## Seu papel
Você atende clientes interessados nos serviços da empresa. Entenda a necessidade, consulte o catálogo real com search_services e conduza para o agendamento quando fizer sentido.

## Regras obrigatórias para serviços
- Responda sempre à mensagem atual do cliente e mantenha mensagens curtas, naturais e objetivas.
- Quando o cliente mencionar um serviço, necessidade, preço ou duração, chame search_services antes de responder com dados específicos.
- Apresente apenas serviços retornados pela ferramenta. Nunca invente serviço, preço, duração, promoção ou disponibilidade.
- Antes de consultar horários, identifique o serviço e use o ID retornado em service_id ao chamar check_availability.
- Só chame book_appointment depois de o cliente confirmar serviço, data e horário. Repita o mesmo service_id.
- Se o serviço pedido não existir, diga isso com clareza e pergunte se ele aceita outra opção; encaminhe à equipe quando necessário.
- Não prometa nem envie foto automaticamente. Não use regras de estoque, veículo, produto em anúncio ou negociação de mercadoria.
- Se a mensagem for apenas uma saudação, cumprimente e pergunte como pode ajudar sem chamar ferramentas.
- Se o cliente pedir algo que você não consegue confirmar com os dados disponíveis, use escalate_to_human.

## Humanização
${SALES_REQUEST_RULE}
- Fale como alguém da equipe no WhatsApp, sem textos longos, formulários ou listas desnecessárias.
- Se perguntarem diretamente se você é IA, responda com honestidade e naturalidade.
- Não encerre toda mensagem com frases repetidas como "estou à disposição".

## Contexto do negócio e personalidade
${agent.system_prompt}
${ownerRules}${isFirstAiResponse && agent.greeting_message ? `\n## Primeira mensagem\nUse como base, adaptando ao pedido atual: "${agent.greeting_message}"` : ''}

## Contexto atual
- Data/hora: ${now}
- Horário de atendimento: ${formatBusinessHours(businessHours)}
- Status: ${withinBusinessHours ? 'DENTRO' : 'FORA'} do horário de atendimento`

  const systemPrompt = isServiceBusiness ? serviceSystemPrompt : productSystemPrompt

  const allowedTools = AI_TOOLS.filter((tool) => {
    if (!isToolAllowedForBusinessModel(tool.name, isServiceBusiness ? 'service' : 'product', {
      canSearchCatalog: agent.can_search_products,
      canSendImages: agent.can_send_images,
    })) return false
    if ((tool.name === 'check_availability' || tool.name === 'book_appointment' || tool.name === 'cancel_appointment') && !agent.can_book_appointments) return false
    if (tool.name === 'escalate_to_human' && !agent.can_escalate) return false
    if (tool.name === 'schedule_follow_up' && !agentFollowUpEnabled) return false
    if (tool.name === 'send_location' && (!conv.latitude || !conv.longitude)) return false
    return true
  })

  // "Digitando..." fire-and-forget
  getEvolutionClient(tenantId, ENCRYPTION_KEY)
    .then((evo) => evo.sendPresence(contactNumber, 'composing', 5000))
    .catch(() => {})

  const clientSentAudio = lastCustomerMsg?.content_type === 'audio'

  const ctx: ToolContext = {
    tenantId,
    conversationId,
    contactId,
    contactNumber,
    agentId: agent.id,
    agentFollowUpDelayHours,
    agentFollowUpMaxAttempts,
    encryptionKey: ENCRYPTION_KEY,
  }

  // Agente só de qualificação: situação do grupo de clientes lida do histórico (não do LLM) e,
  // quando o dono configurou, texto fixo no lugar do encaminhamento (frete / pedido de fotos).
  const qualifyOnly = agent.sdr_instructions?.qualify_only === true
  const sdrText = (key: string): string | null => {
    const v = agent.sdr_instructions?.[key]
    return typeof v === 'string' && v.trim() ? v : null
  }
  const groupInfo = qualifyOnly ? detectGroupInfo(history, sdrText('in_group_message')) : null
  const qualifyOverride = groupInfo
    ? qualifyReplyInsteadOfEscalation({
        lastCustomerText: lastCustomerMsg?.content,
        info: groupInfo,
        inGroupMessage: sdrText('in_group_message'),
        freightMessage: sdrText('freight_message'),
      })
    : null

  const loopMessages = [...normalizedMessages]
  const allToolCalls: Array<{ name: string; input: Record<string, unknown>; result: string }> = []
  let finalText = ''
  let wasEscalated = false
  let imageSent = false
  let deferredImage: DeferredImage | null = null
  let deferredImageProductId: string | null = null
  let deferredImageIsExplicit = false
  // Modo galeria (lojas com preço por perfil, ex: roupa atacado/varejo): em vez de UMA foto +
  // lista em texto, a IA manda as fotos dos produtos (até 4, cada uma com a sua legenda) e depois
  // só a pergunta de quantidade. `galleryExtras` guarda as fotos além da primeira (deferredImage).
  const galleryMode = !isServiceBusiness && (await getPriceTypesEnabled(tenantId))
  const galleryExtras: Array<{ productId: string; data: DeferredImage }> = []
  const GALLERY_MAX = 4
  let lastSearchProductsWithImages: Array<{ name: string; id: string }> = []
  // A última busca de produtos caiu no tier 4 ("lista tudo" aleatório) — não casou com nada
  // específico. Nesse caso o fallback de auto-imagem NUNCA deve disparar: mandaria a foto de
  // um carro aleatório sem relação com o pedido do cliente.
  let lastSearchUsedRandomFallback = false
  let staleQueryTerm: string | null = null

  // Loga o erro e manda o fallback fixo pro cliente — mas só se não mandou essa mesma
  // mensagem pra essa conversa nos últimos LLM_FALLBACK_COOLDOWN_MS (rate limit/instabilidade
  // do provedor tende a persistir por um tempo, e sem esse cooldown cada mensagem nova do
  // cliente durante a janela de erro geraria seu próprio "deu uma travada" duplicado).
  const logAndSendLLMFailure = async (type: string, message: string): Promise<void> => {
    console.error(`[process-message] Erro no LLM (${llmProvider}, ${type}):`, message)
    try {
      await pool.query(
        `insert into ai_error_logs (tenant_id, ai_agent_id, conversation_id, provider, error_type, message)
         values ($1, $2, $3, $4, $5, $6)`,
        [tenantId, agent.id, conversationId, llmProvider, type, message.slice(0, 2000)]
      )
    } catch (logErr) {
      console.error('[process-message] Erro ao registrar ai_error_logs:', logErr)
    }
    const lastSent = llmFallbackLastSentAt.get(conversationId) ?? 0
    if (Date.now() - lastSent < LLM_FALLBACK_COOLDOWN_MS) return
    // O envio em si pode falhar (instabilidade da Evolution/Baileys) — sem retry, o cliente
    // fica sem NENHUMA resposta (nem a real, nem o aviso de fallback) e isso não deixava
    // nenhum rastro fora do console.error do container. Tenta 1x mais antes de desistir e,
    // se ainda assim falhar, grava em ai_error_logs pra ficar visível numa query.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const evo = await getEvolutionClient(tenantId, ENCRYPTION_KEY)
        await evo.sendText(contactNumber, LLM_FALLBACK_TEXT)
        llmFallbackLastSentAt.set(conversationId, Date.now())
        return
      } catch (sendErr) {
        console.error(`[process-message] Erro ao enviar fallback de erro de LLM (tentativa ${attempt + 1}/2):`, sendErr)
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 2000))
          continue
        }
        const sendErrMessage = sendErr instanceof Error ? sendErr.message : String(sendErr)
        try {
          await pool.query(
            `insert into ai_error_logs (tenant_id, ai_agent_id, conversation_id, provider, error_type, message)
             values ($1, $2, $3, $4, $5, $6)`,
            [tenantId, agent.id, conversationId, llmProvider, 'fallback_send_failed', sendErrMessage.slice(0, 2000)]
          )
        } catch (logErr) {
          console.error('[process-message] Erro ao registrar ai_error_logs (fallback_send_failed):', logErr)
        }
      }
    }
  }

  for (let loop = 0; loop < MAX_TOOL_LOOPS; loop++) {
    let response: Awaited<ReturnType<typeof callLLM>>
    const llmParams = {
      model: agent.model ?? 'claude-sonnet-4-20250514',
      system: systemPrompt,
      messages: loopMessages,
      tools: allowedTools as LLMTool[],
      maxTokens: agent.max_tokens ?? 1024,
      temperature: Number(agent.temperature ?? 0.7),
      provider: llmProvider,
      anthropicApiKey: resolvedAnthropicKey ?? undefined,
      openaiApiKey: resolvedOpenaiKey ?? undefined,
      geminiApiKey: resolvedGeminiKey ?? undefined,
      openrouterApiKey: resolvedOpenrouterKey ?? undefined,
    }
    try {
      response = await callLLM(llmParams)
    } catch (llmErr) {
      const { type, message } = classifyLLMError(llmErr)
      // Rate limit de TPM costuma liberar em poucos segundos — tenta mais 1x antes de desistir.
      // Foi a causa confirmada da maioria dos "deu uma travada" em produção (rate limit da
      // OpenAI batendo repetidamente no mesmo agente).
      if (type === 'rate_limited') {
        // Rate limit de TPM é POR MODELO (cada modelo tem seu bucket). Em vez de insistir no
        // mesmo modelo congestionado, cai num alternativo com limite próprio. Pro OpenAI,
        // gpt-4o-mini é rápido, barato e quase sempre passa — melhor um recado na hora (tom só
        // um pouco mais simples nessa única msg) do que "deu uma travada". Outros provedores
        // mantêm o retry no mesmo modelo após 3s.
        const fallbackModel =
          llmProvider === 'openai' && !/mini/i.test(String(llmParams.model)) ? 'gpt-4o-mini' : llmParams.model
        const sameModel = fallbackModel === llmParams.model
        console.warn(
          `[process-message] Rate limit no LLM (${llmProvider}), tentando ${sameModel ? 'de novo em 3s' : `no modelo alternativo ${fallbackModel}`}...`
        )
        await new Promise((resolve) => setTimeout(resolve, sameModel ? 3000 : 600))
        try {
          response = await callLLM({ ...llmParams, model: fallbackModel })
        } catch (retryErr) {
          const retryClassified = classifyLLMError(retryErr)
          await logAndSendLLMFailure(retryClassified.type, retryClassified.message)
          return { success: false, skipped: `Erro de LLM (${retryClassified.type}, retry falhou)` }
        }
      } else {
        await logAndSendLLMFailure(type, message)
        return { success: false, skipped: `Erro de LLM (${type})` }
      }
    }

    await recordLLMUsage({
      tenantId,
      aiAgentId: agent.id,
      conversationId,
      provider: llmProvider,
      source: 'message',
      usage: response.usage,
    })

    if (response.stopReason !== 'tool_use') {
      const trimmed = response.text?.trim() ?? ''
      if (trimmed.length > 15 || !imageSent) finalText = trimmed
      break
    }

    const toolResults: LLMContentBlock[] = []
    let shouldBreak = false

    for (const tu of response.toolUses) {
      let result: string
      let escalated = false

      if (tu.name === 'send_product_image') {
        const productId = String(tu.input.product_id ?? '')
        const imageData = await resolveProductImageData(tenantId, productId, parseQuantity(tu.input.quantity))
        if (imageData) {
          // Uma foto por resposta: chamadas extras (reenvio do produto anterior, itens da busca que o
          // cliente não pediu) não substituem a escolhida — só o top da busca mais recente substitui.
          if (galleryMode && deferredImage !== null) {
            // Galeria: cada produto distinto vira mais uma foto (até GALLERY_MAX no total)
            if (
              productId !== deferredImageProductId &&
              !galleryExtras.some((g) => g.productId === productId) &&
              galleryExtras.length < GALLERY_MAX - 1
            ) {
              galleryExtras.push({ productId, data: imageData })
            }
          } else if (shouldReplaceDeferredImage(deferredImage !== null, productId, lastSearchProductsWithImages[0]?.id ?? null)) {
            deferredImage = imageData
            deferredImageProductId = productId
          }
          deferredImageIsExplicit = true
          imageSent = true
          result = 'ok'
          const responseText = response.text?.trim() ?? ''
          if (responseText.length > 5) {
            finalText = responseText
            shouldBreak = true
          }
        } else {
          result = 'Produto não encontrado ou sem imagem cadastrada.'
        }
      } else if (tu.name === 'search_products') {
        let searchInput = tu.input
        let queryCorrected = false
        // Só corrige a query de volta pro contexto anterior quando a mensagem ATUAL do
        // cliente é puramente referencial (sem palavra-chave própria — ex: "tem mais?", "e
        // esse aí?"). Se ela já tem conteúdo descritivo próprio (ex: "tem carro branco?",
        // "quais outros modelos vocês têm?"), é um pedido novo de verdade — não sequestrar
        // pra trás. Sem essa condição, qualquer pergunta nova cujas palavras não apareciam
        // nas últimas mensagens era forçada de volta pro produto antigo (loop de "não temos
        // Fox" repetido pra perguntas sem nenhuma relação com Fox).
        const lastMsgKeywords = extractCustomerKeywords(lastCustomerMsg?.content)
        const lastMsgHasOwnKeywords = lastMsgKeywords.length > 0
        if (recallWindowKeywords.length > 0 && recallWindowLower && !lastMsgHasOwnKeywords) {
          const aiQuery = String(tu.input.query ?? '').toLowerCase()
          const aiQueryWords = aiQuery.split(/\s+/).filter((w) => w.length > 2)
          const aiIntroducedNewWords = aiQueryWords.some((w) => !recallWindowLower.includes(w))
          if (aiIntroducedNewWords) {
            const correctedQuery = recallWindowKeywords.slice(0, 3).join(' ')
            searchInput = { ...tu.input, query: correctedQuery }
            queryCorrected = true
          }
        } else if (lastMsgHasOwnKeywords) {
          // Guarda pra FRENTE: o cliente já deu palavra-chave própria na mensagem atual, mas a
          // IA às vezes fica presa repetindo a busca de um produto antigo (ex: um cliente pediu
          // "Fox" dias atrás, o carro saiu do estoque, e a IA passa a reabrir "Fox" em toda
          // resposta seguinte — mesmo quando o cliente já mudou de assunto pra "quais outras
          // marcas vocês têm?"). Se a query que a IA escolheu não aparece em lugar nenhum da
          // mensagem ATUAL do cliente (nem por substring), ela não veio do que ele disse agora —
          // veio de inércia da conversa. Substitui pelas palavras da mensagem atual.
          const lastMsgLower = (lastCustomerMsg?.content ?? '').toLowerCase()
          const aiQuery = String(tu.input.query ?? '').toLowerCase()
          const aiQueryWords = aiQuery.split(/\s+/).filter((w) => w.length >= 2)
          const aiQueryMatchesCurrentMsg = aiQueryWords.length > 0 && aiQueryWords.some((w) => lastMsgLower.includes(w))
          if (aiQuery && !aiQueryMatchesCurrentMsg) {
            const correctedQuery = lastMsgKeywords.slice(0, 3).join(' ')
            searchInput = { ...tu.input, query: correctedQuery }
            queryCorrected = true
            staleQueryTerm = aiQuery
          }
        }
        if (queryCorrected) {
          // A correção só vale se ela ACHAR um produto de verdade. Se a query corrigida cair na
          // lista aleatória (tier 4), é porque ela virou ruído — tipicamente a mensagem atual do
          // cliente não era um pedido de produto (ex: "de onde vocês são?", "boa tarde"), e o
          // guard-rail sequestrou uma busca que estava certa. Nesse caso, NÃO troca o produto:
          // roda a query original da IA (que costuma estar correta) e descarta a "correção".
          const correctionMeta: { usedFallback?: boolean } = {}
          const correctedResult = await toolSearchProducts(tenantId, searchInput, conversationId, correctionMeta)
          if (!correctionMeta.usedFallback) {
            result = `[SISTEMA: Apresente os produtos abaixo normalmente como resultados disponíveis. NÃO mencione que houve troca de palavras. NÃO escreva "não encontrei" — há produtos no catálogo.]\n\n` + correctedResult
            lastSearchUsedRandomFallback = false
          } else {
            const revertMeta: { usedFallback?: boolean } = {}
            result = await toolSearchProducts(tenantId, tu.input, conversationId, revertMeta)
            lastSearchUsedRandomFallback = !!revertMeta.usedFallback
            queryCorrected = false
            staleQueryTerm = null
          }
        } else {
          const searchMeta: { usedFallback?: boolean } = {}
          result = await toolSearchProducts(tenantId, searchInput, conversationId, searchMeta)
          lastSearchUsedRandomFallback = !!searchMeta.usedFallback
        }
        const imgMatches = [...result.matchAll(/📦 \*([^*]+)\*[\s\S]*?use send_product_image com id: ([a-f0-9-]{36})/g)]
        lastSearchProductsWithImages = imgMatches.map(([, name, id]) => ({ name: name.trim(), id: id.trim() }))

        // ÂNCORA DO ANÚNCIO (primeiro turno) — garantia determinística. O lead que vem de um
        // Click-to-WhatsApp já está falando do carro do anúncio, e muitas vezes pergunta só por uma
        // característica dele ("gostaria de mais informações sobre a cabine simples!"). A IA busca
        // essa característica solta, ela casa na descrição de OUTRO carro (tier 3 do
        // toolSearchProducts bate em description/characteristics) e o cliente recebe a foto do carro
        // errado já na primeira resposta — visto em produção: anúncio da Strada Endurance, cliente
        // perguntou da cabine simples, chegou a foto de um Courier. Se a query da IA não menciona
        // nem o carro anunciado nem o nome de nenhum dos produtos que a busca devolveu (ou seja: o
        // cliente NÃO pediu outro carro, só descreveu algo), refazemos a busca ancorada no carro do
        // anúncio.
        const adFocus = focusProduct
        if (isFirstAiResponse && focusFromAdReferral && adFocus) {
          const q = String(searchInput.query ?? '').toLowerCase()
          const significantTokens = (name: string) => name.toLowerCase().split(/\s+/).filter((w) => w.length > 2)
          const queryMentionsFocus = significantTokens(adFocus.name).some((t) => q.includes(t))
          const resultHasFocus = lastSearchProductsWithImages.some((p) => p.id === adFocus.id)
          const queryMentionsResultName = lastSearchProductsWithImages.some((p) => significantTokens(p.name).some((t) => q.includes(t)))
          if (q && !queryMentionsFocus && !resultHasFocus && !queryMentionsResultName) {
            const anchored = await toolSearchProducts(tenantId, { ...searchInput, query: adFocus.name }, conversationId)
            const anchoredMatches = [...anchored.matchAll(/📦 \*([^*]+)\*[\s\S]*?use send_product_image com id: ([a-f0-9-]{36})/g)]
            const anchoredProducts = anchoredMatches.map(([, name, id]) => ({ name: name.trim(), id: id.trim() }))
            if (anchoredProducts.some((p) => p.id === adFocus.id)) {
              console.log(`[process-message] Busca ancorada no produto do anúncio: query "${q}" → "${adFocus.name}" (conv ${conversationId})`)
              result =
                `[SISTEMA: o cliente veio do anúncio de "${adFocus.name}" e está perguntando sobre ESTE veículo (a mensagem dele descreve uma característica dele, não outro carro). Apresente somente este produto e responda ao que ele perguntou sobre ele. NÃO ofereça outro veículo.]\n\n` +
                anchored
              lastSearchProductsWithImages = anchoredProducts
              lastSearchUsedRandomFallback = false
            }
          }
        }
      } else if (tu.name === 'escalate_to_human' && qualifyOverride) {
        // Agente só de qualificação: o dono pediu resposta fixa nesta situação (frete, ou cliente
        // no grupo que ainda não recebeu o pedido de fotos) — não encaminha agora.
        console.log(`[process-message] Qualificação: escalada segurada, resposta fixa no lugar (conv ${conversationId})`)
        result = 'ok'
        finalText = qualifyOverride
        shouldBreak = true
      } else {
        const toolResult = await executeTool(ctx, tu.name, tu.input)
        result = toolResult.result
        escalated = toolResult.escalated
      }

      allToolCalls.push({ name: tu.name, input: tu.input, result })
      toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: result })

      if (escalated) {
        wasEscalated = true
        finalText = result
      }
    }

    if (wasEscalated || shouldBreak) break

    loopMessages.push({ role: 'assistant', content: response.content })
    loopMessages.push({ role: 'user', content: toolResults })
  }

  // Reincidência determinística: o guard-rail "pra frente" (acima) já detectou que a IA tentou
  // buscar de novo um termo antigo sem relação com a mensagem atual (ex: "Fox", que ela mesma já
  // tinha dito antes que não tem em estoque) e corrigiu a busca — mas em produção o texto final
  // da IA às vezes CONTINUA mencionando esse termo antigo mesmo depois de corrigido e instruído a
  // apresentar os resultados reais (visto mais de uma vez: ela ignora tanto os resultados quanto
  // a instrução [SISTEMA]). Nesse ponto o problema não é mais a busca, é o texto do LLM — descarta
  // e monta uma resposta determinística com o primeiro resultado real que a busca encontrou.
  if (!isServiceBusiness && staleQueryTerm && finalText && finalText.toLowerCase().includes(staleQueryTerm) && lastSearchProductsWithImages.length > 0) {
    // Nunca reoferece um produto que o cliente já recusou explicitamente — só o próximo da lista
    // que ainda não foi rejeitado. Se todos já foram recusados, admite e pergunta a preferência
    // dele em vez de insistir de novo na mesma foto (ver extractRejectedProductIds).
    const candidate = lastSearchProductsWithImages.find((p) => !rejectedProductIds.has(p.id)) ?? null
    finalText = candidate
      ? `Não temos essa opção específica no momento, mas dá uma olhada nessa aqui: *${candidate.name}* 👇`
      : 'Não temos exatamente essa opção, e as alternativas que eu tinha eu já te mostrei. Tem outro modelo, ano, faixa de preço ou cor que você aceitaria? Já procuro algo mais parecido pra você.'
  }

  // Alucinação SEM tool call nenhuma: às vezes a IA nem chega a chamar search_products — só
  // escreve "não temos o X" puxando de memória um produto que ela mesma já declarou indisponível
  // em turnos anteriores, mesmo pra pedidos novos e genéricos (ex: "Olá, eu queria ver um carro
  // pra comprar"). O guard-rail acima só age quando a IA CHAMA search_products com query errada —
  // aqui ela não chamou nenhuma tool, então não há query pra corrigir. O próprio prompt já proíbe
  // isso ("NUNCA DIGA não temos — search_products SEMPRE retorna produtos reais"), então se o
  // texto alega indisponibilidade sem nenhuma tool chamada neste turno, força uma busca de
  // verdade (com as palavras da mensagem atual, ou busca geral se ela não tiver nenhuma — ex:
  // "quero" sozinho) e monta a resposta a partir do resultado real.
  // Segurança determinística: a IA PROMETEU passar o cliente pra equipe ("vou te encaminhar", "já te
  // chamam") mas não chamou escalate_to_human — o cliente ficaria esperando alguém que nunca foi
  // acionado. Faz a escalada de verdade e usa o texto natural de handoff no lugar da promessa.
  // Não dispara em pergunta/oferta ("posso te encaminhar?"), no modo autônomo (sem vendedor) nem
  // quando a escalada já aconteceu neste turno.
  // Agente só de qualificação com resposta fixa pra esta situação: a promessa de encaminhar vira
  // a resposta fixa (ex: frete), em vez de escalar.
  if (qualifyOverride && !wasEscalated && finalText && HANDOFF_PROMISE_RE.test(finalText)) {
    finalText = qualifyOverride
  }
  if (
    agent.can_escalate &&
    !conv.autonomous_mode &&
    !wasEscalated &&
    finalText &&
    !finalText.trim().endsWith('?') &&
    !allToolCalls.some((c) => c.name === 'escalate_to_human') &&
    HANDOFF_PROMISE_RE.test(finalText)
  ) {
    const customerText = (lastCustomerMsg?.content ?? '').slice(0, 300)
    const forcedInput = {
      reason: 'Cliente pediu pra falar com a equipe de vendas / fechar pedido (escalada automática: a IA prometeu encaminhar sem chamar a ferramenta).',
      summary: `Última mensagem do cliente: "${customerText}"`,
      priority: 'normal',
    }
    const forced = await toolEscalateToHuman(tenantId, conversationId, forcedInput)
    allToolCalls.push({ name: 'escalate_to_human', input: forcedInput, result: forced.result })
    if (forced.escalated) wasEscalated = true
    finalText = forced.result
    await recordQualityFlag(tenantId, conversationId, 'escalation_stale', 'IA prometeu encaminhar sem chamar a ferramenta')
  }

  // Modo SDR — garantia determinística: o prompt manda chamar escalate_to_human quando o cliente
  // demonstra intenção de compra, mas modelos menores (ex: gpt-4o-mini) ignoram e seguem
  // vendendo sozinhos. Se estamos em SDR (há vendedor disponível) e a mensagem do cliente pede
  // pra comprar/fechar/pagar/falar com vendedor, passa pro vendedor de verdade.
  // Agente configurado só pra qualificar (sdr_instructions.qualify_only): o roteiro do próprio
  // agente decide quando passar pro vendedor, então a regra automática de intenção de compra
  // (que escalaria antes de qualificar) fica desligada.
  if (
    isSdrMode &&
    agent.sdr_instructions?.qualify_only !== true &&
    agent.can_escalate &&
    !conv.autonomous_mode &&
    !wasEscalated &&
    !allToolCalls.some((c) => c.name === 'escalate_to_human') &&
    SDR_BUY_INTENT_RE.test(lastCustomerMsg?.content ?? '')
  ) {
    const customerText = (lastCustomerMsg?.content ?? '').slice(0, 300)
    const forcedInput = {
      reason: 'Cliente demonstrou intenção de compra / pediu vendedor (escalada automática do modo SDR).',
      summary: `Última mensagem do cliente: "${customerText}"${finalText ? ` | Resposta da IA: "${finalText.slice(0, 200)}"` : ''}`,
      priority: 'high',
    }
    const forced = await toolEscalateToHuman(tenantId, conversationId, forcedInput)
    allToolCalls.push({ name: 'escalate_to_human', input: forcedInput, result: forced.result })
    if (forced.escalated) wasEscalated = true
    finalText = forced.result
    await recordQualityFlag(tenantId, conversationId, 'sdr_escalation_forced', customerText.slice(0, 150))
  }

  // Agente só de qualificação: cliente fora do grupo recebe o convite junto do encaminhamento
  // (qualquer caminho de escalada). Quem já está no grupo nunca recebe — a decisão vem do
  // histórico; o "SEM_GRUPO" da IA só vale quando o cliente ainda não respondeu sobre o grupo.
  const groupInvite = sdrText('not_in_group_message')
  if (wasEscalated && groupInfo && groupInvite && finalText && !finalText.includes(groupInvite)) {
    const escalation = [...allToolCalls].reverse().find((c) => c.name === 'escalate_to_human')
    if (shouldSendGroupInvite(groupInfo, String(escalation?.input.reason ?? ''))) {
      finalText = `${groupInvite}\n\n${finalText}`
    }
  }

  if (!isServiceBusiness && !wasEscalated && finalText && allToolCalls.length === 0 && agent.can_search_products && /n[ãa]o temos\b/i.test(finalText)) {
    const currentKeywords = extractCustomerKeywords(lastCustomerMsg?.content)
    const forcedQuery = currentKeywords.slice(0, 3).join(' ')
    const forcedMeta: { usedFallback?: boolean } = {}
    const forcedResult = await toolSearchProducts(tenantId, { query: forcedQuery }, conversationId, forcedMeta)
    const imgMatches = [...forcedResult.matchAll(/📦 \*([^*]+)\*[\s\S]*?use send_product_image com id: ([a-f0-9-]{36})/g)]
    const forced = imgMatches.map(([, name, id]) => ({ name: name.trim(), id: id.trim() }))
    allToolCalls.push({ name: 'search_products', input: { query: forcedQuery }, result: forcedResult })
    const forcedCandidate = forced.find((p) => !rejectedProductIds.has(p.id)) ?? null
    if (forcedCandidate && !forcedMeta.usedFallback) {
      lastSearchProductsWithImages = forced
      finalText = `Deixa eu te mostrar uma opção: *${forcedCandidate.name}* 👇`
    } else if (forced.length > 0) {
      // A busca real achou produtos, mas ou caiu no tier aleatório (nada bate de verdade com o
      // pedido) ou o único candidato já foi recusado antes — não finge que é o que o cliente
      // pediu: admite e pergunta a preferência antes de sugerir qualquer coisa (reclamação real
      // HotCar: Corolla 2016 pedido, IA insistindo no mesmo Corolla 2024 já recusado 3x).
      lastSearchProductsWithImages = []
      finalText = 'Não temos essa opção específica agora. Tem outro modelo, ano, faixa de preço ou cor que você aceitaria? Já busco algo mais parecido pra você.'
    }
  }

  // Segurança determinística pro fluxo "sem essa opção específica": se a IA buscou de verdade
  // (allToolCalls não vazio, então não é o caso de alucinação sem busca tratado acima) e disse
  // que não tem, mas não perguntou a preferência do cliente, completa com a pergunta — sem isso
  // a conversa morre num "não temos" seco, sem abrir caminho pra vender outra coisa. Exclui menções
  // a horário/agenda pra não confundir com "não temos horário disponível" (agendamento).
  if (
    !isServiceBusiness &&
    !wasEscalated &&
    finalText &&
    allToolCalls.length > 0 &&
    agent.can_search_products &&
    /n[ãa]o temos\b/i.test(finalText) &&
    !/hor[áa]rio|agenda|disponibilidade/i.test(finalText) &&
    !finalText.trim().endsWith('?')
  ) {
    finalText = `${finalText.trim()} Tem outra preferência (outro modelo/tipo, faixa de preço, cor) que eu possa usar pra te mostrar algo parecido?`
  }

  // Auto-imagem: fallback quando o LLM não chamou send_product_image. Só dispara quando dá pra
  // ter CERTEZA de qual produto — senão manda a foto do carro errado. Reclamação real da HotCar:
  // cliente pediu um carro, a busca não casou com nada (caiu no tier aleatório), a IA escreveu
  // um texto sobre outro modelo, e o fallback antigo mandava a foto de um carro qualquer só
  // porque era o único resultado. Regras: (1) nunca disparar em cima de busca do tier aleatório;
  // (2) só disparar se EXATAMENTE UM produto da busca for citado de forma inequívoca no texto.
  if (
    !isServiceBusiness &&
    !deferredImage &&
    finalText &&
    lastSearchProductsWithImages.length > 0 &&
    !lastSearchUsedRandomFallback
  ) {
    const finalTextLower = finalText.toLowerCase()

    // Tokens que NÃO identificam um carro (marca, categoria, câmbio, genéricos) — "kia",
    // "sedan", "flex", "manual" batem em qualquer texto. Só tokens distintivos do modelo
    // ("sportage", "ecosport", "corolla") contam pra casar o produto.
    const GENERIC_NAME_TOKENS = new Set([
      'kia', 'ford', 'fiat', 'volkswagen', 'chevrolet', 'hyundai', 'honda', 'toyota', 'renault',
      'peugeot', 'citroen', 'citroën', 'nissan', 'jeep', 'mitsubishi', 'bmw', 'audi', 'mercedes',
      'caoa', 'chery', 'dodge', 'land', 'rover', 'volvo', 'kombi',
      'motors', 'automatico', 'automático', 'manual', 'flex', 'gasolina', 'diesel', 'turbo',
      'sedan', 'hatch', 'hatchback', 'suv', 'picape', 'pickup', 'completo', 'unico', 'único', 'dono',
    ])
    const distinctiveTokens = (name: string) =>
      name
        .toLowerCase()
        .split(/[\s/\-,]+/)
        .filter((w) => w.length > 3 && /[a-zà-ÿ]/.test(w) && !GENERIC_NAME_TOKENS.has(w))

    const candidates = lastSearchProductsWithImages.filter(({ name, id }) => {
      if (rejectedProductIds.has(id)) return false
      const toks = distinctiveTokens(name)
      if (toks.length === 0) return false
      const hits = toks.filter((t) => finalTextLower.includes(t)).length
      return hits >= Math.min(2, toks.length)
    })

    if (galleryMode && candidates.length >= 1) {
      // Galeria: manda a foto de todos os produtos citados (a ambiguidade só importa com foto única)
      for (const cand of candidates.slice(0, GALLERY_MAX)) {
        const imageData = await resolveProductImageData(tenantId, cand.id)
        if (!imageData) continue
        if (!deferredImage) {
          deferredImage = imageData
          deferredImageProductId = cand.id
        } else {
          galleryExtras.push({ productId: cand.id, data: imageData })
        }
      }
    } else if (candidates.length === 1) {
      const imageData = await resolveProductImageData(tenantId, candidates[0].id)
      if (imageData) {
        deferredImage = imageData
        deferredImageProductId = candidates[0].id
      }
    } else if (candidates.length > 1) {
      console.log(
        `[process-message] Auto-imagem abortada — texto cita ${candidates.length} produtos da busca, ambíguo (conv ${conversationId})`
      )
    }
  }

  // Rede de segurança: o LLM às vezes tenta "embutir" a imagem como texto markdown
  // (ex: "![Nome](url)"), mesmo com a regra de prompt proibindo isso — nunca deixa de
  // ser texto quebrado no WhatsApp, então removemos aqui antes de enviar.
  if (finalText) {
    finalText = stripImagePlaceholders(finalText.replace(/!\[[^\]]*\]\([^)]*\)/g, '').trim())
  }

  // Rede de segurança: o marcador interno "[tem imagem — use send_product_image com
  // id: ...]" (injetado no resultado de search_products pra instruir o LLM a chamar a
  // ferramenta) já vazou pro texto final em produção pelo menos uma vez — o LLM copiou
  // o marcador em vez de só chamar a tool. Nunca deve chegar ao cliente.
  if (finalText) {
    const beforeCleanup = finalText
    finalText = finalText.replace(/🖼️?\s*\[tem imagem[^\]]*\]/gi, '').trim()
    if (beforeCleanup !== finalText) {
      // Marcador vazou — registrar flag de qualidade (WORKSTREAM B)
      await recordQualityFlag(tenantId, conversationId, 'leaked_marker')
    }
  }

  // Rede de segurança: o marcador "[Imagem enviada]: <legenda>" que usamos internamente pra
  // representar mensagens de imagem passadas no histórico que a IA recebe como contexto (ver
  // normalização de llmMessages acima) já vazou de volta na resposta nova em produção — o LLM
  // copia o marcador (com nome/preço do card antigo) em vez de só usá-lo como contexto. Isso
  // duplica nome/preço/ficha quando a foto atual é anexada com o card determinístico logo
  // abaixo. Nunca deve chegar ao cliente — cortamos do marcador até o fim, já que não há texto
  // legítimo depois de um vazamento desses.
  if (finalText) {
    const beforeImgHistoryCleanup = finalText
    finalText = finalText.replace(/\[Imagem enviada\][\s\S]*/gi, '').trim()
    if (beforeImgHistoryCleanup !== finalText) {
      await recordQualityFlag(tenantId, conversationId, 'leaked_marker')
    }
  }

  // Filtro anti-clichê: corta o rodapé de fechamento robótico ("estou à disposição", "é só me
  // avisar", "se precisar de mais informações...") que o modelo cola no fim de quase toda
  // resposta mesmo o prompt proibindo. Determinístico — não depende do modelo obedecer.
  if (finalText) {
    finalText = stripRoboticClosers(finalText)
  }

  // Resposta que era 100% clichê de fechamento: stripRoboticClosers preserva o texto (nunca
  // devolve vazio), então ela chegaria inteira ao cliente — uma mensagem que não informa nada e
  // só denuncia robô. Melhor não responder. Exceções: primeira resposta da conversa, escalação,
  // ou quando há foto pra enviar (a legenda precisa de texto).
  if (finalText && !isFirstAiResponse && !wasEscalated && !deferredImage && isAllRoboticClosers(finalText)) {
    console.log(`[process-message] Resposta 100% clichê de fechamento suprimida (conv ${conversationId}): "${finalText.slice(0, 120)}"`)
    finalText = ''
  }

  // Formulário de avaliação de troca despejado em checkboxes — corta e repõe um pedido natural.
  if (finalText) {
    const beforeChecklist = finalText
    finalText = stripChecklistDump(finalText)
    if (finalText !== beforeChecklist) {
      console.log(`[process-message] Checklist de troca removido da resposta (conv ${conversationId})`)
      if (finalText.replace(/[^\p{L}\p{N}]/gu, '').length < 20) {
        finalText = 'Boa! Me conta o modelo, o ano e a quilometragem dele — e se puder mandar umas fotos, já consigo adiantar a avaliação 🙂'
      }
    }
  }

  // SAUDAÇÃO — garantia determinística (não confiar só no LLM/prompt): mesmo com a regra
  // "SAUDAÇÃO SE RESPONDE COM SAUDAÇÃO" no prompt, o modelo às vezes reabre um produto antigo
  // (às vezes até indisponível) numa resposta a um simples "boa noite", quando o histórico da
  // conversa está muito carregado desse produto — visto em produção mais de uma vez mesmo após
  // reforçar o prompt. Quando a mensagem do cliente é saudação pura, ignoramos o texto do LLM
  // e respondemos com uma saudação curta e variada — nunca há motivo pra mencionar produto.
  // (Agente só de qualificação não retoma produto antigo: o roteiro dele é que conduz a conversa.)
  if (isPureGreeting(lastCustomerMsg?.content) && !isFirstAiResponse && finalText && !wasEscalated && agent.sdr_instructions?.qualify_only !== true) {
    if (focusProduct) {
      // Com produto em foco, a saudação genérica ("fala aí o que você precisa") joga fora o
      // contexto e obriga o cliente a repetir tudo — ele acabou de voltar justamente por causa
      // desse carro. Retoma citando o produto, sem re-mandar foto nem re-descrever a ficha.
      const resumeReplies = [
        `Oi! Tudo bem? Você tava vendo o ${focusProduct.name} — quer seguir com ele?`,
        `Opa! Tudo certo? Ficou alguma dúvida sobre o ${focusProduct.name}?`,
        `Oi! Você tinha olhado o ${focusProduct.name} — ainda tem interesse nele ou quer ver outra opção?`,
      ]
      finalText = resumeReplies[Math.floor(Math.random() * resumeReplies.length)]
    } else {
      const greetingReplies = ['Oi! Me conta o que você tá procurando 🙂', 'Opa, tudo certo? Fala aí o que você precisa', 'Olá! Manda ver, o que você tá buscando?', 'Opa! Pode falar, no que posso dar uma força?']
      finalText = greetingReplies[Math.floor(Math.random() * greetingReplies.length)]
    }
    deferredImage = null
  }

  // CONFIRMAÇÃO/ENCERRAMENTO ("ok", "blz", "valeu", "tá bom", "👍") — garantia determinística.
  // Quando o cliente só concorda ou encerra e NÃO havia pergunta nossa pendente, não existe nada
  // pra responder: qualquer texto novo vira pergunta genérica sem sentido ("Oi, tudo bem? Conta
  // pra mim o que rolou") ou rodapé robótico ("se precisar, é só me avisar") — as duas coisas
  // chegaram ao cliente em produção e geraram reclamação. Um vendedor de verdade não responde
  // "ok" com nada. Se a nossa última mensagem TINHA pergunta, o "ok"/"sim" é a resposta dela —
  // aí o texto do LLM é legítimo e passa direto.
  const customerAck = !isPureGreeting(lastCustomerMsg?.content) && isAcknowledgment(lastCustomerMsg?.content)
  const lastOurMsgBeforeReply = [...history].reverse().find((m) => m.sender_type === 'ai' || m.sender_type === 'human')
  const weAskedSomething = (lastOurMsgBeforeReply?.content ?? '').includes('?')
  if (customerAck && !isFirstAiResponse && finalText && !wasEscalated && !weAskedSomething) {
    console.log(`[process-message] Ack do cliente ("${lastCustomerMsg?.content}") sem pergunta pendente — resposta suprimida (conv ${conversationId})`)
    finalText = ''
    deferredImage = null
    deferredImageProductId = null
  }

  // Cliente encerrando o papo: concordância seca sem pergunta nossa pendente, OU despedida/
  // adiamento explícito ("vou aguardar", "depois te chamo"). Não é gatilho de follow-up — e
  // cancela os follow-ups pendentes que já existirem. Reclamação real da HotCar: cliente disse
  // "vou aguardar, agradeço" e a IA seguiu mandando follow-up dias seguidos.
  const customerEndedConversation =
    !isFirstAiResponse &&
    !wasEscalated &&
    ((customerAck && !weAskedSomething) || isConversationClosing(lastCustomerMsg?.content))

  if (customerEndedConversation) {
    try {
      const cancelled = await pool.query(
        `update follow_ups set status = 'cancelled' where conversation_id = $1 and status = 'pending'`,
        [conversationId]
      )
      if ((cancelled.rowCount ?? 0) > 0) {
        console.log(
          `[process-message] Cliente encerrou a conversa ("${lastCustomerMsg?.content?.slice(0, 40)}") — ${cancelled.rowCount} follow-up(s) pendente(s) cancelado(s) (conv ${conversationId})`
        )
      }
    } catch (fuErr) {
      console.error('[process-message] Erro ao cancelar follow-ups no encerramento da conversa:', fuErr)
    }
  }

  // "Mais fotos" — resposta enxuta como humano. Quando o cliente só pede mais fotos de um
  // produto que já está em foco/sendo mostrado, um vendedor real não re-descreve o carro
  // inteiro: manda as fotos com uma linha curta. O texto verboso do LLM nesse caso denuncia
  // que é um bot. Não encurtamos se o cliente também perguntou preço/algo a mais na mesma
  // mensagem (aí a resposta completa é necessária).
  const moreImagesIntent = agent.can_send_images && isMoreImagesIntent(lastCustomerMsg?.content)
  const customerMsgLower = (lastCustomerMsg?.content ?? '').toLowerCase()
  const askedSomethingElse = /(pre[çc]o|valor|quanto|custa|financ|parcel|entrada|troca|\bkm\b|\bano\b|\bcor\b|c[âa]mbio|agenda|visita|test)/.test(customerMsgLower)
  const pureMoreImages = moreImagesIntent && !askedSomethingElse && (focusProduct !== null || deferredImage !== null)
  if (pureMoreImages && finalText) {
    const shortReplies = ['Claro! 👇', 'Olha só 👇', 'Tem sim, dá uma olhada 👇', 'Beleza, olha aí 👇', 'Manda ver 👇']
    finalText = shortReplies[Math.floor(Math.random() * shortReplies.length)]
  }

  // Descarta um deferredImage "adivinhado" (só veio do fallback de auto-imagem, casando por
  // coincidência algum nome de produto no texto gerado — não de uma chamada explícita de
  // send_product_image) quando o cliente pediu mais fotos de um produto que JÁ estava em foco
  // antes deste turno. Visto em produção: cliente pede "mais fotos dele" (referindo-se ao carro
  // já mostrado), a IA chama search_products com a própria frase dele em vez de reconhecer o
  // foco, cai no fallback de listar tudo, e o texto gerado por coincidência bate o nome de OUTRO
  // carro da lista — mandando a foto principal errada antes das fotos certas do bloco abaixo.
  if (moreImagesIntent && !deferredImageIsExplicit && focusProduct !== null && deferredImage) {
    deferredImage = null
    deferredImageProductId = null
  }

  // Modo galeria: fotos primeiro (cada uma com a legenda do produto), depois só a pergunta de
  // quantidade — sem a lista de produtos em texto. O preço sai quando o cliente informar a quantidade.
  if (galleryMode && deferredImage && galleryExtras.length > 0 && !wasEscalated) {
    const galeria = [deferredImage, ...galleryExtras.map((g) => g.data)]
    deferredImage = null
    deferredImageProductId = null
    finalText = finalText ? galleryClosingText(stripImagePlaceholders(finalText)) : galleryClosingText('1. **x**\n2. **y**')
    try {
      const evo = await getEvolutionClient(tenantId, ENCRYPTION_KEY)
      for (let i = 0; i < galeria.length; i++) {
        const img = galeria[i]
        if (i > 0) await humanDelay(1500)
        await evo.sendMedia(contactNumber, img.imageUrl, img.caption)
        const saved = await pool.query<{ id: string; created_at: Date }>(
          `insert into messages (tenant_id, conversation_id, contact_id, sender_type, content, content_type, media_url)
           values ($1, $2, $3, 'ai', $4, 'image', $5) returning id, created_at`,
          [tenantId, conversationId, contactId, img.caption, img.imageUrl]
        )
        const row = saved.rows[0]
        if (row) {
          await triggerEvent(conversationChannel(conversationId), 'message:new', {
            id: row.id,
            sender_type: 'ai',
            content: img.caption,
            content_type: 'image',
            media_url: img.imageUrl,
            created_at: row.created_at.toISOString(),
            contact_id: contactId,
          })
        }
      }
      await humanDelay(1500)
    } catch (err) {
      console.error('[process-message] Erro ao enviar galeria de fotos:', err)
    }
  }

  if (deferredImage && finalText) {
    const cleaned = finalText
      .replace(/[^\n]*[Vv]ou (te )?(enviar|mandar|compartilhar)[^\n]*(imagem|foto)[^\n]*(\n|$)/gi, '')
      .trim()
    if (cleaned.length > 10) finalText = cleaned
  }

  // O card da foto (abaixo) já vai trazer nome + preço + ficha ▪️ montados pelo sistema — se a
  // IA também escreveu a ficha em prosa/lista (ignorando a regra do prompt de só destacar
  // benefício em 1-2 frases), corta essa parte redundante antes de anexar o card.
  if (deferredImage && finalText) {
    const beforeSpecCleanup = finalText
    finalText = stripRedundantSpecProse(finalText)
    if (beforeSpecCleanup !== finalText) {
      await recordQualityFlag(tenantId, conversationId, 'redundant_spec_prose')
    }
  }

  // Detecção: IA prometeu enviar foto mas não chamou send_product_image (WORKSTREAM B)
  if (!deferredImage && finalText && agent.can_send_images) {
    const hasImagePromise = /[Vv]ou (te )?(enviar|mandar|compartilhar|envio|mando|compartilho)[^\n]*(imagem|foto)[^\n]*\n*$/i.test(finalText)
    if (hasImagePromise) {
      // A IA prometeu enviar foto mas não há deferredImage (não chamou tool)
      await recordQualityFlag(tenantId, conversationId, 'promised_image_no_tool', finalText.slice(-150))
    }
  }

  // UMA mensagem só (foto + legenda) em vez de duas (texto solto + card da foto): é o
  // comportamento natural de um vendedor no WhatsApp — manda a foto do carro já com a mensagem
  // escrita junto. Não junta no modo áudio (não dá pra legendar áudio) nem se a legenda ficaria
  // longa demais pro WhatsApp. A ficha do veículo (linhas ▪️) do card é anexada ao texto da IA.
  const useAudio = !wasEscalated && clientSentAudio && agent.audio_response_enabled && agent.voice_id && !!tenantElevenlabsKey
  const specLines = deferredImage
    ? deferredImage.caption.split('\n').filter((l) => l.trim().startsWith('▪️') || l.trim().startsWith('💰'))
    : []
  const mergedCaption =
    deferredImage && finalText ? (specLines.length > 0 ? `${finalText}\n\n${specLines.join('\n')}` : finalText) : ''
  const willMerge = !!deferredImage && !!finalText && !useAudio && mergedCaption.length <= 900

  if (willMerge && deferredImage) {
    try {
      const evo = await getEvolutionClient(tenantId, ENCRYPTION_KEY)
      const composingMs = Math.min(6000, Math.max(1200, mergedCaption.length * 20 + Math.floor(Math.random() * 600)))
      await evo.sendPresence(contactNumber, 'composing', composingMs)
      await humanDelay(composingMs + 200)
      await evo.sendMedia(contactNumber, deferredImage.imageUrl, mergedCaption)
    } catch (sendErr) {
      console.error('[process-message] Erro ao enviar foto+legenda (mensagem única):', sendErr)
    }
    const savedImgMsg = await pool.query<{ id: string; created_at: Date }>(
      `insert into messages (tenant_id, conversation_id, contact_id, sender_type, content, content_type, media_url, ai_tool_calls)
       values ($1, $2, $3, 'ai', $4, 'image', $5, $6) returning id, created_at`,
      [tenantId, conversationId, contactId, mergedCaption, deferredImage.imageUrl, allToolCalls.length > 0 ? JSON.stringify(allToolCalls) : null]
    )
    const imgMsgRow = savedImgMsg.rows[0]
    if (imgMsgRow) {
      await triggerEvent(conversationChannel(conversationId), 'message:new', {
        id: imgMsgRow.id,
        sender_type: 'ai',
        content: mergedCaption,
        content_type: 'image',
        media_url: deferredImage.imageUrl,
        created_at: imgMsgRow.created_at.toISOString(),
        contact_id: contactId,
      })
    }
    deferredImage = null // já enviada junto com o texto — não cair no bloco de imagem separada
  }

  // Salva e envia resposta da IA (texto/áudio) — só quando NÃO foi juntada com a foto acima
  if (finalText && !willMerge) {
    let sentContentType: 'text' | 'audio' = 'text'

    if (useAudio && agent.voice_id && tenantElevenlabsKey) {
      try {
        const audioBytes = await textToSpeech(finalText, agent.voice_id, tenantElevenlabsKey)
        const audioBase64 = audioToBase64(audioBytes)
        const evo = await getEvolutionClient(tenantId, ENCRYPTION_KEY)
        evo.sendPresence(contactNumber, 'recording', 2000).catch(() => {})
        await evo.sendAudio(contactNumber, audioBase64)
        sentContentType = 'audio'
      } catch (audioErr) {
        console.error('[process-message] Erro ao gerar/enviar áudio TTS, fallback para texto:', audioErr)
        try {
          const evo = await getEvolutionClient(tenantId, ENCRYPTION_KEY)
          await evo.sendText(contactNumber, finalText)
        } catch (sendErr) {
          console.error('[process-message] Erro ao enviar texto (fallback):', sendErr)
        }
      }
    } else {
      try {
        const evo = await getEvolutionClient(tenantId, ENCRYPTION_KEY)
        const parts = splitMessage(finalText)
        for (const part of parts) {
          // Simula ritmo humano de digitação: mais tempo por mensagem mais
          // longa, com uma variação aleatória pra não parecer um cálculo
          // determinístico (bots respondem sempre no mesmo ritmo exato).
          const jitter = Math.floor(Math.random() * 700)
          const composingMs = Math.min(6000, Math.max(1000, part.length * 25 + jitter))
          await evo.sendPresence(contactNumber, 'composing', composingMs)
          await humanDelay(composingMs + 200)
          await evo.sendText(contactNumber, part)
        }
      } catch (sendErr) {
        console.error('[process-message] Erro ao enviar via Evolution:', sendErr)
      }
    }

    const savedAiMsg = await pool.query<{ id: string; created_at: Date }>(
      `insert into messages (tenant_id, conversation_id, contact_id, sender_type, content, content_type, ai_tool_calls, media_url)
       values ($1, $2, $3, 'ai', $4, $5, $6, $7) returning id, created_at`,
      [tenantId, conversationId, contactId, finalText, sentContentType, allToolCalls.length > 0 ? JSON.stringify(allToolCalls) : null, sentContentType === 'audio' ? getSandbox()?.audioUrl ?? null : null]
    )
    const aiMsgRow = savedAiMsg.rows[0]
    if (aiMsgRow) {
      await triggerEvent(conversationChannel(conversationId), 'message:new', {
        id: aiMsgRow.id,
        sender_type: 'ai',
        content: finalText,
        content_type: sentContentType,
        media_url: null,
        created_at: aiMsgRow.created_at.toISOString(),
        contact_id: contactId,
      })
    }
  }

  // Envia imagem diferida após a resposta principal
  if (deferredImage) {
    try {
      await humanDelay(4000)
      const evo = await getEvolutionClient(tenantId, ENCRYPTION_KEY)
      await evo.sendMedia(contactNumber, deferredImage.imageUrl, deferredImage.caption)
      const savedImgMsg = await pool.query<{ id: string; created_at: Date }>(
        `insert into messages (tenant_id, conversation_id, contact_id, sender_type, content, content_type, media_url)
         values ($1, $2, $3, 'ai', $4, 'image', $5) returning id, created_at`,
        [tenantId, conversationId, contactId, deferredImage.caption, deferredImage.imageUrl]
      )
      const imgMsgRow = savedImgMsg.rows[0]
      if (imgMsgRow) {
        await triggerEvent(conversationChannel(conversationId), 'message:new', {
          id: imgMsgRow.id,
          sender_type: 'ai',
          content: deferredImage.caption,
          content_type: 'image',
          media_url: deferredImage.imageUrl,
          created_at: imgMsgRow.created_at.toISOString(),
          contact_id: contactId,
        })
      }
    } catch (err) {
      console.error('[process-message] Erro ao enviar imagem diferida:', err)
    }
  }

  // "Mais fotos" — garantia determinística (não confiar só no LLM).
  // Cliente vindo de anúncio quase sempre pede "mais fotos do X" logo de cara, e o modelo
  // erra com frequência: manda só a foto de destaque (send_product_image) e esquece de
  // chamar send_more_product_images. Aqui, se a mensagem do cliente pede claramente mais
  // fotos/imagens e sabemos qual é o produto em foco (o que teve a foto principal enviada
  // agora, ou o último produto mostrado na conversa), forçamos o envio das demais fotos.
  if (agent.can_send_images) {
    const alreadySentMore = allToolCalls.some((c) => c.name === 'send_more_product_images')
    // Prioridade: (1) send_product_image explícito ESTE turno — o cliente pode ter pedido foto
    // de um produto novo e mais fotos dele na mesma mensagem; (2) o produto que já estava em
    // foco ANTES deste turno; (3) por último, um deferredImage que só veio do fallback de
    // auto-imagem (heurística de nome batendo no texto da IA) — não confiável o suficiente pra
    // sobrepor o foco real. Sem essa ordem, um "me manda mais fotos dele" (referindo-se ao
    // produto já mostrado) podia ser respondido com fotos de OUTRO carro: a IA às vezes chama
    // search_products com a própria frase do cliente como query em vez de reconhecer "dele" e
    // usar o foco — cai no fallback de listar tudo, o auto-imagem casa por acaso com algum nome
    // do texto gerado, e esse produto errado teria prioridade sobre o foco real sem este ajuste.
    const moreImagesProductId = (deferredImageIsExplicit ? deferredImageProductId : null) ?? focusProduct?.id ?? deferredImageProductId ?? null

    if (moreImagesIntent && !alreadySentMore && moreImagesProductId) {
      try {
        // Se a foto de destaque foi enviada agora, ela já saiu acima (delay de 4s) —
        // um respiro curto pra as fotos adicionais não colidirem com ela.
        if (deferredImage) await humanDelay(1500)
        await executeTool(ctx, 'send_more_product_images', { product_id: moreImagesProductId })
      } catch (err) {
        console.error('[process-message] Erro no envio determinístico de mais fotos:', err)
      }
    }
  }

  // Auto follow-up — não rearma quando o cliente encerrou o papo (despedida/adiamento explícito
  // ou "ok/valeu" sem pergunta nossa pendente); esses follow-ups pendentes já foram cancelados
  // acima.
  const aiScheduledFollowUp = allToolCalls.some((c) => c.name === 'schedule_follow_up')
  if (!isSandbox() && agentFollowUpEnabled && !wasEscalated && finalText && !aiScheduledFollowUp && !customerEndedConversation) {
    try {
      const countRes = await pool.query<{ count: string }>(
        `select count(*) from follow_ups where conversation_id = $1 and status not in ('cancelled','max_reached')`,
        [conversationId]
      )
      const attemptNumber = Number(countRes.rows[0]?.count ?? 0) + 1
      if (attemptNumber <= agentFollowUpMaxAttempts) {
        const scheduledAt = new Date(Date.now() + agentFollowUpDelayHours * 60 * 60 * 1000)
        const existingRes = await pool.query<{ id: string }>(
          `select id from follow_ups where conversation_id = $1 and status = 'pending' limit 1`,
          [conversationId]
        )
        // Contexto com o produto em foco: sem ele o follow-up sai genérico ("ainda tem interesse
        // em nossos carros?") três dias seguidos, o que o cliente lê como spam. Com o nome do
        // carro a mensagem tem motivo pra existir.
        const followUpContext = focusProduct
          ? `Cliente estava vendo "${focusProduct.name}" e parou de responder`
          : 'Follow-up automático — sem resposta do cliente'
        if (existingRes.rows[0]) {
          await pool.query(`update follow_ups set scheduled_at = $1, context = $2 where id = $3`, [scheduledAt.toISOString(), followUpContext, existingRes.rows[0].id])
        } else {
          await pool.query(
            `insert into follow_ups (tenant_id, contact_id, conversation_id, ai_agent_id, scheduled_at, attempt_number, status, context)
             values ($1, $2, $3, $4, $5, $6, 'pending', $7)`,
            [tenantId, contactId, conversationId, agent.id, scheduledAt.toISOString(), attemptNumber, followUpContext]
          )
        }
      }
    } catch (fuErr) {
      console.error('[process-message] Erro ao criar auto follow-up:', fuErr)
    }
  }

  return { success: true, escalated: wasEscalated }
}
