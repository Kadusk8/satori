'use client'

export const dynamic = 'force-dynamic'

import { useState, useCallback, useEffect } from 'react'
import { KanbanBoard } from '@/components/kanban/kanban-board'
import { ConversationDrawer } from '@/components/kanban/conversation-drawer'
import type { KanbanStage, KanbanConversation } from '@/components/kanban/types'
import { Filter, RefreshCw, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { listKanban, moveConversation, type KanbanViewer } from '@/lib/data/conversations'
import { updateAvailability, updateAiSalesMode } from '@/lib/actions/team'
import { isManager } from '@/lib/auth/permissions'
import { AI_SALES_MODES, AI_SALES_MODE_DESCRIPTIONS, AI_SALES_MODE_LABELS, normalizeAiSalesMode, type AiSalesModeSetting } from '@/lib/ai-sales-mode'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { getPusherClient, tenantChannel } from '@/lib/realtime/client'
import { useOnAppResume } from '@/lib/pwa/use-app-resume'
import { toast } from 'sonner'
import { isStaleDeploymentError, reloadForNewVersion } from '@/lib/pwa/app-version'

// ── Tipos do banco ────────────────────────────────────────────────────────────

interface DBConversation {
  id: string
  status: string
  priority: string
  last_message_at: string
  kanban_stage_id: string | null
  ai_agents: { name: string } | null
  contacts: { id: string; whatsapp_name: string | null; custom_name: string | null; whatsapp_number: string; notes: string | null }
  users: { id: string; full_name: string } | null
  messages: { content: string | null }[]
}

interface DBStage {
  id: string
  name: string
  slug: string
  color: string
  position: number
  is_closed: boolean
}

// ── Mappers ───────────────────────────────────────────────────────────────────

function mapConversation(row: DBConversation, stages: KanbanStage[]): KanbanConversation {
  const defaultStageId = stages.find((s) => s.slug === 'novo_lead')?.id ?? stages[0]?.id ?? ''
  return {
    id: row.id,
    kanbanStageId: row.kanban_stage_id ?? defaultStageId,
    status: row.status as KanbanConversation['status'],
    priority: (row.priority ?? 'normal') as KanbanConversation['priority'],
    lastMessageAt: row.last_message_at,
    contact: {
      id: row.contacts.id,
      name: row.contacts.custom_name ?? row.contacts.whatsapp_name ?? row.contacts.whatsapp_number,
      phone: row.contacts.whatsapp_number,
      notes: row.contacts.notes,
    },
    lastMessage: row.messages?.[0]?.content ?? undefined,
    aiAgentName: row.ai_agents?.name ?? undefined,
    assignedTo: row.users ? { id: row.users.id, name: row.users.full_name } : undefined,
  }
}

function mapStage(row: DBStage): KanbanStage {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    color: row.color,
    position: row.position,
    isClosed: row.is_closed,
  }
}

// ── Tipos de filtro ───────────────────────────────────────────────────────────

type FilterStatus = 'all' | 'ai_handling' | 'waiting_human' | 'human_handling'
type FilterPriority = 'all' | 'urgent' | 'high' | 'normal' | 'low'

// ── Componente principal ──────────────────────────────────────────────────────

