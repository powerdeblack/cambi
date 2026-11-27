// Solana Pay "Transaction Request": o QR leva uma URL deste serviço; a carteira chama GET (rótulo e ícone) e depois
// POST com a conta do cliente, e o serviço devolve a transação pronta para o cliente assinar.
// Especificação: https://docs.solanapay.com/spec#specification-transaction-request
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { BRL, USD, ata, credentialPda, memoIx, quoteSwap, swapIx } from "./chain/pool";
import { createAtaIdempotentIx, transferCheckedIx } from "../../../app/src/chain/token";
import { GatewayConfig, centsToUnits } from "./config";
import { OutboundOrder, Store } from "./store";

export const LABEL = "cambI";
export const ICON = "https://powerdeblack.github.io/cambi-v2/icon-512.png";

/** Link "solana:<url>" de um Transaction Request (a URL vai codificada, como manda a especificação). */
export function transactionRequestLink(baseUrl: string, path: string, params: Record<string, string>) {
  const url = new URL(path, `${baseUrl}/`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return `solana:${encodeURIComponent(url.toString())}`;
}

/** Referência única do pedido (uma chave pública aleatória): é por ela que o serviço acha a transação na rede. */
export const newReference = () => Keypair.generate().publicKey.toBase58();

export interface TxResponse {
  transaction: string; // base64, sem assinatura do cliente
  message: string;
}

async function finish(conn: Connection, feePayer: PublicKey, tx: Transaction): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.feePayer = feePayer;
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
}

/**
 * Troca no pool por QR: `side` é a moeda que o cliente entrega (BRL ou USD), `amount` em unidades do token (6 casas).
 * O mínimo aceito sai da prévia exata do pool no momento do POST; se a cotação andar, a transação falha em vez de
 * entregar menos.
 */
export async function swapRequest(conn: Connection, cfg: GatewayConfig, account: string, q: URLSearchParams): Promise<TxResponse> {
  const owner = new PublicKey(account);
  const sideIn = q.get("side") === "USD" ? USD : BRL;
  const amountIn = BigInt(q.get("amount") ?? "0");
  if (amountIn <= 0n) throw new Error("Valor inválido");
  const reference = q.get("reference") ? new PublicKey(q.get("reference")!) : undefined;
  const c = cfg.chain;
  // Sem credencial (KYC) o programa recusa: avisa antes, em vez de devolver uma transação que vai falhar.
  if (!(await conn.getAccountInfo(credentialPda(c, owner), "confirmed"))) throw new Error("Carteira sem cadastro verificado na cambI. Faça o cadastro no app.");
  const { q: quote, minOut, depositorPosition } = await quoteSwap(conn, c, owner, sideIn, amountIn);
  const other = sideIn === BRL ? USD : BRL;
  const tx = new Transaction().add(
    createAtaIdempotentIx(owner, ata(c, owner, other), owner, c.mint[other]),
    swapIx(c, owner, sideIn, amountIn, minOut, depositorPosition, reference),
  );
  const out = Number(quote.amountOut) / 1e6;
  const msg = sideIn === BRL ? `Recebe ~US$ ${out.toFixed(2)} (taxa incluída)` : `Recebe ~R$ ${out.toFixed(2)} (taxa incluída)`;
  return { transaction: await finish(conn, owner, tx), message: msg };
}

/**
 * Saída por Pix: o cliente manda o real digital para a tesouraria, com o código do pedido no memo e a referência
 * como conta extra. O listener (flows/outbound.ts) vê a transação finalizada e paga o Pix.
 */
export async function pixOutRequest(conn: Connection, cfg: GatewayConfig, store: Store, account: string, q: URLSearchParams): Promise<TxResponse> {
  const order = await store.getOut(q.get("order") ?? "");
  if (!order || order.status !== "aguardando_token") throw new Error("Pedido de saque inexistente ou já pago");
  const owner = new PublicKey(account);
  if (order.wallet !== owner.toBase58()) throw new Error("Esta carteira não é a do pedido");
  const c = cfg.chain;
  const toAta = ata(c, cfg.treasury, BRL);
  const transfer = transferCheckedIx(ata(c, owner, BRL), c.mint[BRL], toAta, owner, centsToUnits(order.amountCents), c.decimals);
  if (q.get("reference")) transfer.keys.push({ pubkey: new PublicKey(q.get("reference")!), isSigner: false, isWritable: false });
  const tx = new Transaction().add(transfer, memoIx(`cambI ref ${order.id}`, owner));
  return { transaction: await finish(conn, owner, tx), message: `Saque por Pix de R$ ${(Number(order.amountCents) / 100).toFixed(2)}` };
}

/** Cria o pedido de saque (a chave Pix fica só no banco do serviço) e devolve o link Solana Pay. */
export async function createPixOut(cfg: GatewayConfig, store: Store, input: Omit<OutboundOrder, "id" | "status">) {
  if (input.amountCents <= 0n || input.amountCents > cfg.maxOrderCents) throw new Error("Valor fora do limite por pedido");
  const id = `o${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  await store.putOut({ ...input, id, status: "aguardando_token" });
  const reference = newReference();
  return { id, reference, link: transactionRequestLink(cfg.publicUrl, "solana-pay/pix-out", { order: id, reference }) };
}
