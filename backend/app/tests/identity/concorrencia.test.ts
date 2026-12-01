import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  asAdmin,
  asStranger,
  callApi,
  closeHarness,
  givenClerkUser,
  givenTeamMember,
  givenTenant,
  ownerPrisma,
  resetDatabase,
  resetFakeClerk,
  resetMailer,
  type IdentityTenant,
} from './fixtures.js'

/**
 * Equipe e convite sob repetição **simultânea** (docs/testes-integracao.md §8).
 */

beforeEach(async () => {
  await resetDatabase()
  resetFakeClerk()
  resetMailer()
})

afterAll(closeHarness)

async function adminsAtivos(session: IdentityTenant): Promise<number> {
  return ownerPrisma.membership.count({
    where: { tenantId: session.tenantId, roleKey: 'TENANT_ADMIN', status: 'ACTIVE' },
  })
}

describe('o convite, ao mesmo tempo', () => {
  it('quando o mesmo convite é aceito duas vezes ao mesmo tempo, então existe uma membership', async () => {
    const admin = await givenTenant('aceiteduplo')
    const convite = await callApi({
      method: 'POST',
      url: '/v1/invitations',
      payload: { email: 'tosador@exemplo.com', role: 'GROOMER' },
      ...asAdmin(admin),
    })
    const token = (convite.json().inviteUrl as string).split('/convite/')[1]
    const convidado = givenClerkUser('tosador@exemplo.com', 'Ana Tosadora')
    const aceitar = () =>
      callApi({
        method: 'POST',
        url: '/v1/invitations/accept',
        payload: { token },
        ...asStranger(convidado),
      })

    await Promise.all([aceitar(), aceitar()])

    const user = await ownerPrisma.user.findFirstOrThrow({ where: { clerkUserId: convidado } })
    expect(
      await ownerPrisma.membership.count({ where: { tenantId: admin.tenantId, userId: user.id } }),
    ).toBe(1)
  })
})

describe('o último administrador, ao mesmo tempo', () => {
  it('quando dois administradores rebaixam um ao outro ao mesmo tempo, então sobra pelo menos um', async () => {
    const session = await givenTenant('rebaixaduplo')
    const outro = await givenTeamMember(session, 'TENANT_ADMIN', 'segundoadmin')

    await Promise.all([
      callApi({
        ...asAdmin(session),
        method: 'PATCH',
        url: `/v1/memberships/${outro.membershipId}`,
        payload: { role: 'RECEPTIONIST' },
      }),
      callApi({
        clerkUserId: outro.clerkUserId,
        clerkOrgId: session.clerkOrgId,
        method: 'PATCH',
        url: `/v1/memberships/${session.membershipId}`,
        payload: { role: 'RECEPTIONIST' },
      }),
    ])

    expect(await adminsAtivos(session)).toBeGreaterThanOrEqual(1)
  })

  it('quando dois administradores suspendem um ao outro ao mesmo tempo, então sobra pelo menos um', async () => {
    const session = await givenTenant('suspendeduplo')
    const outro = await givenTeamMember(session, 'TENANT_ADMIN', 'segundoadmin')

    await Promise.all([
      callApi({
        ...asAdmin(session),
        method: 'PATCH',
        url: `/v1/memberships/${outro.membershipId}/status`,
        payload: { status: 'SUSPENDED' },
      }),
      callApi({
        clerkUserId: outro.clerkUserId,
        clerkOrgId: session.clerkOrgId,
        method: 'PATCH',
        url: `/v1/memberships/${session.membershipId}/status`,
        payload: { status: 'SUSPENDED' },
      }),
    ])

    expect(await adminsAtivos(session)).toBeGreaterThanOrEqual(1)
  })
})
