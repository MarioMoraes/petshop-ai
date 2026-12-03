import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  setBillingProviderPort,
  type BillingProviderPort,
} from '../../src/modules/subscription/asaas-port.js'
import { runSuspendOverdueOnce } from '../../src/modules/subscription/overdue.js'
import {
  callApi,
  callPublic,
  closeHarness,
  ownerPrisma,
  resetDatabase,
  seedMember,
  seedTenant,
  type Caller,
  type SeededTenant,
} from '../harness.js'

/**
 * Camada comercial, fatia 4 — a assinatura pelo Asaas.
 *
 * O Asaas é dublado na porta: estes testes provam o que o produto faz com o que o
 * provedor responde e com o que o webhook conta, e não a API do provedor — essa é
 * conferida no sandbox.
 */

const TOKEN = 'asaas-webhook-token-de-teste'
process.env.ASAAS_WEBHOOK_TOKEN = TOKEN

const CPF = '52998224725'
const DIA = 24 * 60 * 60 * 1000

interface Chamadas {
  customers: number
  pix: Array<{ valueCents: number; cycle: string; externalReference: string }>
  checkouts: Array<{ valueCents: number; cycle: string; externalReference: string }>
  updates: Array<{ subscriptionId: string; valueCents: number; updatePendingPayments: boolean }>
  charges: Array<{ valueCents: number; externalReference: string }>
  cycles: Array<{ subscriptionId: string; cycle: string; valueCents: number }>
  cancels: string[]
}

let chamadas: Chamadas
/** O estado do lado do Asaas: o que ele guardou, tenha a resposta chegado ou não. */
let clientesNoAsaas: Map<string, string>
let assinaturasAtivas: Array<{ id: string; ref: string }>
/** Simula a resposta perdida: o Asaas grava e a chamada falha. */
let perderResposta: 'customer' | 'pix' | null = null
let configurado = true
let tenant: SeededTenant
let admin: Caller
let sequencia = 0

function dublarAsaas(): void {
  chamadas = {
    customers: 0,
    pix: [],
    checkouts: [],
    updates: [],
    charges: [],
    cycles: [],
    cancels: [],
  }
  const porta: BillingProviderPort = {
    configured: () => configurado,
    async createCustomer(input) {
      chamadas.customers += 1
      const id = `cus_${++sequencia}`
      clientesNoAsaas.set(input.externalReference, id)
      if (perderResposta === 'customer') throw new Error('timeout')
      return { customerId: id }
    },
    async findCustomerByReference(ref) {
      const id = clientesNoAsaas.get(ref)
      return id ? { customerId: id } : null
    },
    async listActiveSubscriptionsByReference(ref) {
      return assinaturasAtivas.filter((sub) => sub.ref === ref).map((sub) => sub.id)
    },
    async createPixSubscription(input) {
      chamadas.pix.push(input)
      const id = `sub_${++sequencia}`
      assinaturasAtivas.push({ id, ref: input.externalReference })
      if (perderResposta === 'pix') throw new Error('timeout')
      return { subscriptionId: id, paymentUrl: `https://sandbox.asaas.com/i/${id}` }
    },
    async createCardCheckout(input) {
      chamadas.checkouts.push(input)
      const id = `chk_${++sequencia}`
      return { checkoutId: id, url: `https://sandbox.asaas.com/checkout/${id}` }
    },
    async createCharge(input) {
      chamadas.charges.push(input)
      const id = `pay_${++sequencia}`
      return { paymentId: id, paymentUrl: `https://sandbox.asaas.com/i/${id}` }
    },
    async updateSubscriptionValue(subscriptionId, valueCents, options) {
      chamadas.updates.push({
        subscriptionId,
        valueCents,
        updatePendingPayments: options.updatePendingPayments,
      })
    },
    async updateSubscriptionCycle(subscriptionId, cycle, valueCents) {
      chamadas.cycles.push({ subscriptionId, cycle, valueCents })
    },
    async cancelSubscription(subscriptionId) {
      chamadas.cancels.push(subscriptionId)
      assinaturasAtivas = assinaturasAtivas.filter((sub) => sub.id !== subscriptionId)
    },
  }
  clientesNoAsaas = new Map()
  assinaturasAtivas = []
  perderResposta = null
  setBillingProviderPort(porta)
}

beforeEach(async () => {
  await resetDatabase()
  configurado = true
  dublarAsaas()
  tenant = await seedTenant('petshop-assina', 'TRIAL')
  const membro = await seedMember(tenant.tenantId, 'TENANT_ADMIN')
  admin = { clerkUserId: membro.clerkUserId, clerkOrgId: tenant.clerkOrgId }
})

afterAll(async () => {
  setBillingProviderPort(null)
  await closeHarness()
})

