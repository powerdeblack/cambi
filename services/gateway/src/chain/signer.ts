// Quem assina pela tesouraria. Em produção, uma chave em KMS/HSM (a chave privada nunca sai do cofre) e com
// saldo limitado ao giro do dia; aqui, um arquivo de chave só para a devnet.
import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";

export interface TreasurySigner {
  publicKey: PublicKey;
  sign(tx: Transaction): Promise<Transaction>;
}

/** SÓ DEVNET: chave em arquivo (formato do solana-keygen). */
export function fileSigner(path: string): TreasurySigner {
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
  return {
    publicKey: kp.publicKey,
    async sign(tx) {
      tx.partialSign(kp);
      return tx;
    },
  };
}

/** Envia e espera `finalized`: dinheiro de verdade só anda com confirmação final. */
export async function sendFinal(conn: Connection, signer: TreasurySigner, ixs: TransactionInstruction[]): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("finalized");
  const tx = new Transaction({ feePayer: signer.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
  const signed = await signer.sign(tx);
  const sig = await conn.sendRawTransaction(signed.serialize(), { preflightCommitment: "confirmed" });
  const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "finalized");
  if (res.value.err) throw new Error(`Transação ${sig} falhou: ${JSON.stringify(res.value.err)}`);
  return sig;
}
