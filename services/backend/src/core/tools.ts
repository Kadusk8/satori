// Executores das 8 tools de function calling do agente SDR.
// Porta de supabase/functions/process-message/index.ts (seção de tools),
// trocando o query builder do supabase-js por Drizzle/SQL cru.

import { and, eq, lte, ne } from 'drizzle-orm'
import { db, pool } from '../db/index.js'
import { appointments, conversations, kanbanStages, products } from '../db/schema.js'
import { getEvolutionClient } from '../shared/evolution-client.js'
import { sendConversionEvent } from '../shared/meta-capi-client.js'
import { assignNextVendedor, countRegisteredVendors, findPreviousVendedor, findVendedorByName } from './lead-routing.js'
import { normalizeAiSalesModeSetting } from './ai-sales-mode.js'
import { triggerEvent, conversationChannel, tenantChannel } from '../shared/realtime.js'
import { sendPushNotification } from '../shared/push-sender.js'
import { isSandbox } from '../shared/sandbox.js'
import { captionPriceLine, parseQuantity, profilePricesBlock } from '../shared/price-profile.js'

// Palavras genéricas de pedido (não são nome de modelo/produto) — usadas só pra decidir se a
// query tem uma palavra ESPECÍFICA sobrando além da categoria já casada (ver tier 1 de busca
// abaixo). Subconjunto do STOP_WORDS de process-message.ts; duplicado aqui pra não criar import
// circular entre os dois módulos.
const GENERIC_QUERY_WORDS = new Set([
  'quero', 'para', 'favor', 'você', 'voces', 'vocês', 'como', 'tenho', 'esse', 'essa', 'aqui', 'mais',
  'qual', 'quer', 'com', 'por', 'uma', 'que', 'tem', 'têm', 'ver', 'gostaria', 'preciso', 'pode',
  'mostrar', 'produto', 'coisa', 'algo', 'isso', 'isto', 'aquilo', 'este', 'esta', 'algum', 'alguma',
  'disponivel', 'disponível', 'estoque', 'loja', 'ai', 'aí',
])

interface ProductRow {
  id: string
  name: string
  short_description: string | null
  description: string | null
  price_display: string | null
  price: string | null
  category: string | null
  additional_categories: string[] | null
  subcategory: string | null
  brand: string | null
  audience: string | null
  promotional_price: string | null
  variants: Array<{ size: string; color: string; sku: string; stock: number }>
  images: unknown
  characteristics: string[] | null
  price_tiers: Array<{ label: string; minQuantity: number; unitPrice: number }> | null
  price_wholesale: string | null
  price_reseller: string | null
}

/** Empresa com preços por perfil (Varejo/Atacado/Revenda) ligados — o preço depende da quantidade do pedido. */
export async function getPriceTypesEnabled(tenantId: string): Promise<boolean> {
  const res = await pool.query<{ price_types_enabled: boolean }>(`select price_types_enabled from tenants where id = $1`, [tenantId])
  return res.rows[0]?.price_types_enabled === true
}

async function queryProducts(whereSql: string, params: unknown[], orderLimitSql: string): Promise<ProductRow[]> {
  const res = await pool.query<ProductRow>(
    `select p.id, p.name, p.short_description, p.description, p.price_display, p.price, p.category,
            p.additional_categories, p.subcategory, p.brand, p.audience, p.promotional_price, p.images, p.characteristics, p.price_tiers, p.price_wholesale, p.price_reseller,
            coalesce((select json_agg(json_build_object('size', v.size, 'color', v.color, 'sku', v.sku, 'stock', v.stock) order by v.color, v.size)
                      from product_variants v where v.product_id = p.id), '[]'::json) as variants
     from products p
     where p.tenant_id = $1 and p.item_kind = 'product' and p.is_available = true ${whereSql}
     ${orderLimitSql}`,
    params
  )
  return res.rows
}

const FEMALE_WORDS = /\b(menina|meninas|feminino|feminina|femininos|femininas|garota|garotas)\b/
const MALE_WORDS = /\b(menino|meninos|masculino|masculina|masculinos|masculinas|garoto|garotos)\b/

/** Público pedido na busca ("conjunto menina" → 'female'). Nulo se não cita, ou se cita os dois. */
export function detectAudience(query: string): 'male' | 'female' | null {
  const q = query.toLowerCase()
  const female = FEMALE_WORDS.test(q)
  const male = MALE_WORDS.test(q)
  if (female === male) return null
  return female ? 'female' : 'male'
}

/** Filtro de público: produtos sem público definido (ou unissex) passam — só exclui o oposto. */
function audienceSql(paramIdx: number): string {
  return ` and (p.audience is null or p.audience in ('unisex', $${paramIdx}))`
}

