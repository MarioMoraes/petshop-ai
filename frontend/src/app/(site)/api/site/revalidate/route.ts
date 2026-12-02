import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { revalidateTag } from 'next/cache'
import { siteTag } from '@/lib/site-api'

/**
 * A revalidação sob demanda (AC-03 de MOD-SITE-11).
 *
 * Quem chama é o módulo do site no backend, ao publicar, despublicar ou receber
 * `tenant.configuracao.atualizada` / `agenda.servico.alterado`. Sem isto, o horário
 * corrigido às 9h apareceria ao meio-dia, pelo TTL.
 *
 * **O segredo não protege dado nenhum** — a página é pública. Protege custo: sem ele,
 * qualquer um na rede interna força re-render de todos os sites em laço. A comparação
 * é curta e o segredo não vai na resposta.
 *
 * A rota vive no grupo `(site)` porque é do site que ela fala; o middleware a deixa
 * passar pelo mesmo caminho de `/api/health`.
 */

/**
 * `||` e não `??`: variável ausente do `.env.production` chega ao container como
 * string vazia (`${VAR:-}` nos composes), e o `??` a deixaria passar como segredo
 * válido — um segredo vazio que só o outro lado saberia não ter. É a mesma regra que
 * `semVazias` aplica no backend (`packages/service-kit/src/env.ts`); aqui o Next lê
 * `process.env` direto, sem passar por lá.
 */
/**
 * O segredo de desenvolvimento só vale fora de produção: escrito no repositório, ele
 * seria a senha de qualquer um. Sem a variável em produção a rota fecha — a revalidação
 * para e o site cai no TTL, que é o defeito barato.
 */
const SECRET =
  process.env.SITE_REVALIDATE_SECRET ||
  (process.env.NODE_ENV === 'production' ? null : 'dev-site-revalidate-secret')

function segredoConfere(recebido: string | null): boolean {
  if (!SECRET || !recebido) return false
  const a = Buffer.from(recebido)
  const b = Buffer.from(SECRET)
  return a.length === b.length && timingSafeEqual(a, b)
}

export async function POST(request: Request) {
  if (!segredoConfere(request.headers.get('x-site-revalidate-secret'))) {
    return NextResponse.json({ error: 'não autorizado' }, { status: 401 })
  }

  const body = (await request.json().catch(() => null)) as { slug?: unknown } | null
  const slug = typeof body?.slug === 'string' ? body.slug.trim().toLowerCase() : ''
  if (!slug) return NextResponse.json({ error: 'slug ausente' }, { status: 422 })

  revalidateTag(siteTag(slug))
  return NextResponse.json({ revalidated: true, slug })
}