function assinar(body: Record<string, unknown>) {
  return callApi({ ...admin, method: 'POST', url: '/v1/subscription/checkout', payload: body })
}

let eventos = 0
function webhook(body: Record<string, unknown>, token = TOKEN) {
  return callPublic({
    method: 'POST',
    url: '/internal/v1/asaas/webhook',
    headers: { 'asaas-access-token': token },
    payload: { id: `evt_${++eventos}`, ...body },
  })
}

async function linha() {
  return ownerPrisma.tenantSubscription.findUnique({ where: { tenantId: tenant.tenantId } })
}

async function conta() {
  return ownerPrisma.tenant.findUnique({ where: { id: tenant.tenantId } })
}

describe('começar a assinatura', () => {
  it('PIX: cria cliente e assinatura com o preço do catálogo, e não muda nada antes de pagar', async () => {
    const response = await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })

    expect(response.statusCode).toBe(201)
    expect(response.json().paymentUrl).toMatch(/^https:\/\/sandbox\.asaas\.com\/i\//)
    expect(chamadas.customers).toBe(1)
    expect(chamadas.pix).toEqual([
      expect.objectContaining({ valueCents: 29_900, externalReference: tenant.tenantId }),
    ])

    expect(await linha()).toMatchObject({ plan: 'PRO', method: 'PIX', status: 'PENDING' })
    // Escolher não é pagar.
    expect(await conta()).toMatchObject({ plan: 'STARTER', status: 'TRIAL' })
  })

  it('cartão: passa pelo checkout, sem cliente criado por nós', async () => {
    const response = await assinar({ plan: 'STARTER', method: 'CREDIT_CARD', cpfCnpj: CPF })

    expect(response.statusCode).toBe(201)
    expect(chamadas.customers).toBe(0)
    expect(chamadas.checkouts).toEqual([expect.objectContaining({ valueCents: 14_900 })])
    expect((await linha())?.providerCheckoutId).toMatch(/^chk_/)
  })

  it('recomeçar desfaz a assinatura PIX pendente no Asaas', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    const anterior = (await linha())?.providerSubscriptionId

    await assinar({ plan: 'PRO', method: 'CREDIT_CARD', cpfCnpj: CPF })

    expect(chamadas.cancels).toEqual([anterior])
    expect(await linha()).toMatchObject({ method: 'CREDIT_CARD', providerSubscriptionId: null })
  })

  it('quando a resposta do cliente se perde, então a nova tentativa reaproveita o cliente', async () => {
    perderResposta = 'customer'
    expect(
      (await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })).statusCode,
    ).toBeGreaterThanOrEqual(500)
    perderResposta = null

    expect((await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })).statusCode).toBe(201)
    expect(chamadas.customers).toBe(1)
    expect((await linha())?.providerCustomerId).toBe(clientesNoAsaas.get(tenant.tenantId))
  })

  it('quando a resposta da assinatura se perde, então a órfã é cancelada antes da nova', async () => {
    perderResposta = 'pix'
    expect(
      (await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })).statusCode,
    ).toBeGreaterThanOrEqual(500)
    const orfa = assinaturasAtivas[0]!.id
    perderResposta = null

    expect((await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })).statusCode).toBe(201)
    expect(chamadas.cancels).toEqual([orfa])
    expect(assinaturasAtivas).toHaveLength(1)
    expect((await linha())?.providerSubscriptionId).toBe(assinaturasAtivas[0]!.id)
  })

  it('a assinatura de outro estabelecimento não é tocada', async () => {
    assinaturasAtivas.push({ id: 'sub_de_outro', ref: 'outro-tenant' })
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    expect(chamadas.cancels).toEqual([])
  })

  it('recusa Enterprise, documento inválido e instalação sem Asaas', async () => {
    expect((await assinar({ plan: 'ENTERPRISE', method: 'PIX', cpfCnpj: CPF })).statusCode).toBe(
      422,
    )
    expect((await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: '11111111111' })).statusCode).toBe(
      422,
    )
    expect((await assinar({ plan: 'PRO', method: 'BOLETO', cpfCnpj: CPF })).statusCode).toBe(422)

    configurado = false
    const semAsaas = await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    expect(semAsaas.statusCode).toBe(503)
    expect(semAsaas.json().code).toBe('ERR_SUB_004')
  })

  it('a recepção não assina', async () => {
    const recepcao = await seedMember(tenant.tenantId, 'RECEPTIONIST')
    const response = await callApi({
      clerkUserId: recepcao.clerkUserId,
      clerkOrgId: tenant.clerkOrgId,
      method: 'POST',
      url: '/v1/subscription/checkout',
      payload: { plan: 'PRO', method: 'PIX', cpfCnpj: CPF },
    })
    expect(response.statusCode).toBe(403)
  })

  it('com o teste vencido, assinar continua possível', async () => {
    await ownerPrisma.tenant.update({
      where: { id: tenant.tenantId },
      data: { status: 'TRIAL_EXPIRED' },
    })
    expect((await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })).statusCode).toBe(201)
  })
})

