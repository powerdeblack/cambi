// Gateway de mentira para testes e devnet: guarda cobranças e Pix em memória e deixa o teste "pagar" uma cobrança.
import { PaidCharge, PixCharge, PixGateway, PixTransfer, WebhookEvent, safeEqual } from "./gateway";

export class MockPixGateway implements PixGateway {
  readonly name = "mock";
  charges = new Map<string, { charge: PixCharge; amountCents: bigint; payerDocument: string; paid: boolean }>();
  transfers: { idempotencyKey: string; amountCents: bigint; key: string; transfer: PixTransfer }[] = [];
  constructor(private webhookToken = "token-de-teste") {}

  async createCharge(input: Parameters<PixGateway["createCharge"]>[0]): Promise<PixCharge> {
    const charge = { id: `cob_${this.charges.size + 1}`, externalId: input.externalId, copyPaste: `00020126MOCK${input.externalId}` };
    this.charges.set(charge.id, { charge, amountCents: input.amountCents, payerDocument: input.payerDocument, paid: false });
    return charge;
  }

  /** Só nos testes: simula o pagamento (com outro CPF, se quiser testar Pix de terceiro). */
  pay(chargeId: string, payerDocument?: string) {
    const c = this.charges.get(chargeId);
    if (!c) throw new Error("cobrança inexistente");
    c.paid = true;
    if (payerDocument) c.payerDocument = payerDocument;
  }

  async getPaidCharge(chargeId: string): Promise<PaidCharge | null> {
    const c = this.charges.get(chargeId);
    if (!c?.paid) return null;
    return { id: chargeId, externalId: c.charge.externalId, amountCents: c.amountCents, payerDocument: c.payerDocument };
  }

  async sendPix(input: Parameters<PixGateway["sendPix"]>[0]): Promise<PixTransfer> {
    const again = this.transfers.find((t) => t.idempotencyKey === input.idempotencyKey);
    if (again) return again.transfer;
    const transfer: PixTransfer = { id: `pix_${this.transfers.length + 1}`, status: "concluida" };
    this.transfers.push({ idempotencyKey: input.idempotencyKey, amountCents: input.amountCents, key: input.key, transfer });
    return transfer;
  }

  parseWebhook(headers: Record<string, string | string[] | undefined>, body: string): WebhookEvent {
    const token = String(headers["x-webhook-token"] ?? "");
    if (!safeEqual(token, this.webhookToken)) throw new Error("webhook sem token válido");
    const data = JSON.parse(body) as { event?: string; chargeId?: string };
    return data.event === "paid" ? { kind: "cobranca_paga", chargeId: data.chargeId } : { kind: "outro" };
  }
}
