// Instruções e leituras on-chain que o serviço usa. Reaproveita os módulos puros do app (mesma matemática do
// programa e as mesmas instruções de token), para não haver duas versões da regra. Nada aqui muda o programa:
// só monta chamadas às instruções que ele já tem (swap) e transferências SPL comuns.
import { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { BRL, RENDE, USD, available, decodePoolRaw, decodePositionRaw, discountPosition, previewSwap, swapAvailable } from "../../../../app/src/chain/accounts";
import { DISCRIMINATOR } from "../../../../app/src/chain/idl";
import { TOKEN_PROGRAM_ID, associatedTokenAddress, createAtaIdempotentIx, transferCheckedIx } from "../../../../app/src/chain/token";
import type { ChainConfig } from "../config";

export { BRL, USD };
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const enc = new TextEncoder();
const w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
const r = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
const u64le = (v: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
};

export const ata = (c: ChainConfig, owner: PublicKey, side: number) => associatedTokenAddress(c.mint[side], owner);
export const credentialPda = (c: ChainConfig, owner: PublicKey) =>
  PublicKey.findProgramAddressSync([enc.encode("credential"), c.pool.toBytes(), owner.toBytes()], c.program)[0];
export const positionPda = (c: ChainConfig, owner: PublicKey, tranche: number, side: number) =>
  PublicKey.findProgramAddressSync([enc.encode("position"), c.pool.toBytes(), owner.toBytes(), Uint8Array.of(tranche), Uint8Array.of(side)], c.program)[0];

export const memoIx = (text: string, signer: PublicKey) =>
  new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [{ pubkey: signer, isSigner: true, isWritable: false }], data: Buffer.from(text) });

/** Estado do pool e dos cofres numa única leitura, no formato que a prévia do app usa. */
export async function readPool(conn: Connection, c: ChainConfig, owner?: PublicKey) {
  const keys = [c.pool, c.vault[BRL], c.vault[USD], ...(owner ? [positionPda(c, owner, RENDE, BRL), positionPda(c, owner, RENDE, USD)] : [])];
  const infos = await conn.getMultipleAccountsInfo(keys, "confirmed");
  if (!infos[0] || !infos[1] || !infos[2]) throw new Error("Pool ou cofres não encontrados nesta rede");
  const pool = decodePoolRaw(infos[0].data);
  const amt = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset).getBigUint64(64, true);
  const vaults: [bigint, bigint] = [amt(infos[1].data), amt(infos[2].data)];
  const positions = [3, 4]
    .map((i, s) => (infos[i] ? { side: s, raw: decodePositionRaw(infos[i]!.data) } : null))
    .filter((x): x is NonNullable<typeof x> => Boolean(x));
  return {
    pool,
    avail: [available(pool, vaults[0], BRL), available(pool, vaults[1], USD)] as [bigint, bigint],
    swapAvail: [swapAvailable(pool, vaults[0], BRL), swapAvailable(pool, vaults[1], USD)] as [bigint, bigint],
    positions,
  };
}

/**
 * Instrução `swap` do cambi_pool para `owner`, com o mínimo aceito calculado da prévia exata (mesma conta do
 * programa) menos a tolerância. Mesma ordem de contas que o app usa (conferida contra o IDL nos testes do app).
 */
export function swapIx(
  c: ChainConfig,
  owner: PublicKey,
  sideIn: number,
  amountIn: bigint,
  minOut: bigint,
  depositorPosition: PublicKey | null,
  reference?: PublicKey,
) {
  const data = new Uint8Array([...DISCRIMINATOR.swap, sideIn, ...u64le(amountIn), ...u64le(minOut)]);
  const keys = [
    { pubkey: owner, isSigner: true, isWritable: false },
    w(c.pool),
    w(c.vault[BRL]),
    w(c.vault[USD]),
    w(ata(c, owner, BRL)),
    w(ata(c, owner, USD)),
    r(depositorPosition ?? c.program), // depositor_position (opcional)
    r(c.program), // partner (ausente)
    w(credentialPda(c, owner)),
    r(c.mint[BRL]),
    r(c.mint[USD]),
    r(c.program), // brl_reserve (ausente)
    r(c.program), // usd_reserve (ausente)
    r(TOKEN_PROGRAM_ID),
  ];
  // Solana Pay: a referência vai como conta extra só de leitura (o Anchor ignora contas a mais), para o
  // serviço achar a transação com getSignaturesForAddress(reference).
  if (reference) keys.push(r(reference));
  return new TransactionInstruction({ programId: c.program, keys, data: Buffer.from(data) });
}

/** Prévia exata da troca e o mínimo aceito (tolerância em bps, padrão 0,5%). */
export async function quoteSwap(conn: Connection, c: ChainConfig, owner: PublicKey, sideIn: number, amountIn: bigint, slippageBps = 50n) {
  const s = await readPool(conn, c, owner);
  const { q, blocker, kind } = previewSwap(s, sideIn, amountIn);
  if (blocker) throw new Error(blocker);
  const pos = kind === "depositor" ? positionPda(c, owner, RENDE, discountPosition(s)!.side) : null;
  return { q, kind, minOut: (q.amountOut * (10_000n - slippageBps)) / 10_000n, depositorPosition: pos };
}

/** Transferência da tesouraria para o cliente (entrada via Pix), com memo do pedido. */
export function treasuryPayoutIxs(c: ChainConfig, treasury: PublicKey, to: PublicKey, side: number, units: bigint, orderId: string) {
  const toAta = ata(c, to, side);
  return [
    createAtaIdempotentIx(treasury, toAta, to, c.mint[side]),
    transferCheckedIx(ata(c, treasury, side), c.mint[side], toAta, treasury, units, c.decimals),
    memoIx(`cambI in ${orderId}`, treasury),
  ];
}