describe('o webhook', () => {
  it('sem o token certo, recusa e não toca em nada', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    const row = await linha()

    const response = await webhook(
      { event: 'PAYMENT_RECEIVED', payment: { customer: row!.providerCustomerId } },
      'token-errado',
    )

    expect(response.statusCode).toBe(401)
    expect((await linha())?.status).toBe('PENDING')
  })

  it('PIX pago: o plano contratado entra em vigor e o teste vira conta ativa', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    const row = await linha()

    const response = await webhook({
      event: 'PAYMENT_CONFIRMED',
      payment: { customer: row!.providerCustomerId, subscription: row!.providerSubscriptionId },
    })

    expect(response.statusCode).toBe(200)
    expect(await linha()).toMatchObject({ status: 'ACTIVE', paymentUrl: null })
    expect(await conta()).toMatchObject({ plan: 'PRO', status: 'ACTIVE' })
  })

  it('cartão: o cliente chega pelo checkout, e a cobrança seguinte acha o estabelecimento', async () => {
    await ownerPrisma.tenant.update({
      where: { id: tenant.tenantId },
      data: { status: 'TRIAL_EXPIRED' },
    })
    await assinar({ plan: 'STARTER', method: 'CREDIT_CARD', cpfCnpj: CPF })
    const row = await linha()

    await webhook({
      event: 'CHECKOUT_CREATED',
      checkout: { id: row!.providerCheckoutId, customer: 'cus_do_checkout' },
    })
    expect((await linha())?.providerCustomerId).toBe('cus_do_checkout')

    await webhook({
      event: 'PAYMENT_RECEIVED',
      payment: { customer: 'cus_do_checkout', subscription: 'sub_do_cartao' },
    })

    expect(await linha()).toMatchObject({
      status: 'ACTIVE',
      providerSubscriptionId: 'sub_do_cartao',
    })
    expect(await conta()).toMatchObject({ status: 'ACTIVE' })
  })

  it('o mesmo evento duas vezes vale uma', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    const row = await linha()
    const corpo = {
      id: 'evt_repetido',
      event: 'PAYMENT_CONFIRMED',
      payment: { customer: row!.providerCustomerId },
    }

    await callPublic({
      method: 'POST',
      url: '/internal/v1/asaas/webhook',
      headers: { 'asaas-access-token': TOKEN },
      payload: corpo,
    })
    await callPublic({
      method: 'POST',
      url: '/internal/v1/asaas/webhook',
      headers: { 'asaas-access-token': TOKEN },
      payload: corpo,
    })

    const trilha = await ownerPrisma.auditLog.count({
      where: { tenantId: tenant.tenantId, action: 'subscription.activated' },
    })
    expect(trilha).toBe(1)
  })

  it('a cobrança de uma assinatura substituída não ativa nada', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    const antiga = await linha()
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })

    await webhook({
      event: 'PAYMENT_RECEIVED',
      payment: {
        customer: antiga!.providerCustomerId,
        subscription: antiga!.providerSubscriptionId,
      },
    })

    expect((await linha())?.status).toBe('PENDING')
    expect((await conta())?.status).toBe('TRIAL')
  })

  it('evento de estabelecimento desconhecido responde 200 e é ignorado', async () => {
    const response = await webhook({
      event: 'PAYMENT_RECEIVED',
      payment: { customer: 'cus_de_ninguem' },
    })
    expect(response.statusCode).toBe(200)
  })
})

