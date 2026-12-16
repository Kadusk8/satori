import { describe, expect, it, vi } from 'vitest'

// O módulo real importa o banco e o cliente da Evolution; aqui só testamos as funções puras.
vi.mock('../db/index.js', () => ({ pool: {} }))
vi.mock('../shared/evolution-client.js', () => ({ getEvolutionClient: vi.fn() }))

const { diagnoseTenants, buildHealthReportEmail } = await import('./daily-health-report.js')

const NOW = new Date('2026-12-04T12:00:00Z')
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000)

function tenant(over: Partial<Parameters<typeof diagnoseTenants>[0][number]> = {}) {
  return { id: 't1', name: 'Loja', state: 'open', lastCustomerMessageAt: hoursAgo(1), recentCustomerMessages: 10, ...over }
}

describe('diagnoseTenants', () => {
  it('conectado e recebendo: sem problema', () => {
    expect(diagnoseTenants([tenant()], NOW)).toEqual([])
  })

  it('chave recusada (instância recriada): aponta a causa', () => {
    const [p] = diagnoseTenants([tenant({ state: 'unauthorized' })], NOW)
    expect(p.kind).toBe('unauthorized')
    expect(p.detail).toMatch(/recusou a chave/)
  })

  it('desconectado/deslogado: reporta o estado', () => {
    const [p] = diagnoseTenants([tenant({ state: 'close' })], NOW)
    expect(p.kind).toBe('disconnected')
    expect(p.detail).toMatch(/close/)
  })

  it('conectado mas sem mensagem de cliente há mais de 24h (webhook vazio): silent', () => {
    const [p] = diagnoseTenants([tenant({ lastCustomerMessageAt: hoursAgo(15 * 24 + 3) })], NOW)
    expect(p.kind).toBe('silent')
    expect(p.detail).toMatch(/há 15d 3h/)
  })

  it('silêncio em empresa que não costuma receber mensagem não é alarme', () => {
    expect(diagnoseTenants([tenant({ lastCustomerMessageAt: hoursAgo(72), recentCustomerMessages: 0 })], NOW)).toEqual([])
  })

  it('até 24h de silêncio é normal', () => {
    expect(diagnoseTenants([tenant({ lastCustomerMessageAt: hoursAgo(23) })], NOW)).toEqual([])
  })

  it('várias empresas: reporta só as com problema', () => {
    const out = diagnoseTenants(
      [tenant({ id: 'a' }), tenant({ id: 'b', state: 'unauthorized' }), tenant({ id: 'c', state: 'error' })],
      NOW,
    )
    expect(out.map((p) => [p.id, p.kind])).toEqual([
      ['b', 'unauthorized'],
      ['c', 'disconnected'],
    ])
  })
})

describe('buildHealthReportEmail', () => {
  it('lista as empresas com link e escapa o nome', () => {
    const { subject, html } = buildHealthReportEmail(
      [{ id: 'x1', name: '<b>Loja</b> ', kind: 'silent', detail: 'sem msgs' }],
      'https://satori.ia.br/',
    )
    expect(subject).toBe('⚠️ Satori: 1 empresa com problema no WhatsApp')
    expect(html).toContain('&lt;b&gt;Loja&lt;/b&gt;')
    expect(html).toContain('https://satori.ia.br/admin/tenants/x1')
  })

  it('plural no assunto', () => {
    const p = { id: 'a', name: 'A', kind: 'silent' as const, detail: '' }
    expect(buildHealthReportEmail([p, { ...p, id: 'b' }], 'https://x').subject).toMatch(/2 empresas/)
  })
})
