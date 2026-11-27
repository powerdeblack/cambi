// Configuração do serviço de integração. Endereços on-chain vêm do registro do deploy (deployments/*.json);
// segredos (chaves do gateway Pix, token do webhook) só por variável de ambiente ou cofre de segredos, nunca no repo.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PublicKey } from "@solana/web3.js";

export type Cluster = "devnet" | "mainnet-beta";

export interface ChainConfig {
  cluster: Cluster;
  rpc: string;
  program: PublicKey;
  pool: PublicKey;
  mint: [PublicKey, PublicKey]; // [real digital, dólar digital]
  vault: [PublicKey, PublicKey];
  decimals: number;
}

export interface GatewayConfig {
  chain: ChainConfig;
  /** URL pública deste serviço (o Solana Pay chama {publicUrl}/solana-pay/swap). */
  publicUrl: string;
  /** Carteira de tesouraria: entrega o real digital na entrada e recebe o real digital na saída. */
  treasury: PublicKey;
  /** Teto por pedido e teto diário de saída da tesouraria, em centavos (limita o estrago de uma chave vazada). */
  maxOrderCents: bigint;
  maxDailyCents: bigint;
  provider: "mock" | "asaas" | "efi";
  port: number;
}

const need = (name: string, env: NodeJS.ProcessEnv) => {
  const v = env[name];
  if (!v) throw new Error(`Falta a variável de ambiente ${name}`);
  return v;
};

/** Lê o registro do deploy (o mesmo que o app usa) e as variáveis do serviço. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const file = resolve(env.CAMBI_DEPLOYMENT ?? "deployments/devnet-v26.json");
  const d = JSON.parse(readFileSync(file, "utf8"));
  const cluster = (env.CAMBI_CLUSTER ?? d.cluster) as Cluster;
  // Mainnet só com decisão explícita: hoje o programa e as moedas existem só na devnet.
  if (cluster === "mainnet-beta" && env.CAMBI_ALLOW_MAINNET !== "1") {
    throw new Error("Mainnet bloqueada: defina CAMBI_ALLOW_MAINNET=1 só depois das auditorias, com o registro do deploy da mainnet.");
  }
  return {
    chain: {
      cluster,
      rpc: env.CAMBI_RPC ?? d.rpc,
      program: new PublicKey(d.programId),
      pool: new PublicKey(d.pool),
      mint: [new PublicKey(d.brlMint), new PublicKey(d.usdMint)],
      vault: [new PublicKey(d.brlVault), new PublicKey(d.usdVault)],
      decimals: 6,
    },
    publicUrl: need("CAMBI_PUBLIC_URL", env).replace(/\/$/, ""),
    treasury: new PublicKey(need("CAMBI_TREASURY", env)),
    maxOrderCents: BigInt(env.CAMBI_MAX_ORDER_CENTS ?? "1000000"), // R$ 10 mil
    maxDailyCents: BigInt(env.CAMBI_MAX_DAILY_CENTS ?? "10000000"), // R$ 100 mil
    provider: (env.CAMBI_PIX_PROVIDER ?? "mock") as GatewayConfig["provider"],
    port: Number(env.PORT ?? 8787),
  };
}

/** Centavos de real ↔ unidades do token (6 casas). */
export const centsToUnits = (cents: bigint) => cents * 10_000n;
export const unitsToCents = (units: bigint) => units / 10_000n;