describe('atraso e carência', () => {
  async function assinaturaPaga() {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    const row = await linha()
    await webhook({ event: 'PAYMENT_CONFIRMED', payment: { customer: row!.providerCustomerId } })
    return row!
  }

  /** O vencimento da próxima renovação: a cobrança que ainda não foi paga. */
  async function proximoVencimento() {
    return (await linha())!.currentPeriodEndsAt!.toISOString().slice(0, 10)
  }

  it('vencida, a conta fica em atraso e continua gravando', async () => {
    const row = await assinaturaPaga()
    await webhook({
      event: 'PAYMENT_OVERDUE',
      payment: {
        customer: row.providerCustomerId,
        dueDate: await proximoVencimento(),
        invoiceUrl: 'https://sandbox.asaas.com/i/atraso',
      },
    })

    expect(await linha()).toMatchObject({
      status: 'PAST_DUE',
      paymentUrl: 'https://sandbox.asaas.com/i/atraso',
    })
    expect((await conta())?.status).toBe('PAST_DUE')

    const escrita = await callApi({
      ...admin,
      method: 'POST',
      url: '/v1/services',
      payload: { name: 'Banho', category: 'BATH', baseDurationMin: 60 },
    })
    expect(escrita.statusCode).not.toBe(423)
  })

  it('quando o atraso da cobrança chega depois do pagamento dela, então a conta continua ativa', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    const row = (await linha())!
    const cobranca = { customer: row.providerCustomerId, dueDate: '2026-12-01' }

    await webhook({ event: 'PAYMENT_RECEIVED', payment: cobranca })
    await webhook({ event: 'PAYMENT_OVERDUE', payment: cobranca })

    expect((await linha())?.status).toBe('ACTIVE')
    expect((await conta())?.status).toBe('ACTIVE')
  })

  it('quando a cobrança seguinte vence sem pagamento, então o atraso ainda vale', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    const row = (await linha())!
    await webhook({
      event: 'PAYMENT_RECEIVED',
      payment: { customer: row.providerCustomerId, dueDate: '2026-12-01' },
    })
    await webhook({
      event: 'PAYMENT_OVERDUE',
      payment: { customer: row.providerCustomerId, dueDate: '2027-01-01' },
    })

    expect((await linha())?.status).toBe('PAST_DUE')
  })

  describe('a reserva do evento que ficou presa', () => {
    async function reservaOrfa(eventId: string, minutos: number) {
      await ownerPrisma.webhookEvent.create({
        data: {
          provider: 'asaas',
          externalEventId: eventId,
          eventType: 'PAYMENT_CONFIRMED',
          status: 'PROCESSING',
          receivedAt: new Date(Date.now() - minutos * 60_000),
        },
      })
    }

    it('quando o processo caiu no meio e o Asaas reentrega, então a conta é ativada', async () => {
      await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
      const row = (await linha())!
      await reservaOrfa('evt_orfao', 10)

      const response = await webhook({
        id: 'evt_orfao',
        event: 'PAYMENT_CONFIRMED',
        payment: { customer: row.providerCustomerId },
      })

      expect(response.statusCode).toBe(200)
      expect((await linha())?.status).toBe('ACTIVE')
      expect(
        (await ownerPrisma.webhookEvent.findFirst({ where: { externalEventId: 'evt_orfao' } }))
          ?.status,
      ).toBe('PROCESSED')
    })

    it('quando a reserva é recente, então a reentrega não faz nada', async () => {
      await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
      const row = (await linha())!
      await reservaOrfa('evt_em_curso', 1)

      await webhook({
        id: 'evt_em_curso',
        event: 'PAYMENT_CONFIRMED',
        payment: { customer: row.providerCustomerId },
      })

      expect((await linha())?.status).toBe('PENDING')
    })

    it('quando duas reentregas chegam juntas sobre a reserva órfã, então só uma assume', async () => {
      await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
      const row = (await linha())!
      await reservaOrfa('evt_dupla', 10)
      const corpo = {
        id: 'evt_dupla',
        event: 'PAYMENT_CONFIRMED',
        payment: { customer: row.providerCustomerId },
      }

      const respostas = await Promise.all([webhook(corpo), webhook(corpo)])

      expect(respostas.map((r) => r.statusCode)).toEqual([200, 200])
      expect((await linha())?.status).toBe('ACTIVE')
      const auditorias = await ownerPrisma.auditLog.count({
        where: { tenantId: tenant.tenantId, action: 'subscription.activated' },
      })
      expect(auditorias).toBe(1)
    })
  })

  it('passada a carência, fica só em leitura; pagando, volta', async () => {
    const row = await assinaturaPaga()
    await webhook({ event: 'PAYMENT_OVERDUE', payment: { customer: row.providerCustomerId } })
    await ownerPrisma.tenantSubscription.update({
      where: { tenantId: tenant.tenantId },
      data: { overdueSince: new Date(Date.now() - 8 * DIA) },
    })

    expect(await runSuspendOverdueOnce()).toBe(1)
    expect((await conta())?.status).toBe('SUSPENDED')

    await webhook({ event: 'PAYMENT_RECEIVED', payment: { customer: row.providerCustomerId } })
    expect((await conta())?.status).toBe('ACTIVE')
  })

  it('dentro da carência, nada muda', async () => {
    const row = await assinaturaPaga()
    await webhook({ event: 'PAYMENT_OVERDUE', payment: { customer: row.providerCustomerId } })

    expect(await runSuspendOverdueOnce()).toBe(0)
  })

  it('assinatura cancelada suspende quando o mês pago acaba', async () => {
    const row = await assinaturaPaga()
    await webhook({
      event: 'SUBSCRIPTION_DELETED',
      subscription: { id: row.providerSubscriptionId },
    })
    expect((await linha())?.status).toBe('CANCELED')
    expect(await runSuspendOverdueOnce()).toBe(0)

    await ownerPrisma.tenantSubscription.update({
      where: { tenantId: tenant.tenantId },
      data: { currentPeriodEndsAt: new Date(Date.now() - DIA) },
    })
    expect(await runSuspendOverdueOnce()).toBe(1)
    expect((await conta())?.status).toBe('SUSPENDED')
  })

  it('linha sem período gravado ainda cai no palpite de um mês', async () => {
    const row = await assinaturaPaga()
    await webhook({
      event: 'SUBSCRIPTION_DELETED',
      subscription: { id: row.providerSubscriptionId },
    })

    // Uma assinatura anterior à contratação anual: nunca teve `currentPeriodEndsAt`.
    await ownerPrisma.tenantSubscription.update({
      where: { tenantId: tenant.tenantId },
      data: { currentPeriodEndsAt: null, lastPaidAt: new Date(Date.now() - 32 * DIA) },
    })

    expect(await runSuspendOverdueOnce()).toBe(1)
    expect((await conta())?.status).toBe('SUSPENDED')
  })
})

