import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { createManualEntry, reverseEntry } from '../../src/modules/ledger/entries.js'
import { recordPayment } from '../../src/modules/ledger/payments.js'
import {
  actorOf,
  asAdmin,
  asReceptionist,
  balanceOf,
  callApi,
  closeHarness,
  getApp,
  givenTenant,
  givenTutor,
  ownerPrisma,
  resetDatabase,
  type TenantFixture,
} from './fixtures.js'

const { setTutorBillingPort } = await import('../../src/modules/ledger/tutor-billing-port.js')
type TutorBillingPort = import('../../src/modules/ledger/tutor-billing-port.js').TutorBillingPort
const { setLedgerMessagingPort } = await import('../../src/modules/ledger/messaging-port.js')

/**
 * Dinheiro do tutor sob repetição **simultânea** (docs/testes-integracao.md §2 e §3).
 * As suítes `cobranca-online` e `payments` provam a repetição em sequência.
 */

const CHAVE = '$aact_chave_de_teste_do_petshop_0001'

let tenant: TenantFixture
let tutorId: string
let checkouts: number
let tokenDoWebhook: string

beforeEach(async () => {
  await resetDatabase()
  checkouts = 0
  tokenDoWebhook = ''
  const port: TutorBillingPort = {
    async validate() {
      return true
    },
    async registerWebhook(_key, _env, input) {
      tokenDoWebhook = input.authToken
      return { webhookId: 'wh_1' }
    },
    async removeWebhook() {},
    async createCheckout() {
      checkouts += 1
      // Um Asaas de verdade demora: é na espera que a segunda requisição entra.
      await new Promise((r) => setTimeout(r, 50))
      return {
        checkoutId: `chk_${checkouts}`,
        url: `https://sandbox.asaas.com/checkoutSession/show?id=chk_${checkouts}`,
      }
    },
  }
  setTutorBillingPort(port)
  setLedgerMessagingPort({ sendChargeLink: async () => true })
  tenant = await givenTenant()
  tutorId = await givenTutor(tenant)
})

afterAll(async () => {
  setTutorBillingPort(null)
  setLedgerMessagingPort(null)
  await closeHarness()
})

async function conectar() {
  await callApi({
    ...asAdmin(tenant),
    method: 'PUT',
    url: '/v1/billing-settings/asaas',
    payload: { apiKey: CHAVE, environment: 'SANDBOX' },
  })
}

async function dever(amountCents: number) {
  await createManualEntry(
    actorOf(tenant),
    {
      tutorId,
      direction: 'DEBIT',
      amountCents,
      category: 'SERVICE',
      description: 'Banho',
      occurredAt: new Date(Date.now() - 86_400_000).toISOString(),
      idempotencyKey: randomUUID(),
    },
    { canCredit: true },
  )
}

async function gerar() {
  return callApi({
    ...(await asReceptionist(tenant)),
    method: 'POST',
    url: `/v1/ledger/accounts/${tutorId}/charges`,
    payload: {},
  })
}

async function webhook(payload: Record<string, unknown>) {
  const app = await getApp()
  return app.inject({
    method: 'POST',
    url: '/internal/v1/asaas/tutor-webhook',
    headers: { 'asaas-access-token': tokenDoWebhook },
    payload,
  })
}

describe('a cobrança online do tutor, ao mesmo tempo', () => {
  it('quando o link é pedido duas vezes ao mesmo tempo, então existe um checkout e uma cobrança', async () => {
    await conectar()
    await dever(15000)

    await Promise.all([gerar(), gerar()])

    expect(checkouts).toBe(1)
    expect(await ownerPrisma.tutorCharge.count({ where: { tenantId: tenant.tenantId } })).toBe(1)
  })

  it('quando CONFIRMED e RECEIVED do mesmo pagamento chegam juntos, então grava um pagamento e um recibo', async () => {
    await conectar()
    await dever(15000)
    const { charge } = (await gerar()).json()
    const payment = { id: 'pay_123', externalReference: charge.id, billingType: 'PIX' }

    await Promise.all([
      webhook({ event: 'PAYMENT_CONFIRMED', payment }),
      webhook({ event: 'PAYMENT_RECEIVED', payment }),
    ])

    expect(await ownerPrisma.payment.count({ where: { tenantId: tenant.tenantId } })).toBe(1)
    expect(await ownerPrisma.receipt.count({ where: { tenantId: tenant.tenantId } })).toBe(1)
    expect(await balanceOf(tenant, tutorId)).toBe(0)
  })

  it('quando a baixa online chega junto com o mesmo valor no balcão, então os dois entram e sobra crédito', async () => {
    await conectar()
    await dever(15000)
    const { charge } = (await gerar()).json()

    await Promise.all([
      webhook({
        event: 'PAYMENT_RECEIVED',
        payment: { id: 'pay_online', externalReference: charge.id, billingType: 'PIX' },
      }),
      recordPayment(actorOf(tenant), {
        tutorId,
        amountCents: 15000,
        method: 'CASH',
        receivedAt: new Date().toISOString(),
        idempotencyKey: randomUUID(),
      }),
    ])

    expect(await ownerPrisma.payment.count({ where: { tenantId: tenant.tenantId } })).toBe(2)
    expect(await balanceOf(tenant, tutorId)).toBe(15000)
  })

  it('quando o saldo foi quitado no balcão antes do tutor pagar o link, então o pagamento online entra como crédito', async () => {
    await conectar()
    await dever(15000)
    const { charge } = (await gerar()).json()
    await recordPayment(actorOf(tenant), {
      tutorId,
      amountCents: 15000,
      method: 'CASH',
      receivedAt: new Date().toISOString(),
      idempotencyKey: randomUUID(),
    })

    const response = await webhook({
      event: 'PAYMENT_RECEIVED',
      payment: { id: 'pay_tarde', externalReference: charge.id, billingType: 'PIX' },
    })

    expect(response.statusCode).toBe(200)
    expect(await balanceOf(tenant, tutorId)).toBe(15000)
  })
})

