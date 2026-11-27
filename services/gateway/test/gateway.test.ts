// Testes do serviço de integração: rode com `npx tsx --test services/gateway/test/*.test.ts` na raiz do repositório.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { GatewayConfig } from "../src/config";
import { MemoryStore } from "../src/store";
import { MockPixGateway } from "../src/pix/mock";
import { AsaasGateway } from "../src/pix/asaas";
import { centsToDecimal, decimalToCents } from "../src/pix/gateway";
import { createInbound, handlePaid } from "../src/flows/inbound";
import { incomingTransfer, settle } from "../src/flows/outbound";
import { createPixOut, transactionRequestLink } from "../src/solanaPay";
import { BRL, ata, swapIx } from "../src/chain/pool";

const dep = JSON.parse(readFileSync("deployments/devnet-v26.json", "utf8"));
const treasury = Keypair.generate().publicKey;
const cfg: GatewayConfig = {
  chain: {
    cluster: "devnet",
    rpc: dep.rpc,
    program: new PublicKey(dep.programId),
    pool: new PublicKey(dep.pool),
    mint: [new PublicKey(dep.brlMint), new PublicKey(dep.usdMint)],
    vault: [new PublicKey(dep.brlVault), new PublicKey(dep.usdVault)],
    decimals: 6,
  },
  publicUrl: "https://api.cambi.test",
  treasury,
  maxOrderCents: 1_000_000n,
  maxDailyCents: 3_000_00n,
  provider: "mock",
  port: 0,
};
const wallet = Keypair.generate().publicKey.toBase58();
const CPF = "52998224725";

function setup() {
  const store = new MemoryStore();
  const pix = new MockPixGateway("segredo");
  const sent: unknown[][] = [];
  const sendTreasury = async (ixs: unknown[]) => {
    sent.push(ixs);
    return `sig${sent.length}`;
  };
  return { store, pix, sent, d: { cfg, store, pix, sendTreasury } };
}

test("valores em centavos sem ponto flutuante", () => {
  assert.equal(decimalToCents("10.5"), 1050n);
  assert.equal(decimalToCents(0.1 + 0.2), 30n);
  assert.equal(centsToDecimal(1005n), "10.05");
});

test("entrada: Pix pago entrega o real digital uma vez só, mesmo com webhook repetido", async () => {
  const { store, pix, sent, d } = setup();
  const { order } = await createInbound(d, { wallet, cpf: "529.982.247-25", name: "Ana", amountCents: 150_00n });
  assert.match(order.id, /^[a-z0-9]{26,35}$/i);
  const ev = pix.parseWebhook({ "x-webhook-token": "segredo" }, JSON.stringify({ event: "paid", chargeId: order.chargeId }));
  assert.equal(await handlePaid(d, ev), null); // webhook antes do pagamento real: nada muda
  pix.pay(order.chargeId!);
  const done = await handlePaid(d, ev);
  assert.equal(done?.status, "liquidado");
  assert.equal(done?.signature, "sig1");
  await handlePaid(d, ev);
  await handlePaid(d, ev);
  assert.equal(sent.length, 1);
  assert.equal((await store.getIn(order.id))?.status, "liquidado");
});

test("entrada: Pix de outra pessoa ou acima do teto diário vai para revisão, sem token", async () => {
  const { pix, sent, d } = setup();
  const a = (await createInbound(d, { wallet, cpf: CPF, name: "Ana", amountCents: 100_00n })).order;
  pix.pay(a.chargeId!, "11144477735");
  assert.equal((await handlePaid(d, { kind: "cobranca_paga", chargeId: a.chargeId }))?.note, "Pix pago por outra pessoa");
  const b = (await createInbound(d, { wallet, cpf: CPF, name: "Ana", amountCents: 2_500_00n })).order;
  const c = (await createInbound(d, { wallet, cpf: CPF, name: "Ana", amountCents: 1_000_00n })).order;
  pix.pay(b.chargeId!);
  pix.pay(c.chargeId!);
  assert.equal((await handlePaid(d, { kind: "cobranca_paga", chargeId: b.chargeId }))?.status, "liquidado");
  const capped = await handlePaid(d, { kind: "cobranca_paga", chargeId: c.chargeId });
  assert.equal(capped?.note, "teto diário da tesouraria atingido");
  assert.equal(sent.length, 1);
  await assert.rejects(createInbound(d, { wallet, cpf: CPF, name: "Ana", amountCents: 1_000_001n }), /limite/);
});

test("webhook sem o token certo é recusado", () => {
  const pix = new MockPixGateway("segredo");
  assert.throws(() => pix.parseWebhook({ "x-webhook-token": "errado" }, "{}"), /token/);
});

test("saída: token na tesouraria com o memo do pedido paga o Pix uma vez; carteira errada vai para revisão", async () => {
  const { store, pix } = setup();
  const { id, link } = await createPixOut(cfg, store, { wallet, pixKey: CPF, pixKeyType: "cpf", amountCents: 80_00n });
  assert.match(link, /^solana:https%3A%2F%2Fapi\.cambi\.test%2Fsolana-pay%2Fpix-out%3Forder%3D/);
  const inc = { signature: "5xyz", from: wallet, units: 80_000_000n, memo: `cambI ref ${id}` };
  assert.equal((await settle({ store, pix }, inc))?.status, "liquidado");
  await settle({ store, pix }, inc);
  assert.equal(pix.transfers.length, 1);
  assert.equal(pix.transfers[0].idempotencyKey, "5xyz");

  const other = await createPixOut(cfg, store, { wallet, pixKey: CPF, pixKeyType: "cpf", amountCents: 10_00n });
  const bad = await settle({ store, pix }, { signature: "6abc", from: Keypair.generate().publicKey.toBase58(), units: 10_000_000n, memo: `cambI ref ${other.id}` });
  assert.equal(bad?.note, "token veio de outra carteira");
  assert.equal(await settle({ store, pix }, { signature: "7def", from: wallet, units: 1n, memo: "sem pedido" }), null);
});