describe('trocar de plano', () => {
  it('no teste, troca sem cobrar', async () => {
    const response = await callApi({
      ...admin,
      method: 'POST',
      url: '/v1/subscription/plan',
      payload: { plan: 'PRO' },
    })

    expect(response.statusCode).toBe(200)
    expect((await conta())?.plan).toBe('PRO')
    expect(chamadas.updates).toHaveLength(0)
  })

  it('assinado, muda o valor no Asaas e o plano na hora', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    const row = await linha()
    await webhook({ event: 'PAYMENT_CONFIRMED', payment: { customer: row!.providerCustomerId } })

    const response = await callApi({
      ...admin,
      method: 'POST',
      url: '/v1/subscription/plan',
      payload: { plan: 'STARTER' },
    })

    expect(response.statusCode).toBe(200)
    // No mensal a cobrança em aberto também muda de valor: a diferença de um mês é uma
    // mensalidade, e não há o que ratear.
    expect(chamadas.updates).toEqual([
      {
        subscriptionId: row!.providerSubscriptionId,
        valueCents: 14_900,
        updatePendingPayments: true,
      },
    ])
    expect(chamadas.charges).toHaveLength(0)
    expect((await conta())?.plan).toBe('STARTER')
    expect((await linha())?.plan).toBe('STARTER')
  })

  it('assinado, não assina de novo por cima', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    const row = await linha()
    await webhook({ event: 'PAYMENT_CONFIRMED', payment: { customer: row!.providerCustomerId } })

    const response = await assinar({ plan: 'STARTER', method: 'PIX', cpfCnpj: CPF })
    expect(response.statusCode).toBe(409)
  })
})