describe('o pagamento no balcão, ao mesmo tempo', () => {
  async function pagar(payload: Record<string, unknown>) {
    return callApi({ method: 'POST', url: '/v1/payments', ...asAdmin(tenant), payload })
  }

  it('quando dois pagamentos com a mesma Idempotency-Key chegam juntos, então grava um e os dois trazem o mesmo id', async () => {
    await dever(15000)
    const payload = {
      tutorId,
      amountCents: 15000,
      method: 'PIX_MANUAL',
      receivedAt: new Date().toISOString(),
      idempotencyKey: randomUUID(),
    }

    const [a, b] = await Promise.all([pagar(payload), pagar(payload)])

    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201])
    expect(a.json().id).toBe(b.json().id)
    expect(await ownerPrisma.payment.count({ where: { tenantId: tenant.tenantId } })).toBe(1)
  })

  it('quando a mesma chave chega com outro valor, então recusa e não grava', async () => {
    await dever(15000)
    const idempotencyKey = randomUUID()
    const base = {
      tutorId,
      method: 'PIX_MANUAL',
      receivedAt: new Date().toISOString(),
      idempotencyKey,
    }
    await pagar({ ...base, amountCents: 15000 })

    const response = await pagar({ ...base, amountCents: 9000 })

    expect([409, 422]).toContain(response.statusCode)
    expect(await ownerPrisma.payment.count({ where: { tenantId: tenant.tenantId } })).toBe(1)
  })

  it('quando dois estornos do mesmo pagamento chegam juntos, então só um estorna', async () => {
    await dever(15000)
    const payment = await recordPayment(actorOf(tenant), {
      tutorId,
      amountCents: 15000,
      method: 'PIX_MANUAL',
      receivedAt: new Date().toISOString(),
      idempotencyKey: randomUUID(),
    })
    const estornar = (reason: string) =>
      callApi({
        method: 'POST',
        url: `/v1/payments/${payment.paymentId}/reverse`,
        ...asAdmin(tenant),
        payload: { reason },
      })

    const respostas = await Promise.all([estornar('Primeiro clique'), estornar('Segundo clique')])

    expect(respostas.map((r) => r.statusCode).sort()).toEqual([200, 409])
    expect(await balanceOf(tenant, tutorId)).toBe(-15000)
  })
})

describe('o estorno de lançamento, ao mesmo tempo', () => {
  it('quando dois estornos do mesmo lançamento chegam juntos, então só um estorna', async () => {
    const { entryId } = await createManualEntry(
      actorOf(tenant),
      {
        tutorId,
        direction: 'DEBIT',
        amountCents: 15000,
        category: 'SERVICE',
        description: 'Banho',
        occurredAt: new Date(Date.now() - 86_400_000).toISOString(),
        idempotencyKey: randomUUID(),
      },
      { canCredit: true },
    )
    // A função da rota, e não a rota: a requisição HTTP fica parada antes do banco
    // enquanto a trava está segura, e a corrida nunca se forma.
    const estornar = (reason: string) =>
      reverseEntry(actorOf(tenant), entryId, reason).then(
        () => 'ESTORNOU',
        (error: { code?: string }) => {
          if (error.code === 'ERR_LEDGER_004') return 'JA_ESTORNADO'
          throw error
        },
      )

    /**
     * A corrida é forçada: uma conexão à parte segura a conta do tutor até os dois
     * estornos já terem lido o lançamento como POSTED e estarem parados na trava da
     * conta — o intervalo em que o código antigo deixava os dois passarem.
     */
    let pedidos: Promise<Awaited<ReturnType<typeof estornar>>[]> = Promise.resolve([])
    await ownerPrisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM ledger_accounts WHERE tutor_id = ${tutorId}::uuid FOR UPDATE`
        pedidos = Promise.all([estornar('Primeiro clique'), estornar('Segundo clique')])
        for (let i = 0; i < 30; i += 1) {
          const [linha] = await ownerPrisma.$queryRaw<{ esperando: number }[]>`
            SELECT count(*)::int AS esperando FROM pg_stat_activity
             WHERE wait_event_type = 'Lock' AND query ILIKE '%ledger_accounts%'`
          if ((linha?.esperando ?? 0) >= 2) break
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      },
      { timeout: 10_000 },
    )
    const respostas = await pedidos

    expect(respostas.sort()).toEqual(['ESTORNOU', 'JA_ESTORNADO'])
    expect(await ownerPrisma.ledgerEntry.count({ where: { reversesEntryId: entryId } })).toBe(1)
    expect(await balanceOf(tenant, tutorId)).toBe(0)
  })
})
