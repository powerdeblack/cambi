# cambi-gateway: Solana Pay e Pix ligados ao pool

Camada de integração entre o protocolo e o mundo real. **Não muda nada em `programs/`**: usa só as instruções
que o `cambi_pool` já tem (`swap`) e transferências SPL comuns. A matemática da prévia vem dos mesmos módulos do
app (`app/src/chain/accounts.ts`, `idl.ts`, `token.ts`), para não existir uma segunda versão da regra.

```
            ┌──────────── app (GitHub Pages, estático) ────────────┐
            │  pede cobrança / saque          mostra QR Solana Pay │
            └───────┬───────────────────────────────▲──────────────┘
                    │ POST /orders/in|out           │ link solana:https://…
            ┌───────▼───────────────────────────────┴──────────────┐
            │                 services/gateway                      │
 webhook ──►│ /webhooks/pix → flows/inbound  ── tesouraria ──► token │──► carteira do cliente
 Pix pago   │ /solana-pay/swap  → transação de swap para assinar    │
            │ /solana-pay/pix-out → envio do token à tesouraria     │
            │ flows/outbound (listener RPC, finalizado) ── Pix ────►│──► conta do cliente
            └───────┬───────────────────────────────┬──────────────┘
                    │ API do gateway Pix            │ RPC Solana
              Asaas / Efí / (mock)            cambi_pool (sem mudanças)
```

## Arquivos

| Arquivo | O que faz |
|---|---|
| `src/config.ts` | Lê o registro do deploy (`deployments/*.json`) e as variáveis; mainnet bloqueada sem `CAMBI_ALLOW_MAINNET=1` |
| `src/chain/pool.ts` | Instrução `swap` (mesma ordem de contas do IDL), prévia exata, transferência da tesouraria |
| `src/chain/signer.ts` | Assinatura da tesouraria (arquivo só na devnet; KMS/HSM em produção) e envio com confirmação final |
| `src/solanaPay.ts` | Transaction Requests do Solana Pay: troca no pool e saque por Pix; gerador do link `solana:` |
| `src/pix/gateway.ts` | Contrato comum dos gateways (centavos em `bigint`, nada de float) |
| `src/pix/asaas.ts` | Adaptador Asaas v3: cobrança Pix, consulta, transferência Pix idempotente, webhook por token |
| `src/pix/efi.ts` | Esqueleto Efí (cob/webhook/envio no padrão Bacen); falta o transporte OAuth + mTLS |
| `src/pix/mock.ts` | Gateway de teste |
| `src/flows/inbound.ts` | Entrada: webhook → reconsulta na API → confere valor e CPF → token da tesouraria |
| `src/flows/outbound.ts` | Saída: lê transações finalizadas da tesouraria → memo do pedido → Pix |
| `src/store.ts` | Estados dos pedidos, idempotência e cursor do listener (memória; Postgres em produção) |
| `src/server.ts` | HTTP (Node puro) e o laço do listener |

## Fluxos

**Entrada (Pix → real digital).** O app cria o pedido com a carteira e o CPF do cadastro. O gateway avisa pelo
webhook; o serviço **reconsulta o pagamento na API** (o corpo do webhook nunca libera dinheiro), confere valor e
pagador, reserva o pedido (uma entrega só, mesmo com webhooks repetidos ou em paralelo), respeita o teto por pedido
e o teto diário da tesouraria e transfere o real digital com `cambI in <pedido>` no memo, esperando `finalized`.
Pix pago por outra pessoa, valor diferente ou falha de envio vão para **revisão** (devolução manual), nunca viram token.

**Troca por QR (Solana Pay).** O link `solana:https://…/solana-pay/swap?side=BRL&amount=…&reference=…` leva a
carteira ao serviço, que monta o `swap` para a conta do cliente com o mínimo aceito da prévia exata (tolerância
0,5%). Sem credencial (KYC) on-chain, o serviço avisa antes. A `reference` vai como conta extra só de leitura
(o Anchor ignora contas a mais), para achar a transação com `getSignaturesForAddress`.

**Saída (real digital → Pix).** O app cria o pedido (a chave Pix fica só no banco do serviço, nunca na
blockchain) e recebe um link Solana Pay que transfere o real digital **para a carteira de tesouraria**, com
`cambI ref <pedido>` no memo. O token não vai "para o contrato": o pool não recebe depósitos soltos, e a saída por
Pix é uma operação da tesouraria do parceiro. O listener lê só transações **finalizadas**, confere carteira de
origem e valor e paga o Pix com a assinatura da transação como chave de idempotência.

## Rodar (devnet)

```bash
npm ci
npx tsx --test services/gateway/test/*.test.ts      # 9 testes
cp services/gateway/.env.example .env.gateway        # preencha
set -a; . ./.env.gateway; set +a
npx tsx services/gateway/src/server.ts
```

## O que falta para produção

1. **Parceiro autorizado.** Receber Pix, entregar stablecoin e pagar Pix em troca de cripto é atividade regulada
   (prestadora de serviços de ativos virtuais e de pagamento). O serviço só orquestra; a conta Pix, a tesouraria e
   o KYC são do parceiro licenciado, e o contrato com ele define quem assina o quê.
2. **Real digital de verdade.** Na devnet o token é de teste. Em produção, uma stablecoin de real com lastro
   (do parceiro ou de terceiros), e o pool v3 auditado na mainnet. Hoje o programa só existe na devnet.
3. **Chave da tesouraria em KMS/HSM**, com saldo limitado ao giro do dia e alertas; nunca em arquivo.
4. **Postgres** no lugar da memória (UNIQUE nas chaves de idempotência, transação por mudança de estado) e uma
   fila de revisão com painel para devoluções.
5. **Autenticação** do app nos `/orders/*`, limite de taxa, HTTPS e o webhook só a partir dos IPs do gateway.
6. **Efí:** implementar `EfiTransport` (OAuth com certificado .p12) se for o provedor escolhido. Conferir todos os
   endpoints no sandbox do provedor antes de ligar.
