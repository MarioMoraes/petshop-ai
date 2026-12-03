import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  setBillingProviderPort,
  type BillingProviderPort,
} from '../../src/modules/subscription/asaas-port.js'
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
 * A assinatura sob repetição **simultânea** (docs/testes-integracao.md §1).
 * `subscription.test.ts` prova a repetição em sequência; aqui as requisições saem juntas.
 */

const TOKEN = 'asaas-webhook-token-de-teste'
process.env.ASAAS_WEBHOOK_TOKEN = TOKEN
const CPF = '52998224725'
const DIA = 24 * 60 * 60 * 1000

let pixCriadas: string[]
let cancelados: string[]
let cobrancas: Array<{ valueCents: number; externalReference: string }>
let sequencia = 0
let tenant: SeededTenant
let admin: Caller

function dublarAsaas(): void {
  pixCriadas = []
  cancelados = []
  cobrancas = []
  const porta: BillingProviderPort = {
    configured: () => true,
    async createCustomer() {
      return { customerId: `cus_${++sequencia}` }
    },
    async findCustomerByReference() {
      return null
    },
    async listActiveSubscriptionsByReference() {
      return []
    },
    async createPixSubscription() {
      const id = `sub_${++sequencia}`
      pixCriadas.push(id)
      return { subscriptionId: id, paymentUrl: `https://sandbox.asaas.com/i/${id}` }
    },
    async createCardCheckout() {
      const id = `chk_${++sequencia}`
      return { checkoutId: id, url: `https://sandbox.asaas.com/checkout/${id}` }
    },
    async createCharge(input) {
      cobrancas.push(input)
      const id = `pay_${++sequencia}`
      return { paymentId: id, paymentUrl: `https://sandbox.asaas.com/i/${id}` }
    },
    async updateSubscriptionValue() {},
    async updateSubscriptionCycle() {},
    async cancelSubscription(subscriptionId) {
      cancelados.push(subscriptionId)
    },
  }
  setBillingProviderPort(porta)
}

beforeEach(async () => {
  await resetDatabase()
  dublarAsaas()
  tenant = await seedTenant('petshop-concorre', 'TRIAL')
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
function webhook(body: Record<string, unknown>) {
  return callPublic({
    method: 'POST',
    url: '/internal/v1/asaas/webhook',
    headers: { 'asaas-access-token': TOKEN },
    payload: { id: `evt_c_${++eventos}`, ...body },
  })
}

async function linha() {
  return ownerPrisma.tenantSubscription.findUnique({ where: { tenantId: tenant.tenantId } })
}

describe('o webhook da assinatura, ao mesmo tempo', () => {
  it('quando o mesmo PAYMENT_RECEIVED chega duas vezes ao mesmo tempo, então ativa uma vez', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF })
    const row = await linha()
    const corpo = {
      id: 'evt_simultaneo',
      event: 'PAYMENT_RECEIVED',
      payment: { customer: row!.providerCustomerId, subscription: row!.providerSubscriptionId },
    }
    const enviar = () =>
      callPublic({
        method: 'POST',
        url: '/internal/v1/asaas/webhook',
        headers: { 'asaas-access-token': TOKEN },
        payload: corpo,
      })

    const respostas = await Promise.all([enviar(), enviar()])

    expect(respostas.map((r) => r.statusCode)).toEqual([200, 200])
    expect((await linha())?.status).toBe('ACTIVE')
    const trilha = await ownerPrisma.auditLog.count({
      where: { tenantId: tenant.tenantId, action: 'subscription.activated' },
    })
    expect(trilha).toBe(1)
  })

  it('quando CONFIRMED e RECEIVED da mesma cobrança anual chegam juntos, então o período é vencimento + 1 ano', async () => {
    await assinar({ plan: 'PRO', method: 'PIX', cycle: 'YEARLY', cpfCnpj: CPF })
    const row = await linha()
    const payment = {
      customer: row!.providerCustomerId,
      subscription: row!.providerSubscriptionId,
      dueDate: '2026-09-18',
    }

    await Promise.all([
      webhook({ event: 'PAYMENT_CONFIRMED', payment }),
      webhook({ event: 'PAYMENT_RECEIVED', payment }),
    ])

    expect((await linha())?.currentPeriodEndsAt?.toISOString().slice(0, 10)).toBe('2027-09-18')
  })
})

describe('o duplo clique do administrador', () => {
  it('quando "Assinar" chega duas vezes juntas, então a segunda substitui a primeira e só uma fica viva no Asaas', async () => {
    const respostas = await Promise.all([
      assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF }),
      assinar({ plan: 'PRO', method: 'PIX', cpfCnpj: CPF }),
    ])

    expect(respostas.map((r) => r.statusCode)).toEqual([201, 201])
    const viva = (await linha())?.providerSubscriptionId
    const naoCanceladas = pixCriadas.filter((id) => !cancelados.includes(id))
    expect(naoCanceladas).toEqual([viva])
  })

  it('quando duas subidas de plano no anual chegam juntas, então sai uma cobrança da diferença', async () => {
    await assinar({ plan: 'STARTER', method: 'PIX', cycle: 'YEARLY', cpfCnpj: CPF })
    const row = await linha()
    await webhook({
      event: 'PAYMENT_CONFIRMED',
      payment: {
        customer: row!.providerCustomerId,
        subscription: row!.providerSubscriptionId,
        dueDate: '2026-09-18',
      },
    })
    await ownerPrisma.tenantSubscription.update({
      where: { tenantId: tenant.tenantId },
      data: { currentPeriodEndsAt: new Date(Date.now() + 182 * DIA) },
    })
    const subir = () =>
      callApi({ ...admin, method: 'POST', url: '/v1/subscription/plan', payload: { plan: 'PRO' } })

    await Promise.all([subir(), subir()])

    expect(cobrancas.filter((c) => c.externalReference.endsWith(':plan-upgrade'))).toHaveLength(1)
  })
})