export async function toolSearchProducts(
  tenantId: string,
  input: Record<string, unknown>,
  conversationId?: string,
  meta?: { usedFallback?: boolean }
): Promise<string> {
  const query = input.query ? String(input.query).trim() : ''
  const categoryParam = input.category ? String(input.category) : null
  const maxResults = Number(input.max_results ?? 8)
  const priceMax = input.price_max ? Number(input.price_max) : null

  const priceSql = priceMax ? 'and price <= $2' : ''

  let data: ProductRow[] = []

  // Categorias disponíveis no catálogo, pra detectar match dinâmico
  const catRes = await pool.query<{ category: string }>(
    `select distinct c.category
       from products p
       cross join lateral unnest(array_remove(array_prepend(p.category, p.additional_categories), null)) as c(category)
      where p.tenant_id = $1 and p.item_kind = 'product' and p.is_available = true`,
    [tenantId]
  )
  // Categoria vazia ('' — diferente de NULL, que já é excluído pelo where acima) não é uma
  // categoria de verdade: toda string a "contém", então sem esse filtro ela combinaria com
  // QUALQUER busca e sequestraria o 1º tier, nunca deixando cair no full-text/ilike por nome.
  const uniqueCategories = catRes.rows.map((r) => r.category).filter((cat) => cat.trim().length > 0)
  const queryLower = query.toLowerCase()
  const matchedCategory = categoryParam ?? uniqueCategories.find((cat) => queryLower.includes(cat.toLowerCase())) ?? null

  // 1ª tentativa: categoria (ilike) + limite. Só aceita esse resultado se a query não tiver
  // palavra específica de modelo/nome sobrando que nenhum item da categoria bate — senão um
  // pedido tipo "Corolla sedan" hijacka pra categoria (Sedan) e devolve os primeiros N sedans
  // SEM nenhuma ordenação por relevância; se o Corolla pedido não estiver nessa fatia arbitrária
  // (mas existir no estoque), a IA nunca vê o carro certo e diz que não tem — reclamação real:
  // cliente perguntou por um veículo que estava disponível e a IA respondeu que não tinha.
  if (matchedCategory) {
    const params: unknown[] = priceMax ? [tenantId, priceMax, matchedCategory] : [tenantId, matchedCategory]
    const catIdx = priceMax ? 3 : 2
    const categoryResult = await queryProducts(
      `${priceSql} and (category ilike $${catIdx} or exists (select 1 from unnest(additional_categories) c where c ilike $${catIdx}))`,
      params,
      `limit ${maxResults}`
    )

    const remainingTokens = queryLower
      .split(matchedCategory.toLowerCase())
      .join(' ')
      .split(/\s+/)
      .filter((w) => w.length > 3 && !GENERIC_QUERY_WORDS.has(w))
    const hasSpecificToken = remainingTokens.length > 0
    const matchesSomeResult = categoryResult.some((p) => remainingTokens.some((t) => p.name.toLowerCase().includes(t)))

    // Sem palavra extra (query é só a categoria, ex: "sedan"): aceita a listagem normal.
    // Com palavra extra que bate em algum resultado: aceita, já achou o modelo certo.
    // Com palavra extra que NÃO bate em nenhum resultado: não aceita — cai pras tentativas
    // 2/3 abaixo, que buscam pelo nome específico em vez de só pela categoria.
    if (!hasSpecificToken || matchesSomeResult) {
      data = categoryResult
    }
  }

  // 2ª tentativa: full-text search (stemming português), termos combinados com OR — uma
  // palavra que não bate (ex: ano do anúncio ligeiramente diferente do cadastrado) não
  // pode derrubar o match inteiro. Com AND (websearch_to_tsquery) uma busca como "Peugeot
  // 208 Active 2014" não achava NADA quando o produto tinha o token composto "2014/2014"
  // em vez de "2014" isolado, mesmo com peugeot/208/active batendo — o lead caía pro
  // fallback de "lista tudo" (4ª tentativa) e a IA oferecia carro de qualquer marca como
  // se fosse opção relevante. Ordena por relevância (ts_rank) pra melhor match vir primeiro.
  // Cliente que cita o gênero ("conjunto menina") só deve receber produtos desse público. Como as
  // palavras são somadas com OR, sem o filtro um conjunto masculino curto ranqueava na frente.
  // O filtro vale primeiro; se não sobrar nada daquele público, cai na busca sem ele.
  const audience = detectAudience(query)

  if (data.length === 0 && query) {
    const orQuery = query
      .replace(/[&|!():'<>*]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((w) => w.length >= 2)
      .join(' | ')
    if (orQuery) {
      const baseParams: unknown[] = priceMax ? [tenantId, priceMax, orQuery] : [tenantId, orQuery]
      const qIdx = priceMax ? 3 : 2
      for (const withAudience of audience ? [true, false] : [false]) {
        const params = withAudience ? [...baseParams, audience] : baseParams
        try {
          data = await queryProducts(
            `${priceSql} and search_vector @@ to_tsquery('portuguese', $${qIdx})${withAudience ? audienceSql(params.length) : ''}`,
            params,
            `order by ts_rank(search_vector, to_tsquery('portuguese', $${qIdx})) desc limit ${maxResults}`
          )
        } catch {
          // to_tsquery pode rejeitar entrada malformada em casos raros — cai pra próxima tentativa.
        }
        if (data.length > 0) break
      }
    }
  }

  // 3ª tentativa: ilike por palavra (OR) no nome/descrição — rede de segurança pra termos
  // que o dicionário 'portuguese' não stemma bem (nomes próprios, códigos de modelo).
  if (data.length === 0 && query) {
    const words = query
      .replace(/[,()%]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((w) => w.length >= 2)
    if (words.length > 0) {
      const params: unknown[] = priceMax ? [tenantId, priceMax] : [tenantId]
      const clauses = words
        .map((w) => {
          params.push(`%${w}%`)
          const idx = params.length
          return `name ilike $${idx} or description ilike $${idx} or brand ilike $${idx} or subcategory ilike $${idx}
            or exists (select 1 from unnest(additional_categories) c where c ilike $${idx})
            or exists (select 1 from unnest(characteristics) c where c ilike $${idx})
            or exists (select 1 from product_variants pv where pv.product_id = p.id and (pv.size ilike $${idx} or pv.color ilike $${idx} or pv.sku ilike $${idx}))`
        })
        .join(' or ')
      if (audience) {
        data = await queryProducts(`${priceSql} and (${clauses})${audienceSql(params.length + 1)}`, [...params, audience], `limit ${maxResults}`)
      }
      if (data.length === 0) data = await queryProducts(`${priceSql} and (${clauses})`, params, `limit ${maxResults}`)
    }
  }

  // 4ª tentativa: lista tudo que está disponível. Ordena por destaque e depois ALEATÓRIO —
  // com "name asc" o mesmo produto vinha sempre em 1º (o de nome alfabeticamente menor, ex:
  // um nome com espaço no início ordena antes de tudo), então a IA "recomendava" sempre o
  // mesmo carro como alternativa quando o pedido não existia no estoque. Não há critério de
  // relevância possível aqui (a busca não casou com nada), então variar é melhor que repetir.
  if (data.length === 0) {
    const params: unknown[] = priceMax ? [tenantId, priceMax] : [tenantId]
    data = await queryProducts(priceSql, params, `order by is_featured desc, random() limit ${maxResults}`)
    // Sinaliza pro chamador que a busca não casou com nada específico e caiu na lista aleatória —
    // usado pelo guard-rail de correção de query pra não trocar o produto quando a query "corrigida"
    // é ruído (ex: "onde vocês", "boa tarde") e só devolveria um carro aleatório.
    if (query && meta) meta.usedFallback = true
    // Registrar flag de qualidade se usou fallback com query não-vazia (WORKSTREAM B)
    if (query && data.length > 0 && conversationId) {
      try {
        await pool.query(
          `insert into ai_quality_flags (tenant_id, conversation_id, flag_type, detail)
           values ($1, $2, $3, $4)`,
          [tenantId, conversationId, 'search_fallback_listall', `Query: "${query}"`]
        )
      } catch (err) {
        console.error('[toolSearchProducts] Erro ao registrar quality flag:', err)
      }
    }
  }

  if (data.length === 0) return 'Nenhum produto cadastrado no momento.'

  const priceTypes = await getPriceTypesEnabled(tenantId)

  return data
    .map((p) => {
      const images = Array.isArray(p.images) ? p.images : []
      const hasImage = images.length > 0
      const desc = p.short_description || p.description
      const characteristics = p.characteristics ?? []
      const additionalCategories = p.additional_categories ?? []
      const priceTiers = [...(p.price_tiers ?? [])].sort((a, b) => a.minQuantity - b.minQuantity)
      const availableVariants = (p.variants ?? []).filter((variant) => variant.stock > 0)
      return [
        `📦 *${p.name}*`,
        // Com preços por perfil ligados, o texto livre (price_display) e o preço único NÃO valem: o valor depende da quantidade.
        priceTypes
          ? profilePricesBlock(p)
          : p.promotional_price ? `💰 De R$ ${Number(p.price ?? 0).toFixed(2)} por R$ ${Number(p.promotional_price).toFixed(2)}` : p.price_display ? `💰 ${p.price_display}` : p.price ? `💰 R$ ${Number(p.price).toFixed(2)}` : '',
        desc ? `📝 ${desc}` : '',
        p.category ? `🏷️ ${p.category}${p.subcategory ? ` / ${p.subcategory}` : ''}` : '',
        additionalCategories.length > 0 ? `🏷️ Outras categorias: ${additionalCategories.join(', ')}` : '',
        p.brand ? `🏢 Marca: ${p.brand}` : '',
        p.audience ? `👤 Público: ${{ female: 'feminino', male: 'masculino', kids: 'infantil', unisex: 'unissex' }[p.audience] ?? p.audience}` : '',
        availableVariants.length > 0 ? `📏 Variações disponíveis: ${availableVariants.map((variant) => `${variant.color} ${variant.size} (estoque: ${variant.stock})`).join(', ')}` : '',
        characteristics.length > 0 ? `🔧 Características: ${characteristics.join(', ')}` : '',
        !priceTypes && priceTiers.length > 0 ? `📊 Preços por quantidade: ${priceTiers.map((tier) => `${tier.label}: ${tier.minQuantity}+ unidades = R$ ${Number(tier.unitPrice).toFixed(2)} cada`).join('; ')}. Aplique a faixa de maior quantidade mínima que o pedido atingir; abaixo do menor mínimo, diga que o valor precisa ser consultado.` : '',
        hasImage ? `🖼️ [tem imagem — use send_product_image com id: ${p.id}]` : '',
        `ID: ${p.id}`,
      ]
        .filter(Boolean)
        .join('\n')
    })
    .join('\n\n')
}

export async function toolSearchServices(tenantId: string, input: Record<string, unknown>): Promise<string> {
  const query = String(input.query ?? '').trim()
  const maxResults = Math.min(Math.max(Number(input.max_results ?? 5), 1), 10)
  const params: unknown[] = [tenantId]
  let searchSql = ''
  if (query) {
    params.push(`%${query}%`)
    searchSql = `and (name ilike $2 or category ilike $2 or description ilike $2 or short_description ilike $2)`
  }
  params.push(maxResults)
  const limitIndex = params.length
  const result = await pool.query<{
    id: string; name: string; description: string | null; short_description: string | null
    price: string | null; price_display: string | null; category: string | null; duration_minutes: number
  }>(
    `select id, name, description, short_description, price, price_display, category, duration_minutes
       from products
      where tenant_id = $1 and item_kind = 'service' and is_available = true ${searchSql}
      order by is_featured desc, name asc limit $${limitIndex}`,
    params
  )
  if (result.rows.length === 0) return 'Nenhum serviço cadastrado corresponde ao pedido. Não invente um serviço; peça outra preferência ou encaminhe à equipe.'
  return result.rows.map((service) => [
    `🛠️ *${service.name}*`,
    service.price_display ? `💰 ${service.price_display}` : service.price ? `💰 R$ ${Number(service.price).toFixed(2)}` : '',
    `⏱️ Duração: ${service.duration_minutes} minutos`,
    service.short_description || service.description ? `📝 ${service.short_description || service.description}` : '',
    service.category ? `🏷️ ${service.category}` : '',
    `ID: ${service.id}`,
  ].filter(Boolean).join('\n')).join('\n\n')
}

async function resolveAppointmentDuration(tenantId: string, input: Record<string, unknown>): Promise<{ duration: number; serviceId: string | null; serviceName: string | null; error?: string }> {
  const tenantResult = await pool.query<{ business_model: string; appointment_duration_minutes: number }>(
    `select business_model, appointment_duration_minutes from tenants where id = $1`, [tenantId]
  )
  const tenant = tenantResult.rows[0]
  if (!tenant) return { duration: 30, serviceId: null, serviceName: null, error: 'Empresa não encontrada.' }
  if (tenant.business_model !== 'service') {
    return { duration: tenant.appointment_duration_minutes ?? 30, serviceId: null, serviceName: null }
  }
  const serviceId = String(input.service_id ?? '')
  if (!serviceId) return { duration: 30, serviceId: null, serviceName: null, error: 'Escolha um serviço antes de consultar ou confirmar o horário.' }
  const serviceResult = await pool.query<{ id: string; name: string; duration_minutes: number }>(
    `select id, name, duration_minutes from products where id = $1 and tenant_id = $2 and item_kind = 'service' and is_available = true`,
    [serviceId, tenantId]
  )
  const service = serviceResult.rows[0]
  if (!service) return { duration: 30, serviceId: null, serviceName: null, error: 'Serviço inválido ou indisponível. Consulte search_services novamente.' }
  return { duration: service.duration_minutes, serviceId: service.id, serviceName: service.name }
}

export async function toolCheckAvailability(tenantId: string, input: Record<string, unknown>): Promise<string> {
  const tenantRows = await pool.query<{ appointment_duration_minutes: number; appointment_slot_interval_minutes: number; business_hours: Record<string, { enabled: boolean; start: string; end: string }>; timezone: string }>(
    `select appointment_duration_minutes, appointment_slot_interval_minutes, business_hours, timezone from tenants where id = $1`,
    [tenantId]
  )
  const tenant = tenantRows.rows[0]
  if (!tenant) return 'Erro ao buscar configurações de agenda.'

  const resolved = await resolveAppointmentDuration(tenantId, input)
  if (resolved.error) return resolved.error
  const duration = resolved.duration
  const slotInterval = tenant.appointment_slot_interval_minutes ?? 30
  const bh = tenant.business_hours
  const timezone = tenant.timezone ?? 'America/Sao_Paulo'

  const targetDate = input.date ? String(input.date) : null
  const period = input.period ? String(input.period) : null

  const dates: string[] = []
  if (targetDate) {
    dates.push(targetDate)
  } else {
    const now = new Date()
    for (let i = 0; i < 7; i++) {
      const d = new Date(now.getTime() + i * 24 * 60 * 60 * 1000)
      dates.push(d.toLocaleDateString('en-CA', { timeZone: timezone }))
    }
  }

  const dayMap: Record<number, string> = { 0: 'sun', 1: 'mon', 2: 'tue', 3: 'wed', 4: 'thu', 5: 'fri', 6: 'sat' }
  const available: string[] = []

  for (const dateStr of dates) {
    const date = new Date(`${dateStr}T12:00:00`)
    const dayKey = dayMap[date.getDay()]
    const dayHours = bh[dayKey]
    if (!dayHours?.start || !dayHours?.end) continue
    if (dayHours.enabled === false) continue

    const [startH, startM] = dayHours.start.split(':').map(Number)
    const [endH, endM] = dayHours.end.split(':').map(Number)
    const startMinutes = startH * 60 + startM
    const endMinutes = endH * 60 + endM

    const periodFilters: Record<string, [number, number]> = {
      morning: [0, 720],
      afternoon: [720, 1080],
      evening: [1080, 1440],
    }

    const slots: string[] = []
    for (let m = startMinutes; m + duration <= endMinutes; m += slotInterval) {
      if (period) {
        const [pStart, pEnd] = periodFilters[period] ?? [0, 1440]
        if (m < pStart || m >= pEnd) continue
      }
      const h = String(Math.floor(m / 60)).padStart(2, '0')
      const min = String(m % 60).padStart(2, '0')
      slots.push(`${h}:${min}`)
    }
    if (slots.length === 0) continue

    const booked = await db
      .select({ startTime: appointments.startTime, endTime: appointments.endTime })
      .from(appointments)
      .where(and(eq(appointments.tenantId, tenantId), eq(appointments.date, dateStr), ne(appointments.status, 'cancelled')))

    const toMinutes = (value: string) => {
      const [hours, minutes] = value.slice(0, 5).split(':').map(Number)
      return hours * 60 + minutes
    }
    const freeSlots = slots.filter((slot) => {
      const slotStart = toMinutes(slot)
      const slotEnd = slotStart + duration
      return !booked.some((appointment) => {
        const bookedStart = toMinutes(appointment.startTime)
        const bookedEnd = toMinutes(appointment.endTime)
        return slotStart < bookedEnd && slotEnd > bookedStart
      })
    })

    if (freeSlots.length > 0) {
      const dateLabel = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: timezone }).format(date)
      available.push(`📅 *${dateLabel}*: ${freeSlots.slice(0, 6).join(', ')}`)
    }
    if (available.length >= 3) break
  }

  if (available.length === 0) return 'Não há horários disponíveis nos próximos dias.'
  return `Horários disponíveis:\n\n${available.join('\n')}`
}

export async function toolBookAppointment(
  tenantId: string,
  conversationId: string,
  contactId: string,
  input: Record<string, unknown>
): Promise<string> {
  const date = String(input.date ?? '')
  const startTime = String(input.start_time ?? '')
  if (!date || !startTime) return 'Data e horário são obrigatórios para agendar.'

  const resolved = await resolveAppointmentDuration(tenantId, input)
  if (resolved.error) return resolved.error
  const duration = resolved.duration
  const [h, m] = startTime.split(':').map(Number)
  const endMinutes = h * 60 + m + duration
  const endTime = `${String(Math.floor(endMinutes / 60)).padStart(2, '0')}:${String(endMinutes % 60).padStart(2, '0')}`

  // Simulador: confirma pra IA como se tivesse agendado, mas não grava nada na agenda real.
  if (isSandbox()) {
    return `✅ Agendamento confirmado! (SIMULAÇÃO — nada foi gravado na agenda)${resolved.serviceName ? `\n🛠️ Serviço: ${resolved.serviceName}` : ''}\n📅 Data: ${date}\n🕐 Horário: ${startTime}–${endTime}`
  }

  try {
    const created = await db
      .insert(appointments)
      .values({
        tenantId,
        contactId,
        conversationId,
        serviceId: resolved.serviceId,
        date,
        startTime,
        endTime,
        status: 'confirmed',
        title: resolved.serviceName ?? (input.contact_name ? `Agendamento — ${input.contact_name}` : 'Agendamento'),
        notes: input.notes ? String(input.notes) : null,
        reminder24hSent: false,
        reminder1hSent: false,
      })
      .returning({ id: appointments.id })

    const agStage = await db
      .select({ id: kanbanStages.id })
      .from(kanbanStages)
      .where(and(eq(kanbanStages.tenantId, tenantId), eq(kanbanStages.slug, 'agendado')))
      .limit(1)
    if (agStage[0]) {
      await db.update(conversations).set({ kanbanStageId: agStage[0].id }).where(eq(conversations.id, conversationId))
    }

    // Gatilho Meta Conversions API: Schedule (WORKSTREAM C)
    // O ctwaClid é gravado pelo webhook em metadata.ad_referral.ctwaClid (aninhado),
    // não na raiz de metadata — ver extractAdReferral() em core/webhook.ts.
    try {
      const convRes = await pool.query<{ metadata: { source?: string; ad_referral?: { ctwaClid?: string | null } } | null }>(
        `select metadata from conversations where id = $1`,
        [conversationId]
      )
      const conv = convRes.rows[0]
      const ctwaClid = conv?.metadata?.ad_referral?.ctwaClid
      if (conv?.metadata?.source === 'ctwa_ad' && ctwaClid) {
        await sendConversionEvent({
          tenantId,
          ctwaClid,
          eventName: 'Schedule',
        })
      }
    } catch (metaErr) {
      console.error('[toolBookAppointment] Erro ao processar Meta CAPI:', metaErr)
    }

    return `✅ Agendamento confirmado!${resolved.serviceName ? `\n🛠️ Serviço: ${resolved.serviceName}` : ''}\n📅 Data: ${date}\n🕐 Horário: ${startTime}–${endTime}\nID: ${created[0].id}`
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message.includes('exclusion') || message.includes('conflito')) {
      return 'Esse horário já está ocupado. Por favor, escolha outro horário.'
    }
    return `Erro ao criar agendamento: ${message}`
  }
}

