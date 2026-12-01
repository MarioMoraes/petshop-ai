# Testes de integração — fluxos críticos

Levantamento de 2026-12-01. **A suíte já é request spec**: `backend/app/tests/**` monta o
Fastify real (`tests/harness.ts`), bate nas rotas com token, membership e matriz de papéis
de verdade, contra um Postgres de teste por pacote (`petshop_test_gateway`) com RLS ligado,
e só dubla o que é de fora (Asaas, Clerk, Resend, Evolution, Gemini, FCM — pelos
`setXPort`). Cerca de 150 arquivos de teste.

Por isso este documento **não refaz** o que existe. Ele lista os fluxos críticos, marca o
que já está coberto (✅, com o arquivo) e propõe só as frases que **faltam** (🆕). A lacuna
principal é a **concorrência de verdade**: quase toda repetição está testada em sequência
(o mesmo evento duas vezes, um depois do outro), e não ao mesmo tempo.

Legenda: ✅ coberto · 🆕 proposto · **[A CONFIRMAR]** depende de uma decisão sua.

---

## 0. Trava do banco de teste 🆕

Hoje `packages/db/src/testing.ts` exige as três `TEST_DATABASE_*_URL`, mas não confere o
nome nem o host do banco: um `.env` com a URL de produção copiada para `TEST_DATABASE_URL`
seria truncado pela suíte.

- **quando** o banco resolvido não começa com `petshop_test`, **então** a suíte aborta
  antes de conectar.
- **quando** o host não é `localhost`/`127.0.0.1`/`postgres` (serviço do CI), **então**
  aborta. Feito em `assertTestDatabase` (`packages/db/src/testing.ts`).

---

## 1. Assinatura da plataforma (MOD-IDENT / `modules/subscription`)

Rotas: `POST /v1/subscription/checkout`, `POST /v1/subscription/plan`,
`POST /v1/subscription/cycle`, `POST /internal/v1/asaas/webhook`
(`src/modules/subscription/routes.ts`, `service.ts`, `webhook.ts`).

✅ `tests/subscription/subscription.test.ts` (44 casos): caminho feliz PIX e cartão,
Enterprise recusado, recepção não assina, token do webhook errado, evento duplicado em
sequência, assinatura substituída, atraso/carência/suspensão, troca de plano e de ciclo,
anual, preço congelado.

🆕 Repetição simultânea:
- **quando** o mesmo `PAYMENT_RECEIVED` chega duas vezes **ao mesmo tempo**, **então** o
  período é escrito uma vez e o estado vira `ACTIVE` uma vez (uma linha de trilha).
- **quando** `PAYMENT_CONFIRMED` e `PAYMENT_RECEIVED` da mesma cobrança anual chegam juntos,
  **então** `current_period_ends_at` = vencimento + 1 ano, nunca + 2.
- **quando** o admin clica duas vezes em "Assinar" (dois `POST /checkout` juntos), **então**
  a segunda substitui a primeira: uma assinatura viva no Asaas e a outra cancelada
  (decidido em 2026-12-01).
- **quando** dois `POST /plan` de subida chegam juntos no anual, **então** sai **uma**
  cobrança da diferença.

🆕 Acesso indevido:
- (fora desta rodada) webhook com a assinatura de um tenant e o `externalReference` de
  outro.

---

## 2. Cobrança online do tutor (MOD-LEDGER / `online-billing.ts`, `tutor-charges.ts`)

Rotas: `POST /v1/ledger/accounts/:tutorId/charges`, "Pagar agora" no Portal,
`POST /internal/v1/asaas/tutor-webhook` (`src/modules/ledger/routes.ts:413,437`).

✅ `tests/ledger/cobranca-online.test.ts` (22) e `tests/portal/finance.test.ts` (25):
conectar/desconectar chave, saldo zero, link reaproveitado, token de um petshop não paga
cobrança de outro, CONFIRMED+RECEIVED em sequência, vencida paga é registrada.

🆕 Repetição simultânea:
- **quando** o tutor toca "Pagar agora" duas vezes ao mesmo tempo, **então** existe **um**
  checkout no Asaas e uma linha de cobrança.
- **quando** CONFIRMED e RECEIVED do mesmo pagamento chegam juntos, **então** grava **um**
  pagamento e um recibo.
- **quando** a baixa online chega enquanto a recepção registra o mesmo valor no balcão,
  **então** os dois entram e o saldo fica credor (decidido em 2026-12-01).

🆕 Limite:
- **quando** o saldo foi quitado no balcão entre gerar o link e o tutor pagar, **então** o
  pagamento online entra mesmo assim e vira crédito (decidido em 2026-12-01).

---

## 3. Pagamentos, lançamentos e recibos (MOD-LEDGER)

✅ `payments.test.ts`, `entries.test.ts`, `credit.test.ts`, `receipts.test.ts` (numeração
concorrente já testada com `Promise.all`), `reconciliation.test.ts`.

🆕 Repetição simultânea:
- **quando** dois `POST` de pagamento com o **mesmo** `Idempotency-Key` chegam juntos,
  **então** um pagamento é gravado e as duas respostas trazem o mesmo id.
- **quando** a mesma chave chega com corpo diferente, **então** 409/422 e nada gravado
  (conferir se já existe em sequência).
- **quando** dois estornos do mesmo pagamento chegam juntos, **então** um estorno só.

---

## 4. Caixa (MOD-CAIXA / `modules/cash`)

Rotas: `POST /v1/cash/sessions`, `/v1/cash/adjustments`, `/v1/cash/sessions/:id/close`
(`src/modules/cash/routes.ts`).