test("saída: lê a transferência de entrada e o memo de uma transação já decodificada pela RPC", () => {
  const tAta = ata(cfg.chain, treasury, BRL).toBase58();
  const tx = {
    meta: { err: null },
    transaction: {
      message: {
        instructions: [
          { program: "spl-token", parsed: { type: "transferChecked", info: { destination: tAta, mint: dep.brlMint, authority: wallet, tokenAmount: { amount: "80000000" } } } },
          { program: "spl-memo", parsed: "cambI ref o123" },
        ],
      },
    },
  } as any;
  assert.deepEqual(incomingTransfer(tx, "s1", tAta, dep.brlMint), { signature: "s1", from: wallet, units: 80_000_000n, memo: "cambI ref o123" });
  assert.equal(incomingTransfer(tx, "s1", tAta, dep.usdMint), null); // outra moeda não conta
});

test("swap do Solana Pay: mesma ordem de contas do IDL do v2.6, referência como conta extra", () => {
  const idl = JSON.parse(readFileSync("idl/cambi_pool_v26.json", "utf8"));
  const names = idl.instructions.find((i: { name: string }) => i.name === "swap").accounts.map((a: { name: string }) => a.name);
  const owner = Keypair.generate().publicKey;
  const ref = Keypair.generate().publicKey;
  const ix = swapIx(cfg.chain, owner, BRL, 100_000_000n, 18_000_000n, null, ref);
  assert.equal(ix.keys.length, names.length + 1);
  assert.equal(ix.keys[names.indexOf("user")].pubkey.toBase58(), owner.toBase58());
  assert.equal(ix.keys[names.indexOf("pool")].pubkey.toBase58(), dep.pool);
  assert.equal(ix.keys[ix.keys.length - 1].pubkey.toBase58(), ref.toBase58());
  assert.deepEqual([...ix.data.subarray(0, 8)], idl.instructions.find((i: { name: string }) => i.name === "swap").discriminator);
});

test("link Solana Pay leva a URL codificada", () => {
  const l = transactionRequestLink("https://api.cambi.test", "solana-pay/swap", { side: "BRL", amount: "100000000" });
  assert.equal(decodeURIComponent(l.slice("solana:".length)), "https://api.cambi.test/solana-pay/swap?side=BRL&amount=100000000");
});

test("Asaas: cobrança, consulta, Pix idempotente e webhook, contra respostas simuladas", async () => {
  const calls: string[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url.replace("https://sandbox", "")}`);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (url.includes("/customers?")) return json({ data: [] });
    if (url.endsWith("/customers") && init.method === "POST") return json({ id: "cus_1" });
    if (url.endsWith("/payments") && init.method === "POST") return json({ id: "pay_1" });
    if (url.endsWith("/pixQrCode")) return json({ payload: "000201...", encodedImage: "iVBOR", expirationDate: "2026-12-01" });
    if (url.endsWith("/payments/pay_1")) return json({ id: "pay_1", status: "RECEIVED", value: 150.5, externalReference: "in1", customer: "cus_1" });
    if (url.endsWith("/customers/cus_1")) return json({ cpfCnpj: CPF });
    if (url.includes("/transfers?externalReference=")) return json({ data: calls.filter((c) => c.startsWith("POST") && c.includes("/transfers")).length ? [{ id: "tr_1", status: "DONE" }] : [] });
    if (url.endsWith("/transfers")) return json({ id: "tr_1", status: "PENDING" });
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const a = new AsaasGateway("chave", "tok", "https://sandbox", fake);
  const ch = await a.createCharge({ externalId: "in1", amountCents: 150_50n, payerName: "Ana", payerDocument: CPF, expiresInSec: 1800 });
  assert.equal(ch.copyPaste, "000201...");
  assert.deepEqual(await a.getPaidCharge("pay_1"), { id: "pay_1", externalId: "in1", amountCents: 150_50n, payerDocument: CPF });
  assert.equal((await a.sendPix({ idempotencyKey: "sig1", amountCents: 80_00n, key: CPF, keyType: "cpf", description: "x" })).status, "pendente");
  assert.equal((await a.sendPix({ idempotencyKey: "sig1", amountCents: 80_00n, key: CPF, keyType: "cpf", description: "x" })).status, "concluida");
  assert.equal(calls.filter((c) => c === "POST /transfers").length, 1);
  assert.deepEqual(a.parseWebhook({ "asaas-access-token": "tok" }, JSON.stringify({ event: "PAYMENT_RECEIVED", payment: { id: "pay_1" } })), { kind: "cobranca_paga", chargeId: "pay_1" });
  assert.throws(() => a.parseWebhook({ "asaas-access-token": "x" }, "{}"));
});