describe('a contratação anual', () => {
  function trocar(plan: string) {
    return callApi({ ...admin, method: 'POST', url: '/v1/subscription/plan', payload: { plan } })
  }

  /** Um ano de Starter pago, com o período correndo. */
  async function anualPago(plan = 'STARTER') {
    await assinar({ plan, method: 'PIX', cycle: 'YEARLY', cpfCnpj: CPF })
    const row = await linha()
    await webhook({
      event: 'PAYMENT_CONFIRMED',
      payment: {
        customer: row!.providerCustomerId,
        subscription: row!.providerSubscriptionId,
        dueDate: '2026-09-18',
      },
    })
    return row!
  }

  it('cobra o ano com desconto, e o Asaas recebe o ciclo', async () => {
    const response = await assinar({ plan: 'PRO', method: 'PIX', cycle: 'YEARLY', cpfCnpj: CPF })

    expect(response.statusCode).toBe(201)
    // 12 × R$ 299 = R$ 3.588; com 20% de desconto, R$ 2.870.
    expect(chamadas.pix).toEqual([
      expect.objectContaining({ valueCents: 287_000, cycle: 'YEARLY' }),
    ])
    expect(await linha()).toMatchObject({ plan: 'PRO', cycle: 'YEARLY', status: 'PENDING' })
  })

  it('sem dizer o ciclo, continua mensal', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    expect(chamadas.pix[0]).toMatchObject({ valueCents: 29_900, cycle: 'MONTHLY' })
    expect((await linha())?.cycle).toBe('MONTHLY')
  })

  it('o cartão leva o ciclo ao checkout', async () => {
    await assinar({ plan: 'PRO', method: 'CREDIT_CARD', cycle: 'YEARLY', cpfCnpj: CPF })
    expect(chamadas.checkouts).toEqual([
      expect.objectContaining({ valueCents: 287_000, cycle: 'YEARLY' }),
    ])
  })

  it('pago, o período vai até um ano depois do vencimento', async () => {
    await anualPago()

    const row = await linha()
    expect(row?.status).toBe('ACTIVE')
    expect(row?.currentPeriodEndsAt?.toISOString().slice(0, 10)).toBe('2027-09-18')
  })

  it('o mesmo pagamento em dois eventos não compra dois anos', async () => {
    const row = await anualPago()
    const antes = (await linha())?.currentPeriodEndsAt

    // O Asaas manda CONFIRMED e RECEIVED para a mesma cobrança, com ids diferentes.
    await webhook({
      event: 'PAYMENT_RECEIVED',
      payment: {
        customer: row.providerCustomerId,
        subscription: row.providerSubscriptionId,
        dueDate: '2026-09-18',
      },
    })

    expect((await linha())?.currentPeriodEndsAt?.toISOString()).toBe(antes?.toISOString())
  })

  it('subir de plano cobra a diferença dos meses que faltam e vale na hora', async () => {
    await anualPago('STARTER')
    // Faltando seis meses do ano pago.
    await ownerPrisma.tenantSubscription.update({
      where: { tenantId: tenant.tenantId },
      data: { currentPeriodEndsAt: new Date(Date.now() + 182 * DIA) },
    })

    const response = await trocar('PRO')

    expect(response.statusCode).toBe(200)
    // (287.000 − 143.000) ÷ 12 × 6 = 72.000.
    expect(chamadas.charges).toEqual([
      expect.objectContaining({
        valueCents: 72_000,
        externalReference: `${tenant.tenantId}:plan-upgrade`,
      }),
    ])
    // A renovação do ano que vem sai pelo Pro; o ano corrente já foi pago.
    expect(chamadas.updates).toEqual([
      expect.objectContaining({ valueCents: 287_000, updatePendingPayments: false }),
    ])
    expect((await conta())?.plan).toBe('PRO')
    expect((await linha())?.paymentUrl).toMatch(/^https:\/\/sandbox\.asaas\.com\/i\/pay_/)
  })

  it('a diferença paga quita a subida sem comprar mais um ano', async () => {
    const row = await anualPago('STARTER')
    await trocar('PRO')
    const fim = (await linha())?.currentPeriodEndsAt

    await webhook({
      event: 'PAYMENT_RECEIVED',
      payment: {
        customer: row.providerCustomerId,
        externalReference: `${tenant.tenantId}:plan-upgrade`,
        dueDate: '2026-09-18',
      },
    })

    expect((await linha())?.currentPeriodEndsAt?.toISOString()).toBe(fim?.toISOString())
    expect(await linha()).toMatchObject({ status: 'ACTIVE', plan: 'PRO' })
  })

  it('descer de plano fica para a renovação, sem cobrar nem estornar', async () => {
    await anualPago('PRO')

    const response = await trocar('STARTER')

    expect(response.statusCode).toBe(200)
    expect(chamadas.charges).toHaveLength(0)
    expect(chamadas.updates).toEqual([
      expect.objectContaining({ valueCents: 143_000, updatePendingPayments: false }),
    ])
    // O Pro continua valendo até o fim do que foi pago.
    expect(await linha()).toMatchObject({ plan: 'PRO', scheduledPlan: 'STARTER' })
    expect((await conta())?.plan).toBe('PRO')
    expect(response.json().subscription).toMatchObject({ plan: 'PRO', scheduledPlan: 'STARTER' })
  })

  it('a descida agendada entra em vigor quando o ano renova', async () => {
    const row = await anualPago('PRO')
    await trocar('STARTER')

    await webhook({
      event: 'PAYMENT_CONFIRMED',
      payment: {
        customer: row.providerCustomerId,
        subscription: row.providerSubscriptionId,
        dueDate: '2027-09-18',
      },
    })

    expect(await linha()).toMatchObject({ plan: 'STARTER', scheduledPlan: null })
    expect((await conta())?.plan).toBe('STARTER')
    expect((await linha())?.currentPeriodEndsAt?.toISOString().slice(0, 10)).toBe('2028-09-18')
  })

  it('escolher de novo o plano em vigor desfaz a descida agendada', async () => {
    await anualPago('PRO')
    await trocar('STARTER')

    const response = await trocar('PRO')

    expect(response.statusCode).toBe(200)
    expect(await linha()).toMatchObject({ plan: 'PRO', scheduledPlan: null })
    expect(chamadas.updates.at(-1)).toMatchObject({ valueCents: 287_000 })
  })

  it('agendar duas vezes a mesma descida é recusado', async () => {
    await anualPago('PRO')
    await trocar('STARTER')

    const response = await trocar('STARTER')
    expect(response.statusCode).toBe(409)
  })

  it('cancelada, a conta responde até o ano acabar', async () => {
    const row = await anualPago('PRO')
    await webhook({
      event: 'SUBSCRIPTION_DELETED',
      subscription: { id: row.providerSubscriptionId },
    })

    // Um mês depois do último pagamento ainda faltam onze do ano pago.
    await ownerPrisma.tenantSubscription.update({
      where: { tenantId: tenant.tenantId },
      data: { lastPaidAt: new Date(Date.now() - 32 * DIA) },
    })
    expect(await runSuspendOverdueOnce()).toBe(0)
    expect((await conta())?.status).toBe('ACTIVE')

    await ownerPrisma.tenantSubscription.update({
      where: { tenantId: tenant.tenantId },
      data: { currentPeriodEndsAt: new Date(Date.now() - DIA) },
    })
    expect(await runSuspendOverdueOnce()).toBe(1)
    expect((await conta())?.status).toBe('SUSPENDED')
  })

  it('recomeçar noutro ciclo não herda o período nem a descida agendada', async () => {
    await anualPago('PRO')
    await trocar('STARTER')
    await ownerPrisma.tenantSubscription.update({
      where: { tenantId: tenant.tenantId },
      data: { status: 'CANCELED' },
    })

    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })

    expect(await linha()).toMatchObject({
      cycle: 'MONTHLY',
      scheduledPlan: null,
      currentPeriodEndsAt: null,
    })
  })
})

