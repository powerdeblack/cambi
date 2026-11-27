// Entrada: Pix pago → real digital na carteira do cliente.
// 1) cria a cobrança Pix ligada à carteira e ao CPF do cadastro; 2) o webhook avisa; 3) o serviço reconfere o
// pagamento na API do gateway (o corpo do webhook nunca basta); 4) confere valor e pagador; 5) transfere o real
// digital da tesouraria com o id do pedido no memo, esperando confirmação final; 6) marca como liquidado.
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { BRL, treasuryPayoutIxs } from "../chain/pool";
import { GatewayConfig, centsToUnits } from "../config";
import { PixGateway, WebhookEvent } from "../pix/gateway";
import { InboundOrder, Store } from "../store";

export interface InboundDeps {
  cfg: GatewayConfig;
  store: Store;
  pix: PixGateway;
  /** Envia instruções assinadas pela tesouraria e espera finalização (chain/signer.ts → sendFinal). */
  sendTreasury: (ixs: TransactionInstruction[]) => Promise<string>;
  now?: () => Date;
}

const onlyDigits = (s: string) => s.replace(/\D/g, "");

export async function createInbound(d: InboundDeps, input: { wallet: string; cpf: string; name: string; amountCents: bigint }) {
  new PublicKey(input.wallet); // valida o endereço
  if (input.amountCents <= 0n || input.amountCents > d.cfg.maxOrderCents) throw new Error("Valor fora do limite por pedido");
  // 26 a 35 alfanuméricos: serve de txid no padrão Pix do Bacen e de externalReference.
  const id = `in${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`.replace(/[^a-z0-9]/gi, "").padEnd(26, "0").slice(0, 35);
  const charge = await d.pix.createCharge({ externalId: id, amountCents: input.amountCents, payerName: input.name, payerDocument: input.cpf, expiresInSec: 1800 });
  const order: InboundOrder = { id, wallet: input.wallet, cpf: onlyDigits(input.cpf), amountCents: input.amountCents, status: "aguardando_pix", chargeId: charge.id };
  await d.store.putIn(order);
  return { order, charge };
}

/** Trata um webhook já autenticado. Devolve o estado final do pedido (ou null se o evento não interessa). */
export async function handlePaid(d: InboundDeps, ev: WebhookEvent): Promise<InboundOrder | null> {
  if (ev.kind !== "cobranca_paga" || !ev.chargeId) return null;
  const paid = await d.pix.getPaidCharge(ev.chargeId);
  if (!paid) return null; // webhook adiantado ou falso: nada muda
  const order = await d.store.getIn(paid.externalId);
  if (!order || order.chargeId !== paid.id) return null;
  if (order.status !== "aguardando_pix") return order; // repetido: já tratado

  // Valor e pagador: Pix de terceiro ou valor diferente vão para revisão (devolução manual), nunca viram token.
  if (paid.amountCents !== order.amountCents || (paid.payerDocument && onlyDigits(paid.payerDocument) !== order.cpf)) {
    order.status = "revisao";
    order.note = paid.amountCents !== order.amountCents ? "valor diferente do pedido" : "Pix pago por outra pessoa";
    await d.store.putIn(order);
    return order;
  }
  // Uma só entrega por cobrança, mesmo com webhooks em paralelo.
  if (!(await d.store.claim(`in:${order.id}`))) return d.store.getIn(order.id) as Promise<InboundOrder>;
  const day = (d.now?.() ?? new Date()).toISOString().slice(0, 10);
  if ((await d.store.addDaily(`out:${day}`, order.amountCents)) > d.cfg.maxDailyCents) {
    order.status = "revisao";
    order.note = "teto diário da tesouraria atingido";
    await d.store.putIn(order);
    return order;
  }

  order.status = "enviando_token";
  await d.store.putIn(order);
  try {
    const ixs = treasuryPayoutIxs(d.cfg.chain, d.cfg.treasury, new PublicKey(order.wallet), BRL, centsToUnits(order.amountCents), order.id);
    order.signature = await d.sendTreasury(ixs);
    order.status = "liquidado";
  } catch (e) {
    // Sem confirmação final, não dá para saber se saiu: revisão manual confere na rede antes de tentar de novo.
    order.status = "revisao";
    order.note = `falha ao enviar o token: ${(e as Error).message}`;
  }
  await d.store.putIn(order);
  return order;
}