export default function ConversationsPage() {
  const [stages, setStages] = useState<KanbanStage[]>([])
  const [conversations, setConversations] = useState<KanbanConversation[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [showFilters, setShowFilters] = useState(false)
  const [filterStatus, setFilterStatus] = useState<FilterStatus>('all')
  const [filterPriority, setFilterPriority] = useState<FilterPriority>('all')
  const [filterSearch, setFilterSearch] = useState('')
  const [selectedConversation, setSelectedConversation] = useState<KanbanConversation | null>(null)
  const [tenantId, setTenantId] = useState<string | null>(null)
  const [viewer, setViewer] = useState<KanbanViewer | null>(null)
  const [isTogglingAvailability, setIsTogglingAvailability] = useState(false)
  const [aiSalesMode, setAiSalesMode] = useState<AiSalesModeSetting | null>(null)
  const [isSavingAiSalesMode, setIsSavingAiSalesMode] = useState(false)

  // ── Carrega dados iniciais ────────────────────────────────────────────────

  const loadData = useCallback(async () => {
    try {
      const { stages: stagesData, conversations: convsData, tenantId: tid, viewer: viewerData, aiSalesMode: modeData } = await listKanban()
      setAiSalesMode(modeData)
      const mappedStages = stagesData.map(mapStage)
      setStages(mappedStages)
      setConversations(convsData.map((c) => mapConversation(c as unknown as DBConversation, mappedStages)))
      setTenantId(tid)
      setViewer(viewerData)
    } catch (err) {
      // App aberto desde antes do último deploy: recarrega pra pegar a versão nova.
      if (isStaleDeploymentError(err) && reloadForNewVersion()) return
      toast.error('Erro ao carregar o kanban: ' + (err instanceof Error ? err.message : 'erro'))
    }
  }, [])

  const handleToggleAvailability = useCallback(async (checked: boolean) => {
    if (!viewer) return
    setViewer((v) => (v ? { ...v, isAvailable: checked } : v))
    setIsTogglingAvailability(true)
    try {
      await updateAvailability(checked)
    } catch (err) {
      setViewer((v) => (v ? { ...v, isAvailable: !checked } : v))
      toast.error('Erro ao atualizar disponibilidade: ' + (err instanceof Error ? err.message : 'erro'))
    } finally {
      setIsTogglingAvailability(false)
    }
  }, [viewer])

  const handleChangeAiSalesMode = useCallback(async (value: unknown) => {
    const next = normalizeAiSalesMode(value)
    const previous = aiSalesMode
    setAiSalesMode(next)
    setIsSavingAiSalesMode(true)
    try {
      await updateAiSalesMode(next)
      toast.success(`Modo da IA: ${AI_SALES_MODE_LABELS[next]}`)
    } catch (err) {
      setAiSalesMode(previous)
      toast.error('Erro ao mudar o modo da IA: ' + (err instanceof Error ? err.message : 'erro'))
    } finally {
      setIsSavingAiSalesMode(false)
    }
  }, [aiSalesMode])

  useEffect(() => {
    setIsLoading(true)
    loadData().finally(() => setIsLoading(false))
  }, [loadData])

  // Eventos perdidos com o app em segundo plano (WebSocket derrubado pelo sistema).
  useOnAppResume(() => { void loadData() })

  // ── Realtime: qualquer mudança em conversas do tenant recarrega o kanban ──

  useEffect(() => {
    if (!tenantId) return
    const pusherClient = getPusherClient()

    if (!pusherClient) {
      // Sem Pusher configurado: polling leve a cada 8s mantém o kanban atualizado.
      const interval = setInterval(() => { loadData() }, 8000)
      return () => clearInterval(interval)
    }

    const channel = pusherClient.subscribe(tenantChannel(tenantId))
    const handler = () => { loadData() }
    channel.bind('conversation:changed', handler)

    return () => {
      channel.unbind('conversation:changed', handler)
      pusherClient.unsubscribe(tenantChannel(tenantId))
    }
  }, [tenantId, loadData])

  // ── Mover card (drag & drop) ──────────────────────────────────────────────

  const handleMoveCard = useCallback(async (conversationId: string, newStageId: string) => {
    setConversations((prev) =>
      prev.map((c) => (c.id === conversationId ? { ...c, kanbanStageId: newStageId } : c))
    )
    try {
      await moveConversation(conversationId, newStageId)
    } catch (err) {
      toast.error('Erro ao mover card: ' + (err instanceof Error ? err.message : 'erro'))
    }
  }, [])

  // ── Refresh manual ────────────────────────────────────────────────────────

  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true)
    await loadData()
    setIsRefreshing(false)
  }, [loadData])

  // ── Filtros ───────────────────────────────────────────────────────────────

  const filteredConversations = conversations.filter((c) => {
    if (filterStatus !== 'all' && c.status !== filterStatus) return false
    if (filterPriority !== 'all' && c.priority !== filterPriority) return false
    if (filterSearch) {
      const q = filterSearch.toLowerCase()
      if (
        !c.contact.name.toLowerCase().includes(q) &&
        !c.contact.phone.includes(q) &&
        !(c.lastMessage ?? '').toLowerCase().includes(q)
      ) return false
    }
    return true
  })

  const activeCount = conversations.filter((c) => c.status !== 'closed').length
  const waitingCount = conversations.filter((c) => c.status === 'waiting_human').length
  const hasActiveFilters = filterStatus !== 'all' || filterPriority !== 'all' || filterSearch !== ''

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="flex items-center justify-between px-8 py-5 border-b bg-background shrink-0">
        <div>
          <h1 className="text-xl font-bold">CRM</h1>
          <p className="text-muted-foreground text-sm mt-0.5">
            {activeCount} ativas ·{' '}
            <span className={waitingCount > 0 ? 'text-amber-600 font-medium' : ''}>
              {waitingCount} aguardando atendimento
            </span>
            {hasActiveFilters && (
              <span className="ml-2 text-xs text-primary">
                · mostrando {filteredConversations.length} filtradas
              </span>
            )}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {viewer && isManager(viewer.role) && aiSalesMode && (
            <label
              className="flex items-center gap-2 text-sm font-medium"
              title={AI_SALES_MODE_DESCRIPTIONS[aiSalesMode]}
            >
              <span className="text-muted-foreground">Modo da IA</span>
              <Select value={aiSalesMode} onValueChange={handleChangeAiSalesMode} disabled={isSavingAiSalesMode}>
                <SelectTrigger className="h-8 w-[170px]">
                  <SelectValue>{(v: unknown) => AI_SALES_MODE_LABELS[normalizeAiSalesMode(v)]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {AI_SALES_MODES.map((m) => (
                    <SelectItem key={m} value={m}>
                      <div className="flex flex-col">
                        <span>{AI_SALES_MODE_LABELS[m]}</span>
                        <span className="text-xs text-muted-foreground max-w-[260px] whitespace-normal">{AI_SALES_MODE_DESCRIPTIONS[m]}</span>
                      </div>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          )}
          {viewer && (
            <label className="flex items-center gap-2 text-sm font-medium cursor-pointer select-none">
              <span className={viewer.isAvailable ? 'text-emerald-600' : 'text-muted-foreground'}>
                {viewer.isAvailable ? 'Online' : 'Offline'}
              </span>
              <Switch
                checked={viewer.isAvailable}
                onCheckedChange={handleToggleAvailability}
                disabled={isTogglingAvailability}
              />
            </label>
          )}
          <Button
            variant={showFilters ? 'default' : 'outline'}
            size="sm"
            className="gap-2"
            onClick={() => setShowFilters((v) => !v)}
          >
            <Filter className="h-4 w-4" />
            Filtrar
            {hasActiveFilters && (
              <span className="ml-1 h-4 w-4 rounded-full bg-primary-foreground text-primary text-[10px] flex items-center justify-center font-bold">
                !
              </span>
            )}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="gap-2"
            onClick={handleRefresh}
            disabled={isRefreshing}
          >
            <RefreshCw className={`h-4 w-4 ${isRefreshing ? 'animate-spin' : ''}`} />
            Atualizar
          </Button>
        </div>
      </div>

      {/* Painel de filtros */}
      {showFilters && (
        <div className="flex items-center gap-4 px-8 py-3 border-b bg-muted/30 shrink-0 flex-wrap">
          {/* Busca */}
          <div className="relative">
            <input
              type="text"
              placeholder="Buscar por nome, telefone ou mensagem..."
              value={filterSearch}
              onChange={(e) => setFilterSearch(e.target.value)}
              className="h-8 text-sm rounded-md border bg-background px-3 pr-8 outline-none focus:ring-1 focus:ring-primary w-72"
            />
            {filterSearch && (
              <button
                onClick={() => setFilterSearch('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Status */}
          <div className="flex items-center gap-1">
            <span className="text-xs text-muted-foreground mr-1">Status:</span>
            {(['all', 'ai_handling', 'waiting_human', 'human_handling'] as FilterStatus[]).map((s) => (
              <button
                key={s}
                onClick={() => setFilterStatus(s)}
                className={`text-xs px-2 py-1 rounded-md border transition-colors ${
                  filterStatus === s
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'bg-background border-border hover:bg-muted'
                }`}
              >
                {s === 'all' ? 'Todos' : s === 'ai_handling' ? 'IA' : s === 'waiting_human' ? 'Aguardando' : 'Humano'}
              </button>
            ))}
          </div>

          {/* Prioridade */}
          <div className="flex items-center gap-1">
            <span className="text-xs text-muted-foreground mr-1">Prioridade:</span>
            {(['all', 'urgent', 'high', 'normal', 'low'] as FilterPriority[]).map((p) => (
              <button
                key={p}
                onClick={() => setFilterPriority(p)}
                className={`text-xs px-2 py-1 rounded-md border transition-colors ${
                  filterPriority === p
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'bg-background border-border hover:bg-muted'
                }`}
              >
                {p === 'all' ? 'Todas' : p === 'urgent' ? 'Urgente' : p === 'high' ? 'Alta' : p === 'normal' ? 'Normal' : 'Baixa'}
              </button>
            ))}
          </div>

          {/* Limpar filtros */}
          {hasActiveFilters && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-xs gap-1 text-muted-foreground"
              onClick={() => { setFilterStatus('all'); setFilterPriority('all'); setFilterSearch('') }}
            >
              <X className="h-3 w-3" />
              Limpar
            </Button>
          )}
        </div>
      )}

      {/* Kanban */}
      <div className="flex-1 overflow-hidden px-8 py-6">
        {isLoading ? (
          <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
            Carregando conversas...
          </div>
        ) : stages.length === 0 ? (
          <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
            Nenhum estágio configurado. Configure o kanban nas configurações.
          </div>
        ) : (
          <KanbanBoard
            stages={stages}
            conversations={filteredConversations}
            onMoveCard={handleMoveCard}
            onCardClick={setSelectedConversation}
          />
        )}
      </div>

      <ConversationDrawer
        conversation={selectedConversation}
        onClose={() => setSelectedConversation(null)}
        isManager={viewer ? viewer.role !== 'operator' : false}
      />
    </div>
  )
}