✅ `tests/cash/caixa.test.ts` (24), `fechamento.test.ts`: um caixa aberto por
estabelecimento (em sequência), sangria acima do saldo, fechar duas vezes (em sequência),
Starter 402, quem dá banho não vê, venda avulsa exige caixa.

🆕 Repetição simultânea:
- **quando** duas recepcionistas abrem o caixa ao mesmo tempo, **então** um abre e o outro
  recebe 409 `ERR_CASH_003`.
- **quando** duas sangrias que juntas passam do saldo chegam juntas, **então** só uma passa
  e a gaveta nunca fica negativa.
- **quando** o fechamento é clicado duas vezes juntas, **então** um fechamento e uma
  contagem gravada.
- **quando** uma venda avulsa chega no instante do fechamento, **então** ou entra antes do
  fechamento ou é recusada — nunca grava num caixa já fechado.

---

## 5. Estoque e venda avulsa (MOD-ESTOQUE)

✅ `tests/inventory/vendas.test.ts` e `estoque.test.ts` já testam venda simultânea com
`Promise.all` e o saldo nunca negativo. Nada novo proposto.

---

## 6. Agenda e Portal (MOD-AGENDA, MOD-PORTAL)

✅ `scheduling/booking.test.ts` (mesmo horário disputado com `Promise.allSettled`),
`portal/booking.test.ts`, `portal/access.test.ts`.

🆕 Acesso indevido:
- **quando** o tutor A pede pelo Portal o agendamento, o recibo ou o documento do tutor B
  **do mesmo petshop** passando o id, **então** 404. (Conferir se `access.test.ts` cobre
  recibo e documento, não só pet.)
- **quando** o tutor manda `tutorId` no corpo de uma escrita do Portal, **então** o valor é
  ignorado e vale o da sessão (`requireOwnScope`).

---

## 7. Agente (MOD-AI) — o "sim" que grava

✅ `tests/agent/escrita.test.ts`: proposta vencida, token errado, uma proposta viva,
horário que deixou de estar livre.

🆕 Repetição simultânea:
- **quando** o cliente manda "sim" duas vezes seguidas e os dois turnos confirmam a mesma
  proposta ao mesmo tempo, **então** **um** agendamento é criado.

---

## 8. Identidade, papéis e tenant (MOD-IDENT, MOD-SEC)

✅ `identity/rbac.test.ts`, `invitations.test.ts`, `membership.test.ts`,
`security/mfa.test.ts`, `anonymous-routes.test.ts` (toda rota sem token → 401),
`packages/db/tests/rls-catalog.test.ts` (RLS em toda tabela), e testes cross-tenant em ~25
arquivos.

🆕 Repetição simultânea:
- **quando** o mesmo convite é aceito duas vezes ao mesmo tempo, **então** uma membership.
- **quando** o último `TENANT_ADMIN` é rebaixado em duas requisições juntas (dois admins
  rebaixando um ao outro), **então** sobra pelo menos um admin (decidido em 2026-12-01).

---

## 9. Onde os testes novos estão

| Arquivo | Frases |
|---|---|
| `packages/db/tests/test-database-guard.test.ts` | §0 |
| `backend/app/tests/subscription/concorrencia.test.ts` | §1 |
| `backend/app/tests/ledger/concorrencia.test.ts` | §2 e §3 |
| `backend/app/tests/cash/concorrencia.test.ts` | §4 |
| `backend/app/tests/agent/escrita.test.ts` (um caso novo) | §7 |
| `backend/app/tests/identity/concorrencia.test.ts` | §8 |

§6 não ganhou teste: o acesso de um tutor ao dado de outro já está coberto em
`portal/booking`, `finance`, `documentos` e `devices`.

## 10. Bugs encontrados (testes deixados falhando de propósito)

| # | Fluxo | Frase | Esperado × obtido | Arquivo provável |
|---|---|---|---|---|
| 1 | Assinatura | dois "Assinar" juntos | uma assinatura viva no Asaas × **duas vivas** (a primeira fica órfã e cobra o petshop) | `modules/subscription/service.ts:86` `startCheckout` — lê a linha, chama o Asaas e grava sem trava |
| 2 | Assinatura | duas subidas de plano juntas no anual | uma cobrança da diferença × **duas** | `service.ts:283` `changePlan` — mesma leitura sem trava |
| 3 | Cobrança do tutor | link pedido duas vezes junto | um checkout × **dois** no Asaas | `modules/ledger/tutor-charges.ts` — o "já existe link" é lido antes do `create` (l. 218) |
| 4 | Pagamento | mesma `Idempotency-Key` junta | 201 + 200 com o mesmo id × **201 + 500** (grava um só, mas a tela mostra erro) | `modules/ledger/idempotency.ts:79` — o P2002 do perdedor não é convertido em "devolve o vencedor" |
| 5 | Pagamento | dois estornos juntos | um estorno × **dois**: o tutor passa a dever o dobro (−300,00 por um débito de 150,00) | `modules/ledger/payments.ts:308-321` — `status === 'REVERSED'` lido sem `FOR UPDATE` |
| 6 | Equipe | dois admins rebaixam/suspendem um ao outro | ≥ 1 admin ativo × **0** — estabelecimento sem administrador | `modules/identity/rbac` — a guarda da RN-02 conta os admins sem trava (suspender falha de forma intermitente) |

Menor, sem teste falhando: o aceite simultâneo do mesmo convite grava uma membership só,
mas o segundo pedido loga um `P2002` (`tx.membership.create`).

## 11. Comando único

`pnpm test:tudo` na raiz = `pnpm db:generate && pnpm lint && pnpm typecheck && pnpm test`,
o mesmo que o CI roda. Precisa do Postgres local de pé (`pnpm infra:up`).
