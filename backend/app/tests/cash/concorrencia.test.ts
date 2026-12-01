import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  asAdmin,
  callApi,
  chave,
  closeHarness,
  givenTenant,
  ownerPrisma,
  resetDatabase,
  type Caller,
  type TenantFixture,
} from './fixtures.js'

/**
 * O caixa sob repetição **simultânea** (docs/testes-integracao.md §4).
 * `caixa.test.ts` prova as mesmas regras em sequência.
 */

let fixture: TenantFixture
let admin: Caller

beforeEach(async () => {
  await resetDatabase()
  fixture = await givenTenant()
  admin = asAdmin(fixture)
})

afterAll(closeHarness)

function abrir(openingFloatCents = 10_000) {
  return callApi({ ...admin, method: 'POST', url: '/v1/cash/sessions', payload: { openingFloatCents } })
}

function sangria(amountCents: number) {
  return callApi({
    ...admin,
    method: 'POST',
    url: '/v1/cash/adjustments',
    payload: { type: 'WITHDRAWAL', amountCents, reason: 'Cofre' },
  })
}

function fechar(id: string, countedCents: number) {
  return callApi({
    ...admin,
    method: 'POST',
    url: `/v1/cash/sessions/${id}/close`,
    payload: { counts: [{ method: 'CASH', countedCents }] },
  })
}

async function racao(): Promise<string> {
  const produto = await callApi({
    ...admin,
    method: 'POST',
    url: '/v1/inventory/products',
    payload: { name: 'Ração 15 kg', kind: 'RETAIL', salePriceCents: 25_000 },
  })
  const id = produto.json().id as string
  await callApi({
    ...admin,
    method: 'POST',
    url: '/v1/inventory/entries',
    payload: { productId: id, quantity: '10', idempotencyKey: chave() },
  })
  return id
}

describe('o caixa, ao mesmo tempo', () => {
  it('quando duas recepcionistas abrem o caixa ao mesmo tempo, então um abre e o outro recebe 409', async () => {
    const respostas = await Promise.all([abrir(), abrir()])

    expect(respostas.map((r) => r.statusCode).sort()).toEqual([201, 409])
    expect(respostas.find((r) => r.statusCode === 409)?.json().code).toBe('ERR_CASH_003')
    expect(
      await ownerPrisma.cashSession.count({ where: { tenantId: fixture.tenantId, status: 'OPEN' } }),
    ).toBe(1)
  })

  it('quando duas sangrias que juntas passam do saldo chegam juntas, então só uma passa', async () => {
    await abrir(10_000)

    const respostas = await Promise.all([sangria(7_000), sangria(7_000)])

    expect(respostas.map((r) => r.statusCode).sort()).toEqual([201, 422])
    const saidas = await ownerPrisma.cashMovement.count({
      where: { tenantId: fixture.tenantId, type: 'WITHDRAWAL' },
    })
    expect(saidas).toBe(1)
  })

  it('quando o fechamento é clicado duas vezes juntas, então fecha uma vez', async () => {
    const sessao = (await abrir(0)).json()

    const respostas = await Promise.all([fechar(sessao.id, 0), fechar(sessao.id, 0)])

    expect(respostas.map((r) => r.statusCode).sort()).toEqual([200, 409])
    const trilha = await ownerPrisma.auditLog.count({
      where: { tenantId: fixture.tenantId, action: 'cash.closed' },
    })
    expect(trilha).toBe(1)
  })

  it('quando uma venda avulsa chega no instante do fechamento, então nunca grava num caixa já fechado', async () => {
    const sessao = (await abrir(0)).json()
    const produto = await racao()

    const [venda, fechamento] = await Promise.all([
      callApi({
        ...admin,
        method: 'POST',
        url: '/v1/inventory/sales',
        payload: {
          idempotencyKey: chave(),
          items: [{ productId: produto, quantity: '1' }],
          paymentMethod: 'CASH',
        },
      }),
      fechar(sessao.id, 0),
    ])

    const fechada = await ownerPrisma.cashSession.findUniqueOrThrow({ where: { id: sessao.id } })
    if (fechada.closedAt) {
      const entradas = await ownerPrisma.cashMovement.count({
        where: { sessionId: sessao.id, occurredAt: { gt: fechada.closedAt } },
      })
      expect(entradas).toBe(0)
    }
    // Se a venda entrou antes, o fechamento com contagem 0 não bate; se o fechamento
    // ganhou, a venda é recusada por falta de caixa.
    expect([venda.statusCode, fechamento.statusCode]).not.toEqual([201, 200])
  })
})
