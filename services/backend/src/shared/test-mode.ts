// Modo de teste por tenant: enquanto a variável de ambiente AI_TEST_ONLY estiver definida, a IA
// (respostas e follow-ups) só atende os números listados para aquele tenant — os demais contatos
// ficam sem resposta automática. Formato: "<tenantId>=<telefone>[,<telefone>];<tenantId>=...".
// Remover a variável encerra o modo de teste. Compara pelos últimos 8 dígitos, pra tolerar o
// 55 e o 9º dígito.

function lastDigits(phone: string): string {
  return phone.replace(/\D/g, '').slice(-8)
}

export function isBlockedByTestMode(
  tenantId: string,
  contactPhone: string | null | undefined,
  config: string | undefined = process.env.AI_TEST_ONLY
): boolean {
  if (!config) return false
  for (const entry of config.split(';')) {
    const [id, phones] = entry.split('=')
    if (id?.trim() !== tenantId || !phones) continue
    const allowed = phones.split(',').map(lastDigits).filter((d) => d.length === 8)
    if (allowed.length === 0) return false
    return !allowed.includes(lastDigits(contactPhone ?? ''))
  }
  return false
}