describe('o grandfathering', () => {
  /** Sobe a tabela depois que o estabelecimento já assinou. */
  async function reajustar(plan: 'STARTER' | 'PRO', mensal: number, anual: number) {
    await ownerPrisma.planPrice.upsert({
      where: { plan },
      create: { plan, priceCents: mensal, priceYearlyCents: anual },
      update: { priceCents: mensal, priceYearlyCents: anual },
    })
  }

  async function anualPago(plan = 'STARTER') {
    await assinar({ plan, method: 'PIX', cycle: 'YEARLY', cpfCnpj: CPF })
    const row = await linha()
    await webhook({
      event: 'PAYMENT_CONFIRMED',
      payment: {
        customer: row!.providerCustomerId,
        subscription: row!.providerSubscriptionId,
        dueDate: '2026-09-18',
      },
    })
    return row!
  }

  it('o preço contratado fica na linha e não muda com a tabela', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    expect((await linha())?.priceCents).toBe(29_900)

    await reajustar('PRO', 39_900, 383_000)

    expect((await linha())?.priceCents).toBe(29_900)
  })

  it('subir de plano cobra a diferença sobre o que foi pago, e não sobre a tabela nova', async () => {
    await anualPago('STARTER')
    await ownerPrisma.tenantSubscription.update({
      where: { tenantId: tenant.tenantId },
      data: { currentPeriodEndsAt: new Date(Date.now() + 182 * DIA) },
    })

    // O Starter subiu depois que este cliente assinou. A diferença tem de sair do que ele
    // pagou (143.000), senão ele seria reajustado por dentro de uma subida de plano.
    await reajustar('STARTER', 19_900, 191_000)

    await callApi({
      ...admin,
      method: 'POST',
      url: '/v1/subscription/plan',
      payload: { plan: 'PRO' },
    })

    // (287.000 − 143.000) ÷ 12 × 6 = 72.000 — e não (287.000 − 191.000) ÷ 12 × 6.
    expect(chamadas.charges).toEqual([expect.objectContaining({ valueCents: 72_000 })])
    expect((await linha())?.priceCents).toBe(287_000)
  })

  it('desfazer a descida agendada devolve o preço contratado, não o de tabela', async () => {
    await anualPago('PRO')
    await callApi({
      ...admin,
      method: 'POST',
      url: '/v1/subscription/plan',
      payload: { plan: 'STARTER' },
    })

    await reajustar('PRO', 39_900, 383_000)

    await callApi({
      ...admin,
      method: 'POST',
      url: '/v1/subscription/plan',
      payload: { plan: 'PRO' },
    })

    // Quem só mudou de ideia não pode sair reajustado.
    expect(chamadas.updates.at(-1)).toMatchObject({ valueCents: 287_000 })
    expect((await linha())?.priceCents).toBe(287_000)
  })

  it('a descida agendada entra em vigor pelo preço do dia em que foi agendada', async () => {
    const row = await anualPago('PRO')
    await callApi({
      ...admin,
      method: 'POST',
      url: '/v1/subscription/plan',
      payload: { plan: 'STARTER' },
    })
    expect((await linha())?.scheduledPriceCents).toBe(143_000)

    // A tabela do Starter sobe entre o agendamento e a renovação.
    await reajustar('STARTER', 19_900, 191_000)

    await webhook({
      event: 'PAYMENT_CONFIRMED',
      payment: {
        customer: row.providerCustomerId,
        subscription: row.providerSubscriptionId,
        dueDate: '2027-09-18',
      },
    })

    expect(await linha()).toMatchObject({ plan: 'STARTER', priceCents: 143_000 })
  })
})

