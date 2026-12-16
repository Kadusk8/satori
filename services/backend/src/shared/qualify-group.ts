// Agente "só de qualificação" (ai_agents.sdr_instructions.qualify_only): o roteiro pergunta
// varejo/atacado e se o cliente JÁ ESTÁ no grupo de clientes do WhatsApp. Modelos menores
// (gpt-4o-mini) erram muito a parte do grupo: em produção (Imaginarium, dez/2026) a IA marcava
// "SEM_GRUPO" na escalada mesmo com o cliente tendo respondido "Sim" — o cliente que já estava no
// grupo recebia o link de novo e não recebia o pedido de fotos. Aqui a situação do grupo é lida
// direto do histórico, sem depender do LLM.

export interface QualifyHistoryMessage {
  sender_type: string
  content: string | null
  content_type: string
}

export type GroupStatus = 'in' | 'out' | 'unknown'

export interface GroupInfo {
  /** Resposta do cliente à pergunta "já está no grupo?". */
  status: GroupStatus
  /** A IA já pediu as fotos (resposta do roteiro pra quem está no grupo). */
  photoRequestSent: boolean
  /** O link de convite do grupo já foi enviado nesta conversa. */
  inviteSent: boolean
}

const GROUP_INVITE_RE = /chat\.whatsapp\.com\//i
const PHOTO_REQUEST_RE = /\benvie\s+(?:a|as)\s+fotos?\b/i
// Fim de palavra explícito: o `\b` do JS trata letra acentuada como não-palavra ("Já" e "Sério"
// quebrariam a classificação).
const END = String.raw`(?=$|[\s,.!?;:)😊🙏👍])`
const AFFIRMATIVE_START_RE = new RegExp(String.raw`^\s*(?:sim+|s|ss+|j[áa]|t[ôo]|estou|sou|fa[çc]o\s+parte|claro|isso|com\s+certeza|uhum|aham|positivo)${END}`, 'iu')
const AFFIRMATIVE_ANY_RE = new RegExp(String.raw`(?:^|\s)j[áa]\s+(?:estou|est[áa]|t[ôo]|sou|fa[çc]o\s+parte|entrei|participo)${END}|(?:^|\s)estou\s+(?:sim|no\s+grupo)${END}`, 'iu')
const NEGATIVE_RE = new RegExp(String.raw`(?:^|\s)(?:n[ãa]o|nao|nunca|ainda\s+n)${END}|(?:^|\s)ainda\s+n[ãa]o|^\s*n+\s*[.!]?\s*$`, 'iu')

/** Classifica uma resposta à pergunta do grupo. `null` = a mensagem não responde (ex: fala de outra coisa). */
export function classifyGroupAnswer(text: string | null | undefined): Exclude<GroupStatus, 'unknown'> | null {
  const t = (text ?? '').trim()
  if (!t) return null
  if (AFFIRMATIVE_START_RE.test(t)) return 'in'
  if (AFFIRMATIVE_ANY_RE.test(t)) return 'in'
  if (NEGATIVE_RE.test(t)) return 'out'
  return null
}

function isOurs(m: QualifyHistoryMessage): boolean {
  return m.sender_type === 'ai' || m.sender_type === 'human'
}

function asksAboutGroup(text: string | null): boolean {
  const t = text ?? ''
  return /\bgrupo\b/i.test(t) && t.includes('?')
}

export function detectGroupInfo(history: QualifyHistoryMessage[], inGroupMessage?: string | null): GroupInfo {
  const ours = history.filter(isOurs)
  const inviteSent = ours.some((m) => GROUP_INVITE_RE.test(m.content ?? ''))
  const inGroupPrefix = (inGroupMessage ?? '').trim().slice(0, 25).toLowerCase()
  const photoRequestSent = ours.some((m) => {
    const c = m.content ?? ''
    return PHOTO_REQUEST_RE.test(c) || (inGroupPrefix.length > 0 && c.toLowerCase().includes(inGroupPrefix))
  })

  let status: GroupStatus = 'unknown'

  // Resposta à ÚLTIMA vez que perguntamos do grupo: a primeira mensagem do cliente depois dela
  // que realmente responde (sim/não) decide. Mensagens que falam de outra coisa ("meninos 6
  // anos", "quantas peças no atacado?") são puladas.
  let lastQuestionIdx = -1
  history.forEach((m, i) => {
    if (isOurs(m) && asksAboutGroup(m.content)) lastQuestionIdx = i
  })
  if (lastQuestionIdx >= 0) {
    for (const m of history.slice(lastQuestionIdx + 1)) {
      if (m.sender_type !== 'customer' || m.content_type !== 'text') continue
      const answer = classifyGroupAnswer(m.content)
      if (answer) {
        status = answer
        break
      }
    }
  }

  // Cliente disse por conta própria que já está no grupo (sem a pergunta).
  if (status === 'unknown' && history.some((m) => m.sender_type === 'customer' && AFFIRMATIVE_ANY_RE.test(m.content ?? '') && /grupo/i.test(m.content ?? ''))) {
    status = 'in'
  }
  // A IA só pede as fotos pra quem está no grupo.
  if (status === 'unknown' && photoRequestSent) status = 'in'

  return { status, photoRequestSent, inviteSent }
}

/**
 * O convite do grupo vai junto do encaminhamento? Só pra quem disse que NÃO está no grupo (ou,
 * sem resposta clara no histórico, quando a IA marcou o motivo com SEM_GRUPO) e nunca duas vezes.
 */
export function shouldSendGroupInvite(info: GroupInfo, escalationReason: string | null | undefined): boolean {
  if (info.inviteSent) return false
  if (info.status === 'out') return true
  if (info.status === 'in') return false
  return /sem_grupo/i.test(escalationReason ?? '')
}

const ASKS_FOR_HUMAN_RE = /\b(?:vendedor[a]?|atendente|pessoa|humano|algu[ée]m\s+(?:da\s+loja|de\s+verdade))\b/i
const FREIGHT_RE = /\bfretes?\b/i

/**
 * Situações em que o agente de qualificação NÃO deve encaminhar, e sim responder com um texto fixo
 * da config do agente (pedido do dono do negócio):
 * - pergunta de frete → `freight_message` (o frete só é calculado depois de saber as peças);
 * - cliente no grupo que ainda não recebeu o pedido de fotos → `in_group_message`.
 * Se o cliente pediu explicitamente uma pessoa/vendedora, nunca segura o encaminhamento.
 */
export function qualifyReplyInsteadOfEscalation(params: {
  lastCustomerText: string | null | undefined
  info: GroupInfo
  inGroupMessage?: string | null
  freightMessage?: string | null
}): string | null {
  const text = params.lastCustomerText ?? ''
  if (ASKS_FOR_HUMAN_RE.test(text)) return null
  if (params.freightMessage && FREIGHT_RE.test(text)) return params.freightMessage
  if (params.info.status === 'in' && !params.info.photoRequestSent && params.inGroupMessage) return params.inGroupMessage
  return null
}
