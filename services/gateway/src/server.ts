// Servidor HTTP do serviço de integração (Node puro, sem framework).
//   GET/POST /solana-pay/swap      Transaction Request da troca no pool
//   GET/POST /solana-pay/pix-out   Transaction Request do saque por Pix (envio do real digital à tesouraria)
//   POST     /orders/in            cria cobrança Pix para comprar real digital
//   POST     /orders/out           cria pedido de saque por Pix e devolve o link Solana Pay
//   POST     /webhooks/pix         webhook do gateway Pix (autenticado pelo adaptador)
//   GET      /health
// Os pedidos /orders/* vêm do app depois do login/KYC; em produção ficam atrás de autenticação do usuário.
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { Connection } from "@solana/web3.js";
import { GatewayConfig, loadConfig } from "./config";
import { createInbound, handlePaid } from "./flows/inbound";
import { pollOutbound } from "./flows/outbound";
import { fileSigner, sendFinal } from "./chain/signer";
import { PixGateway } from "./pix/gateway";
import { MockPixGateway } from "./pix/mock";
import { AsaasGateway } from "./pix/asaas";
import { ICON, LABEL, createPixOut, pixOutRequest, swapRequest } from "./solanaPay";
import { MemoryStore, Store } from "./store";

const MAX_BODY = 64 * 1024;

function body(req: IncomingMessage): Promise<string> {
  return new Promise((ok, fail) => {
    let size = 0;
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        fail(new Error("corpo grande demais"));
        req.destroy();
      } else parts.push(c);
    });
    req.on("end", () => ok(Buffer.concat(parts).toString("utf8")));
    req.on("error", fail);
  });
}

function send(res: ServerResponse, status: number, data: unknown) {
  // Solana Pay exige CORS aberto nos endpoints de Transaction Request.
  res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" });
  res.end(JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

export function makeHandler(deps: { cfg: GatewayConfig; store: Store; pix: PixGateway; conn: Connection; sendTreasury: (ixs: any[]) => Promise<string> }) {
  const { cfg, store, pix, conn } = deps;
  return async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (req.method === "OPTIONS") return send(res, 204, {});
      if (url.pathname === "/health") return send(res, 200, { ok: true, cluster: cfg.chain.cluster, provider: pix.name });

      if (url.pathname === "/solana-pay/swap" || url.pathname === "/solana-pay/pix-out") {
        if (req.method === "GET") return send(res, 200, { label: LABEL, icon: ICON });
        const { account } = JSON.parse(await body(req)) as { account?: string };
        if (!account) return send(res, 400, { error: "account obrigatório" });
        const r = url.pathname.endsWith("swap")
          ? await swapRequest(conn, cfg, account, url.searchParams)
          : await pixOutRequest(conn, cfg, store, account, url.searchParams);
        return send(res, 200, r);
      }

      if (req.method === "POST" && url.pathname === "/orders/in") {
        const b = JSON.parse(await body(req));
        const { order, charge } = await createInbound({ cfg, store, pix, sendTreasury: deps.sendTreasury }, { ...b, amountCents: BigInt(b.amountCents) });
        return send(res, 201, { id: order.id, pixCopiaECola: charge.copyPaste, qrPngBase64: charge.qrPngBase64, expiresAt: charge.expiresAt });
      }
      if (req.method === "POST" && url.pathname === "/orders/out") {
        const b = JSON.parse(await body(req));
        return send(res, 201, await createPixOut(cfg, store, { ...b, amountCents: BigInt(b.amountCents) }));
      }

      if (req.method === "POST" && url.pathname === "/webhooks/pix") {
        const raw = await body(req);
        let ev;
        try {
          ev = pix.parseWebhook(req.headers, raw);
        } catch {
          return send(res, 401, { error: "não autorizado" });
        }
        const order = await handlePaid({ cfg, store, pix, sendTreasury: deps.sendTreasury }, ev);
        // 200 sempre que autenticado: o gateway não deve reenviar por causa de uma regra nossa (revisão é interna).
        return send(res, 200, { ok: true, status: order?.status ?? "ignorado" });
      }
      return send(res, 404, { error: "não encontrado" });
    } catch (e) {
      return send(res, 400, { error: (e as Error).message });
    }
  };
}

/** Sobe o serviço: HTTP + listener de saída a cada 10 s. Só devnet enquanto não houver deploy na mainnet. */
export async function main() {
  const cfg = loadConfig();
  const conn = new Connection(cfg.chain.rpc, "confirmed");
  const store = new MemoryStore(); // produção: Postgres (ver README)
  const pix: PixGateway =
    cfg.provider === "asaas"
      ? new AsaasGateway(process.env.ASAAS_API_KEY ?? "", process.env.ASAAS_WEBHOOK_TOKEN ?? "", process.env.ASAAS_BASE_URL)
      : new MockPixGateway(process.env.MOCK_WEBHOOK_TOKEN);
  const signer = fileSigner(process.env.CAMBI_TREASURY_KEYFILE ?? "");
  if (!signer.publicKey.equals(cfg.treasury)) throw new Error("A chave da tesouraria não bate com CAMBI_TREASURY");
  const sendTreasury = (ixs: any[]) => sendFinal(conn, signer, ixs);
  createServer(makeHandler({ cfg, store, pix, conn, sendTreasury })).listen(cfg.port, () => console.log(`cambi-gateway em :${cfg.port} (${cfg.chain.cluster}, ${pix.name})`));
  const tick = async () => {
    try {
      for (const o of await pollOutbound({ cfg, store, pix, conn })) console.log(`saída ${o.id}: ${o.status}`);
    } catch (e) {
      console.error("listener:", (e as Error).message);
    }
    setTimeout(tick, 10_000);
  };
  void tick();
}

if (process.argv[1]?.endsWith("server.ts")) void main();