export async function toolCancelAppointment(tenantId: string, input: Record<string, unknown>): Promise<string> {
  const appointmentId = String(input.appointment_id ?? '')
  if (!appointmentId) return 'ID do agendamento é obrigatório.'
  if (isSandbox()) return '✅ Agendamento cancelado com sucesso. (SIMULAÇÃO — nada foi alterado na agenda)'

  await db
    .update(appointments)
    .set({ status: 'cancelled' })
    .where(and(eq(appointments.id, appointmentId), eq(appointments.tenantId, tenantId)))

  return '✅ Agendamento cancelado com sucesso.'
}

/**
 * Avisa na hora que a IA passou um lead: atualiza o kanban em tempo real e manda push.
 * Com vendedor definido, o push vai só pra ele (é o único vendedor que enxerga a conversa);
 * sem dono, vai pra todo mundo do tenant (conversa sem dono aguardando aparece pra todos).
 * Nunca derruba a escalada — falha só é logada.
 */
async function notifyEscalation(
  tenantId: string,
  conversationId: string,
  vendorId: string | null,
  summary: string,
  priority: string
): Promise<void> {
  try {
    await triggerEvent(tenantChannel(tenantId), 'conversation:changed', { conversationId })

    const contactRes = await pool.query<{ name: string }>(
      `select coalesce(ct.custom_name, ct.whatsapp_name, ct.whatsapp_number) as name
       from conversations c join contacts ct on ct.id = c.contact_id
       where c.id = $1 and c.tenant_id = $2`,
      [conversationId, tenantId]
    )
    const contactName = contactRes.rows[0]?.name ?? 'cliente'

    let targetUserIds: string[]
    if (vendorId) {
      targetUserIds = [vendorId]
    } else {
      const usersRes = await pool.query<{ id: string }>(
        `select id from users where tenant_id = $1 and active = true`,
        [tenantId]
      )
      targetUserIds = usersRes.rows.map((r) => r.id)
    }
    if (targetUserIds.length === 0) return

    const hot = priority === 'high' || priority === 'urgent'
    const title = vendorId
      ? `${hot ? '🔥 Lead quente' : 'Novo lead'} pra você: ${contactName}`
      : `${hot ? '🔥 ' : ''}Lead aguardando atendimento: ${contactName}`
    const body = summary.trim() || 'A IA passou esse cliente pra equipe de vendas.'

    await sendPushNotification(tenantId, targetUserIds, {
      title,
      body: body.length > 160 ? body.slice(0, 157) + '...' : body,
      conversationId,
      kind: 'escalation',
    }, { assignedUserId: vendorId })
  } catch (err) {
    console.error('[tools] Falha ao notificar escalada:', err instanceof Error ? err.message : err)
  }
}

