// Saída: real digital recebido na tesouraria → Pix para a chave do cliente.
// O listener lê, em ordem, as transações FINALIZADAS que mexeram na conta de real digital da tesouraria, acha a
// transferência de entrada e o memo "cambI ref <pedido>", confere carteira e valor e só então paga o Pix, com a
// assinatura da transação como chave de idempotência. Um cursor guarda até onde já leu (reinício não repete).
import { Connection, ParsedTransactionWithMeta, PublicKey } from "@solana/web3.js";
import { BRL, ata } from "../chain/pool";
import { GatewayConfig, unitsToCents } from "../config";
import { PixGateway } from "../pix/gateway";
import { OutboundOrder, Store } from "../store";

export interface OutboundDeps {
  cfg: GatewayConfig;
  store: Store;
  pix: PixGateway;
  conn: Pick<Connection, "getSignaturesForAddress" | "getParsedTransaction">;
}

export interface Incoming {
  signature: string;
  from: string; // dono da conta de origem (quem assinou a transferência)
  units: bigint;
  memo?: string;
}

/** Extrai de uma transação a transferência de real digital PARA a tesouraria e o memo. */
export function incomingTransfer(tx: ParsedTransactionWithMeta, signature: string, treasuryAta: string, mint: string): Incoming | null {
  if (tx.meta?.err) return null;
  let found: Incoming | null = null;
  let memo: string | undefined;
  for (const ix of tx.transaction.message.instructions) {
    if (!("parsed" in ix)) continue;
    if (ix.program === "spl-memo") memo = String(ix.parsed);
    if (ix.program === "spl-token" && (ix.parsed?.type === "transferChecked" || ix.parsed?.type === "transfer")) {
      const info = ix.parsed.info;
      if (info.destination !== treasuryAta) continue;
      if (info.mint && info.mint !== mint) continue;
      const amount = BigInt(info.tokenAmount?.amount ?? info.amount);
      found = { signature, from: info.authority ?? info.multisigAuthority, units: amount };
    }
  }
  return found && { ...found, memo };
}

/** Uma passada do listener: processa o que chegou desde o último cursor. Chamar a cada poucos segundos. */
export async function pollOutbound(d: OutboundDeps): Promise<OutboundOrder[]> {
  const treasuryAta = ata(d.cfg.chain, d.cfg.treasury, BRL).toBase58();
  const cursorName = `out:${treasuryAta}`;
  const until = await d.store.getCursor(cursorName);
  const sigs = await d.conn.getSignaturesForAddress(new PublicKey(treasuryAta), { until, limit: 100 }, "finalized");
  const done: OutboundOrder[] = [];
  // A RPC devolve do mais novo para o mais antigo: processa do mais antigo, e o cursor avança junto.
  for (const s of [...sigs].reverse()) {
    if (!s.err) {
      const tx = await d.conn.getParsedTransaction(s.signature, { commitment: "finalized", maxSupportedTransactionVersion: 0 });
      const inc = tx && incomingTransfer(tx, s.signature, treasuryAta, d.cfg.chain.mint[BRL].toBase58());
      if (inc) {
        const o = await settle(d, inc);
        if (o) done.push(o);
      }
    }
    await d.store.setCursor(cursorName, s.signature);
  }
  return done;
}

export async function settle(d: Pick<OutboundDeps, "store" | "pix">, inc: Incoming): Promise<OutboundOrder | null> {
  const id = /cambI ref ([A-Za-z0-9-]+)/.exec(inc.memo ?? "")?.[1];
  const order = id ? await d.store.getOut(id) : undefined;
  if (!order) return null; // depósito sem pedido: fica na tesouraria para revisão/devolução manual
  if (!(await d.store.claim(`out:${inc.signature}`))) return order;
  if (order.status !== "aguardando_token") return order;
  order.signature = inc.signature;
  const cents = unitsToCents(inc.units);
  if (inc.from !== order.wallet || cents !== order.amountCents) {
    order.status = "revisao";
    order.note = inc.from !== order.wallet ? "token veio de outra carteira" : "valor diferente do pedido";
    await d.store.putOut(order);
    return order;
  }
  order.status = "enviando_pix";
  await d.store.putOut(order);
  try {
    const t = await d.pix.sendPix({ idempotencyKey: inc.signature, amountCents: order.amountCents, key: order.pixKey, keyType: order.pixKeyType, description: `cambI ${order.id}` });
    order.transferId = t.id;
    order.status = t.status === "falhou" ? "revisao" : "liquidado";
    if (t.status === "falhou") order.note = "o gateway recusou o Pix";
  } catch (e) {
    order.status = "revisao";
    order.note = `falha ao pedir o Pix: ${(e as Error).message}`;
  }
  await d.store.putOut(order);
  return order;
}