describe('a leitura', () => {
  it('mostra plano, estado e a assinatura em curso', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })

    const response = await callApi({ ...admin, method: 'GET', url: '/v1/subscription' })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      tenantStatus: 'TRIAL',
      plan: 'STARTER',
      configured: true,
      subscription: {
        plan: 'PRO',
        method: 'PIX',
        cycle: 'MONTHLY',
        status: 'PENDING',
        scheduledPlan: null,
        currentPeriodEndsAt: null,
      },
    })
  })
})

describe('a troca de ciclo numa assinatura viva', () => {
  function trocarCiclo(cycle: string) {
    return callApi({ ...admin, method: 'POST', url: '/v1/subscription/cycle', payload: { cycle } })
  }

  async function pago(cycle: 'MONTHLY' | 'YEARLY', plan = 'PRO') {
    await assinar({ plan, method: 'PIX', cycle, cpfCnpj: CPF })
    const row = await linha()
    await webhook({
      event: 'PAYMENT_CONFIRMED',
      payment: {
        customer: row!.providerCustomerId,
        subscription: row!.providerSubscriptionId,
        dueDate: '2026-09-18',
      },
    })
    return row!
  }

  it('mensal para anual fica para a renovação, e o Asaas já recebe o ciclo novo', async () => {
    await pago('MONTHLY')

    const response = await trocarCiclo('YEARLY')

    expect(response.statusCode).toBe(200)
    expect(chamadas.cycles).toEqual([
      expect.objectContaining({ cycle: 'YEARLY', valueCents: 287_000 }),
    ])
    expect(chamadas.charges).toHaveLength(0)
    expect(await linha()).toMatchObject({
      cycle: 'MONTHLY',
      scheduledCycle: 'YEARLY',
      scheduledPriceCents: 287_000,
    })
    expect(response.json().subscription).toMatchObject({ scheduledCycle: 'YEARLY' })
  })

  it('a renovação põe o ciclo em vigor e conta o período nele', async () => {
    const row = await pago('MONTHLY')
    await trocarCiclo('YEARLY')

    await webhook({
      event: 'PAYMENT_CONFIRMED',
      payment: {
        customer: row.providerCustomerId,
        subscription: row.providerSubscriptionId,
        dueDate: '2026-10-18',
      },
    })

    expect(await linha()).toMatchObject({
      cycle: 'YEARLY',
      scheduledCycle: null,
      priceCents: 287_000,
    })
    expect((await linha())?.currentPeriodEndsAt?.toISOString().slice(0, 10)).toBe('2027-10-18')
  })

  it('anual para mensal também espera o ano pago', async () => {
    await pago('YEARLY')

    expect((await trocarCiclo('MONTHLY')).statusCode).toBe(200)
    expect(chamadas.cycles.at(-1)).toMatchObject({ cycle: 'MONTHLY', valueCents: 29_900 })
    expect(await linha()).toMatchObject({ cycle: 'YEARLY', scheduledCycle: 'MONTHLY' })
  })

  it('pedir o ciclo atual desfaz a troca e devolve o valor contratado', async () => {
    await pago('MONTHLY')
    await trocarCiclo('YEARLY')

    expect((await trocarCiclo('MONTHLY')).statusCode).toBe(200)
    expect(chamadas.cycles.at(-1)).toMatchObject({ cycle: 'MONTHLY', valueCents: 29_900 })
    expect(await linha()).toMatchObject({ scheduledCycle: null, scheduledPriceCents: null })
  })

  it('o ciclo que já vale é recusado, e a troca não convive com a de plano', async () => {
    await pago('YEARLY')
    expect((await trocarCiclo('YEARLY')).statusCode).toBe(409)

    await callApi({
      ...admin,
      method: 'POST',
      url: '/v1/subscription/plan',
      payload: { plan: 'STARTER' },
    })
    expect((await trocarCiclo('MONTHLY')).statusCode).toBe(409)
  })

  it('em atraso não troca de ciclo', async () => {
    await pago('MONTHLY')
    await ownerPrisma.tenantSubscription.update({
      where: { tenantId: tenant.tenantId },
      data: { status: 'PAST_DUE' },
    })
    expect((await trocarCiclo('YEARLY')).statusCode).toBe(409)
  })
})