export async function toolEscalateToHuman(
  tenantId: string,
  conversationId: string,
  input: Record<string, unknown>
): Promise<{ result: string; escalated: boolean }> {
  const reason = String(input.reason ?? '')
  const summary = String(input.summary ?? '')
  const priority = String(input.priority ?? 'normal')

  // Simulador: não aciona vendedor, não muda status nem notifica ninguém. A IA responde como
  // responderia na passagem real, e o dono vê o texto da transferência.
  if (isSandbox()) {
    return {
      result: 'Perfeito! Já vou passar seus dados aqui pra nossa equipe de vendas dar sequência, e em seguida te chamam por aqui mesmo 🙌',
      escalated: false,
    }
  }

  // 1) Tenta round-robin entre vendedores online. O trigger de banco
  // sync_conversation_status_to_kanban já move o card pra 'aguardando_humano'
  // sozinho quando o status muda — não setar kanban_stage_id aqui.
  // Ordem: vendedor pedido pelo cliente pelo nome > vendedor que já o atendeu (fidelidade) > rodízio.
  // Os dois primeiros valem mesmo com o vendedor offline e não avançam o ponteiro do rodízio.
  const requestedName = String(input.vendor_name ?? '').trim()
  const vendor =
    (requestedName ? await findVendedorByName(tenantId, requestedName) : null) ??
    (await findPreviousVendedor(tenantId, conversationId)) ??
    (await assignNextVendedor(tenantId))
  if (vendor) {
    await db
      .update(conversations)
      .set({ status: 'waiting_human', assignedTo: vendor.id, autonomousMode: false, aiSummary: summary, priority })
      .where(eq(conversations.id, conversationId))
    await notifyEscalation(tenantId, conversationId, vendor.id, summary, priority)

    const firstName = vendor.fullName.split(' ')[0]
    return {
      // Handoff natural — NUNCA expor "Motivo:" nem dizer "atendente humano"/"IA": isso
      // denuncia que quem falava era um bot. Soa como um vendedor passando pro colega.
      result: `Show! Já estou passando aqui pro ${firstName}, do nosso time de vendas, que dá sequência com você por aqui. Só um instante 🙌`,
      escalated: true,
    }
  }

  // 2) Ninguém online agora, mas a empresa já tem equipe cadastrada — a IA
  // assume o fechamento sozinha em vez de deixar a conversa órfã. Exceção: modo
  // "sempre SDR" (tenants.ai_sales_mode = 'sdr') — o dono quer que a IA nunca feche;
  // o lead fica aguardando a equipe (passo 3).
  const totalVendors = await countRegisteredVendors(tenantId)
  const salesModeRes = await pool.query<{ ai_sales_mode: string | null }>(`select ai_sales_mode from tenants where id = $1`, [tenantId])
  const forcedSdr = normalizeAiSalesModeSetting(salesModeRes.rows[0]?.ai_sales_mode) === 'sdr'
  if (totalVendors >= 1 && !forcedSdr) {
    await db
      .update(conversations)
      .set({ autonomousMode: true, aiSummary: summary, priority })
      .where(eq(conversations.id, conversationId))

    return {
      result: `[SISTEMA: Nenhum vendedor está online agora. Assuma o fechamento — negocie, quebre objeções e conduza até a decisão de compra usando só o catálogo real. Não diga que vai chamar alguém ou transferir. Continue a conversa normalmente.]`,
      escalated: false,
    }
  }

  // 3) Fallback: sem vendedor cadastrado (o dono/admin atende) ou modo "sempre SDR" —
  // escala sem dono, pra equipe pegar quando ficar disponível.
  await db
    .update(conversations)
    .set({ status: 'waiting_human', aiSummary: summary, priority })
    .where(eq(conversations.id, conversationId))
  await notifyEscalation(tenantId, conversationId, null, summary, priority)

  return {
    // Handoff natural — sem "atendente humano"/"Motivo:"/"IA". Framing de "equipe de vendas".
    result: `Perfeito! Já vou passar seus dados aqui pra nossa equipe de vendas dar sequência, e em seguida te chamam por aqui mesmo 🙌`,
    escalated: true,
  }
}

