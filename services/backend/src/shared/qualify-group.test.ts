import { describe, expect, it } from 'vitest'
import { classifyGroupAnswer, detectGroupInfo, qualifyReplyInsteadOfEscalation, shouldSendGroupInvite, type QualifyHistoryMessage } from './qualify-group.js'

const ai = (content: string): QualifyHistoryMessage => ({ sender_type: 'ai', content, content_type: 'text' })
const cli = (content: string | null, content_type = 'text'): QualifyHistoryMessage => ({ sender_type: 'customer', content, content_type })

const ASK = 'Você já está no nosso grupo de clientes do WhatsApp?'
const PHOTO = 'Envie as fotos dos produtos desejados, identificando a cor e a numeração de cada um 😊'
const INVITE = 'Acesse este link para entrar no nosso grupo: https://chat.whatsapp.com/ABC'

describe('classifyGroupAnswer', () => {
  it.each([
    ['Sim', 'in'],
    ['Sim!', 'in'],
    ['sim, faz tempo', 'in'],
    ['Já', 'in'],
    ['Já estou no grupo', 'in'],
    ['To sim', 'in'],
    ['Ainda não né', 'out'],
    ['ainda n', 'out'],
    ['Não', 'out'],
    ['nao', 'out'],
    ['n', 'out'],
  ])('%s → %s', (text, expected) => {
    expect(classifyGroupAnswer(text)).toBe(expected)
  })

  it.each(['Meninos 6 anos 3 anos 2 anos', 'São quantas peças no atacado ?', 'Sério?', 'Atacado', 'Simone aqui'])('%s não responde', (text) => {
    expect(classifyGroupAnswer(text)).toBeNull()
  })
})

describe('detectGroupInfo', () => {
  it('pula mensagem que não responde e usa o "Sim" seguinte (caso real: link enviado pra quem estava no grupo)', () => {
    const info = detectGroupInfo([ai('Você quer comprar no varejo ou no atacado?'), cli('Atacado'), ai(ASK), cli('Meninos\n6 anos\n3 anos'), cli('Sim')])
    expect(info).toEqual({ status: 'in', photoRequestSent: false, inviteSent: false })
  })

  it('cliente fora do grupo depois de uma pergunta solta', () => {
    const info = detectGroupInfo([ai(ASK), cli('São quantas peças no atacado ?'), cli('Ainda não né')])
    expect(info.status).toBe('out')
  })

  it('pedido de fotos já enviado implica cliente no grupo', () => {
    const info = detectGroupInfo([ai('Oi! Varejo ou atacado?'), cli('Sim'), ai('Envie a foto, com a opção de cor, idade e quantidade 😊'), cli('Minha compra foi online')])
    expect(info.status).toBe('in')
    expect(info.photoRequestSent).toBe(true)
  })

  it('reconhece o texto configurado de pedido de fotos', () => {
    expect(detectGroupInfo([ai(ASK), cli('Sim'), ai(PHOTO)], PHOTO).photoRequestSent).toBe(true)
  })

  it('marca convite já enviado', () => {
    expect(detectGroupInfo([ai(ASK), cli('não'), ai(`${INVITE}\n\nShow!`)]).inviteSent).toBe(true)
  })

  it('cliente que disse espontaneamente que está no grupo', () => {
    expect(detectGroupInfo([ai('Oi!'), cli('Já estou no grupo')]).status).toBe('in')
  })

  it('sem pergunta nem resposta → unknown', () => {
    expect(detectGroupInfo([ai('Oi!'), cli('quero ver as peças')]).status).toBe('unknown')
  })
})

describe('shouldSendGroupInvite', () => {
  const base = { photoRequestSent: false, inviteSent: false }
  it('cliente no grupo nunca recebe link, mesmo com SEM_GRUPO', () => {
    expect(shouldSendGroupInvite({ ...base, status: 'in' }, 'SEM_GRUPO: atacado')).toBe(false)
  })
  it('cliente fora do grupo recebe link mesmo sem SEM_GRUPO no motivo', () => {
    expect(shouldSendGroupInvite({ ...base, status: 'out' }, 'escalada automática')).toBe(true)
  })
  it('sem resposta clara segue o SEM_GRUPO da IA', () => {
    expect(shouldSendGroupInvite({ ...base, status: 'unknown' }, 'SEM_GRUPO')).toBe(true)
    expect(shouldSendGroupInvite({ ...base, status: 'unknown' }, 'FRETE')).toBe(false)
  })
  it('não reenvia convite', () => {
    expect(shouldSendGroupInvite({ ...base, status: 'out', inviteSent: true }, 'SEM_GRUPO')).toBe(false)
  })
})

describe('qualifyReplyInsteadOfEscalation', () => {
  const inGroup = { status: 'in' as const, photoRequestSent: false, inviteSent: false }
  it('pergunta de frete responde com o texto de frete', () => {
    expect(qualifyReplyInsteadOfEscalation({ lastCustomerText: 'Teria como ver o valor do frete ?', info: { ...inGroup, photoRequestSent: true }, freightMessage: 'FRETE', inGroupMessage: PHOTO })).toBe('FRETE')
  })
  it('cliente no grupo sem pedido de fotos recebe o pedido de fotos', () => {
    expect(qualifyReplyInsteadOfEscalation({ lastCustomerText: 'Sim', info: inGroup, inGroupMessage: PHOTO })).toBe(PHOTO)
  })
  it('depois do pedido de fotos, encaminha normalmente', () => {
    expect(qualifyReplyInsteadOfEscalation({ lastCustomerText: 'essa preta 10 anos', info: { ...inGroup, photoRequestSent: true }, inGroupMessage: PHOTO })).toBeNull()
  })
  it('pedido explícito de vendedora nunca é segurado', () => {
    expect(qualifyReplyInsteadOfEscalation({ lastCustomerText: 'quero falar com a vendedora sobre o frete', info: inGroup, inGroupMessage: PHOTO, freightMessage: 'FRETE' })).toBeNull()
  })
})