export interface DeferredImage {
  productName: string
  imageUrl: string
  caption: string
}

export async function resolveProductImageData(tenantId: string, productId: string, quantity: number | null = null): Promise<DeferredImage | null> {
  if (!productId) return null

  const rows = await db
    .select({
      name: products.name,
      shortDescription: products.shortDescription,
      description: products.description,
      images: products.images,
      characteristics: products.characteristics,
      price: products.price,
      priceDisplay: products.priceDisplay,
      priceTiers: products.priceTiers,
      priceWholesale: products.priceWholesale,
      priceReseller: products.priceReseller,
    })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.tenantId, tenantId)))
    .limit(1)

  const product = rows[0]
  if (!product) return null

  const images = Array.isArray(product.images) ? product.images : []
  if (images.length === 0) return null

  const imageUrl = (images[0] as Record<string, unknown>)?.url ?? images[0]
  if (!imageUrl || typeof imageUrl !== 'string') return null

  // Preço: dado FIXO do produto — aparece sempre no card (quando cadastrado), junto do carro.
  // price_display numérico ("36.900,00") ganha o prefixo "R$"; texto livre ("Sob consulta") sai
  // como está; sem nenhum dos dois, não mostra linha de preço (produto sem preço não quebra nada).
  const priceText = product.priceDisplay
    ? /^\s*\d/.test(product.priceDisplay)
      ? `R$ ${product.priceDisplay}`
      : product.priceDisplay
    : product.price != null
    ? `R$ ${Number(product.price).toFixed(2)}`
    : null
  const priceTiers = Array.isArray(product.priceTiers)
    ? (product.priceTiers as Array<{ label: string; minQuantity: number; unitPrice: number }>).sort((a, b) => a.minQuantity - b.minQuantity)
    : []

  // Ficha do veículo: quando o produto tem características cadastradas (Ano, Cor, Câmbio, Km...),
  // inclui na legenda uma por linha — assim todo card mostra os dados completos mesmo se a
  // descrição estiver pobre (ex: descrição = só o nome).
  const characteristics = Array.isArray(product.characteristics) ? product.characteristics : []
  // Preços por perfil: a legenda mostra só o preço do perfil da quantidade informada (sem quantidade, sem preço).
  const priceTypes = await getPriceTypesEnabled(tenantId)
  const caption = [
    `📦 *${product.name}*`,
    priceTypes
      ? captionPriceLine({ price: product.price, price_wholesale: product.priceWholesale, price_reseller: product.priceReseller }, quantity)
      : priceText ? `💰 ${priceText}` : '',
    !priceTypes && priceTiers.length > 0 ? `📊 ${priceTiers.map((tier) => `${tier.label}: ${tier.minQuantity}+ un. — R$ ${Number(tier.unitPrice).toFixed(2)} cada`).join(' | ')}` : '',
    buildImageCaptionText(product.description, product.shortDescription),
    characteristics.length > 0 ? characteristics.map((c) => `▪️ ${c}`).join('\n') : '',
  ]
    .filter(Boolean)
    .join('\n')

  return { productName: product.name, imageUrl, caption }
}

/**
 * Monta o texto da legenda da imagem preferindo a descrição completa (mais
 * provável de estar bem preenchida) sobre a curta — que tem limite de
 * caracteres no formulário e pode ter sido cortada no meio de uma palavra.
 * Usa só o primeiro parágrafo (até a primeira linha em branco) pra evitar
 * jogar uma lista enorme de itens/condições na legenda da foto; se ainda
 * assim ficar muito longo, corta num limite de palavra, nunca no meio dela.
 */
function buildImageCaptionText(description: string | null, shortDescription: string | null): string {
  const source = description || shortDescription || ''
  if (!source) return ''

  const firstParagraph = source.split(/\n\s*\n/)[0]?.trim() ?? ''
  const text = firstParagraph || source.trim()

  const MAX_LENGTH = 500
  if (text.length <= MAX_LENGTH) return text
  return text.slice(0, MAX_LENGTH).replace(/\s+\S*$/, '') + '…'
}

export async function toolSendProductImage(
  tenantId: string,
  conversationId: string,
  contactId: string,
  contactNumber: string,
  encryptionKey: string | null,
  input: Record<string, unknown>
): Promise<string> {
  const productId = String(input.product_id ?? '')
  const imageData = await resolveProductImageData(tenantId, productId, parseQuantity(input.quantity))
  if (!imageData) return 'Produto não encontrado ou sem imagem cadastrada.'

  try {
    const evo = await getEvolutionClient(tenantId, encryptionKey)
    await evo.sendMedia(contactNumber, imageData.imageUrl, imageData.caption)
  } catch (err) {
    console.error('[toolSendProductImage] Erro ao enviar imagem:', err)
    return `Erro ao enviar imagem de "${imageData.productName}".`
  }

  const savedRes = await pool.query<{ id: string; created_at: Date }>(
    `insert into messages (tenant_id, conversation_id, contact_id, sender_type, content, content_type, media_url)
     values ($1, $2, $3, 'ai', $4, 'image', $5) returning id, created_at`,
    [tenantId, conversationId, contactId, imageData.caption, imageData.imageUrl]
  )
  const savedRow = savedRes.rows[0]
  if (savedRow) {
    await triggerEvent(conversationChannel(conversationId), 'message:new', {
      id: savedRow.id,
      sender_type: 'ai',
      content: imageData.caption,
      content_type: 'image',
      media_url: imageData.imageUrl,
      created_at: savedRow.created_at.toISOString(),
      contact_id: contactId,
    })
  }

  return `Imagem de "${imageData.productName}" enviada.`
}

/**
 * Envia as fotos além da imagem em destaque (índice 0, já enviada por
 * send_product_image). Usada só quando o cliente demonstra mais interesse
 * depois de ver a foto principal.
 */
export async function toolSendMoreProductImages(
  tenantId: string,
  conversationId: string,
  contactId: string,
  contactNumber: string,
  encryptionKey: string | null,
  input: Record<string, unknown>
): Promise<string> {
  const productId = String(input.product_id ?? '')
  if (!productId) return 'ID do produto é obrigatório.'

  const rows = await db
    .select({ name: products.name, images: products.images })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.tenantId, tenantId)))
    .limit(1)

  const product = rows[0]
  if (!product) return 'Produto não encontrado.'

  const images = Array.isArray(product.images) ? product.images : []
  const rest = images.slice(1)
  if (rest.length === 0) return `"${product.name}" só tem a foto em destaque cadastrada — não há mais fotos pra enviar.`

  try {
    const evo = await getEvolutionClient(tenantId, encryptionKey)
    for (const img of rest) {
      const imageUrl = ((img as Record<string, unknown>)?.url as string | undefined) ?? (typeof img === 'string' ? img : undefined)
      if (!imageUrl) continue
      await evo.sendMedia(contactNumber, imageUrl, '')
      const savedMoreRes = await pool.query<{ id: string; created_at: Date }>(
        `insert into messages (tenant_id, conversation_id, contact_id, sender_type, content, content_type, media_url)
         values ($1, $2, $3, 'ai', null, 'image', $4) returning id, created_at`,
        [tenantId, conversationId, contactId, imageUrl]
      )
      const savedMoreRow = savedMoreRes.rows[0]
      if (savedMoreRow) {
        await triggerEvent(conversationChannel(conversationId), 'message:new', {
          id: savedMoreRow.id,
          sender_type: 'ai',
          content: null,
          content_type: 'image',
          media_url: imageUrl,
          created_at: savedMoreRow.created_at.toISOString(),
          contact_id: contactId,
        })
      }
    }
  } catch (err) {
    console.error('[toolSendMoreProductImages] Erro ao enviar imagens:', err)
    return `Erro ao enviar as demais fotos de "${product.name}".`
  }

  return `${rest.length} foto(s) adicionais de "${product.name}" enviadas.`
}

export async function toolScheduleFollowUp(
  tenantId: string,
  contactId: string,
  conversationId: string,
  agentId: string,
  agentFollowUpDelayHours: number,
  agentFollowUpMaxAttempts: number,
  input: Record<string, unknown>
): Promise<string> {
  const delayHours = Number(input.delay_hours ?? agentFollowUpDelayHours)
  const context = String(input.context ?? '')
  if (isSandbox()) return '✅ Follow-up agendado! (SIMULAÇÃO — nenhuma mensagem será enviada)'

  const existingRes = await pool.query(
    `select id from follow_ups where conversation_id = $1 and status = 'pending' limit 1`,
    [conversationId]
  )
  if (existingRes.rows.length > 0) return 'Follow-up já agendado para esta conversa.'

  const countRes = await pool.query<{ count: string }>(
    `select count(*) from follow_ups where conversation_id = $1 and status != 'cancelled'`,
    [conversationId]
  )
  const attemptNumber = Number(countRes.rows[0]?.count ?? 0) + 1
  if (attemptNumber > agentFollowUpMaxAttempts) {
    return `Número máximo de follow-ups (${agentFollowUpMaxAttempts}) já atingido para esta conversa.`
  }

  const scheduledAt = new Date(Date.now() + delayHours * 60 * 60 * 1000)

  await pool.query(
    `insert into follow_ups (tenant_id, contact_id, conversation_id, ai_agent_id, scheduled_at, attempt_number, status, context)
     values ($1, $2, $3, $4, $5, $6, 'pending', $7)`,
    [tenantId, contactId, conversationId, agentId, scheduledAt.toISOString(), attemptNumber, context]
  )

  const hoursLabel = delayHours === 1 ? '1 hora' : `${delayHours} horas`
  return `✅ Follow-up agendado! Entrarei em contato novamente em ${hoursLabel} caso não haja resposta.`
}

function formatBusinessHours(businessHours: Record<string, { enabled: boolean; start: string; end: string } | undefined>): string {
  const dayNames: Record<string, string> = { mon: 'Seg', tue: 'Ter', wed: 'Qua', thu: 'Qui', fri: 'Sex', sat: 'Sáb', sun: 'Dom' }
  return (
    Object.entries(businessHours)
      .filter((entry): entry is [string, { enabled: boolean; start: string; end: string }] => {
        const h = entry[1]
        return !!h && h.enabled !== false && !!h.start && !!h.end
      })
      .map(([day, h]) => `${dayNames[day]}: ${h.start}–${h.end}`)
      .join(' | ') || 'Não configurado'
  )
}

export { formatBusinessHours }

export async function toolGetBusinessInfo(tenantId: string): Promise<string> {
  const rows = await pool.query<{
    name: string
    business_description: string | null
    address: string | null
    city: string | null
    state: string | null
    website: string | null
    business_hours: Record<string, { enabled: boolean; start: string; end: string }>
    owner_phone: string | null
  }>(
    `select name, business_description, address, city, state, website, business_hours, owner_phone from tenants where id = $1`,
    [tenantId]
  )
  const tenant = rows.rows[0]
  if (!tenant) return 'Informações do negócio não encontradas.'

  const hoursText = formatBusinessHours(tenant.business_hours)
  const address = [tenant.address, tenant.city, tenant.state].filter(Boolean).join(', ')

  return [
    `🏢 *${tenant.name}*`,
    tenant.business_description ? `📋 ${tenant.business_description}` : '',
    hoursText ? `🕐 Horários: ${hoursText}` : '',
    address ? `📍 Endereço: ${address}` : '',
    tenant.website ? `🌐 Site: ${tenant.website}` : '',
    tenant.owner_phone ? `📞 Contato: ${tenant.owner_phone}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

export async function toolSendLocation(
  tenantId: string,
  conversationId: string,
  contactId: string,
  contactNumber: string,
  encryptionKey: string | null
): Promise<string> {
  const rows = await pool.query<{
    name: string
    address: string | null
    city: string | null
    state: string | null
    latitude: string | null
    longitude: string | null
  }>(`select name, address, city, state, latitude, longitude from tenants where id = $1`, [tenantId])
  const tenant = rows.rows[0]
  if (!tenant) return 'Informações do negócio não encontradas.'
  if (!tenant.latitude || !tenant.longitude) {
    return 'Localização exata não configurada pelo estabelecimento — use get_business_info para informar o endereço em texto.'
  }

  const address = [tenant.address, tenant.city, tenant.state].filter(Boolean).join(', ')

  try {
    const evo = await getEvolutionClient(tenantId, encryptionKey)
    await evo.sendLocation(contactNumber, Number(tenant.latitude), Number(tenant.longitude), tenant.name, address || undefined)
  } catch (err) {
    console.error('[toolSendLocation] Erro ao enviar localização:', err)
    return 'Erro ao enviar a localização.'
  }

  const content = `📍 Localização enviada${address ? `: ${address}` : ''}`
  const savedRes = await pool.query<{ id: string; created_at: Date }>(
    `insert into messages (tenant_id, conversation_id, contact_id, sender_type, content, content_type)
     values ($1, $2, $3, 'ai', $4, 'location') returning id, created_at`,
    [tenantId, conversationId, contactId, content]
  )
  const savedRow = savedRes.rows[0]
  if (savedRow) {
    await triggerEvent(conversationChannel(conversationId), 'message:new', {
      id: savedRow.id,
      sender_type: 'ai',
      content,
      content_type: 'location',
      media_url: null,
      created_at: savedRow.created_at.toISOString(),
      contact_id: contactId,
    })
  }

  return 'Localização enviada com sucesso.'
}

export interface ToolContext {
  tenantId: string
  conversationId: string
  contactId: string
  contactNumber: string
  agentId: string
  agentFollowUpDelayHours: number
  agentFollowUpMaxAttempts: number
  encryptionKey: string | null
}

export async function executeTool(
  ctx: ToolContext,
  toolName: string,
  input: Record<string, unknown>
): Promise<{ result: string; escalated: boolean }> {
  let result: string
  let escalated = false

  if (['search_products', 'search_services', 'send_product_image', 'send_more_product_images'].includes(toolName)) {
    const tenantResult = await pool.query<{ business_model: string }>(`select business_model from tenants where id = $1`, [ctx.tenantId])
    const rawBusinessModel = tenantResult.rows[0]?.business_model
    const businessModel = rawBusinessModel === 'service' || rawBusinessModel === 'fashion' ? rawBusinessModel : 'product'
    const invalidForMode =
      (businessModel === 'service' && ['search_products', 'send_product_image', 'send_more_product_images'].includes(toolName))
      || (businessModel !== 'service' && toolName === 'search_services')
    if (invalidForMode) {
      return { result: 'Ferramenta indisponível para o modelo desta empresa.', escalated: false }
    }
  }

  switch (toolName) {
    case 'search_products':
      result = await toolSearchProducts(ctx.tenantId, input)
      break
    case 'search_services':
      result = await toolSearchServices(ctx.tenantId, input)
      break
    case 'check_availability':
      result = await toolCheckAvailability(ctx.tenantId, input)
      break
    case 'book_appointment':
      result = await toolBookAppointment(ctx.tenantId, ctx.conversationId, ctx.contactId, input)
      break
    case 'cancel_appointment':
      result = await toolCancelAppointment(ctx.tenantId, input)
      break
    case 'escalate_to_human': {
      const escalation = await toolEscalateToHuman(ctx.tenantId, ctx.conversationId, input)
      result = escalation.result
      escalated = escalation.escalated
      break
    }
    case 'send_product_image':
      result = await toolSendProductImage(ctx.tenantId, ctx.conversationId, ctx.contactId, ctx.contactNumber, ctx.encryptionKey, input)
      break
    case 'send_more_product_images':
      result = await toolSendMoreProductImages(ctx.tenantId, ctx.conversationId, ctx.contactId, ctx.contactNumber, ctx.encryptionKey, input)
      break
    case 'get_business_info':
      result = await toolGetBusinessInfo(ctx.tenantId)
      break
    case 'send_location':
      result = await toolSendLocation(ctx.tenantId, ctx.conversationId, ctx.contactId, ctx.contactNumber, ctx.encryptionKey)
      break
    case 'schedule_follow_up':
      result = await toolScheduleFollowUp(
        ctx.tenantId,
        ctx.contactId,
        ctx.conversationId,
        ctx.agentId,
        ctx.agentFollowUpDelayHours,
        ctx.agentFollowUpMaxAttempts,
        input
      )
      break
    default:
      result = `Tool "${toolName}" não reconhecida.`
  }

  return { result, escalated }
}

// Reaproveitado no loop principal (process-message.ts) para o fallback de
// query corrigida e a extração de produtos com imagem.
export const AI_TOOLS_PRODUCT_IMAGE_REGEX = /📦 \*([^*]+)\*[\s\S]*?use send_product_image com id: ([a-f0-9-]{36})/g
