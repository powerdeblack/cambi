// Adaptador Asaas (API v3). Cobrança Pix, consulta de pagamento, transferência Pix e webhook.
// Endpoints e campos conforme a documentação pública do Asaas; conferir no sandbox antes de ligar em produção.
// Chave de API e token do webhook vêm de variáveis de ambiente (ASAAS_API_KEY, ASAAS_WEBHOOK_TOKEN).
import { PaidCharge, PixCharge, PixGateway, PixTransfer, WebhookEvent, centsToDecimal, decimalToCents, safeEqual } from "./gateway";

const KEY_TYPE = { cpf: "CPF", celular: "PHONE", email: "EMAIL", aleatoria: "EVP" } as const;

export class AsaasGateway implements PixGateway {
  readonly name = "asaas";
  constructor(
    private apiKey: string,
    private webhookToken: string,
    private baseUrl = "https://api-sandbox.asaas.com/v3",
    private http: typeof fetch = fetch,
  ) {}

  private async call(method: string, path: string, body?: unknown) {
    const res = await this.http(`${this.baseUrl}${path}`, {
      method,
      headers: { access_token: this.apiKey, "content-type": "application/json", "user-agent": "cambi-gateway" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Asaas ${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }

  async createCharge(input: Parameters<PixGateway["createCharge"]>[0]): Promise<PixCharge> {
    // O Asaas cobra de um "customer": cria (ou reaproveita) pelo CPF do dono da carteira.
    const found = await this.call("GET", `/customers?cpfCnpj=${encodeURIComponent(input.payerDocument)}`);
    const customer = found.data?.[0]?.id ?? (await this.call("POST", "/customers", { name: input.payerName, cpfCnpj: input.payerDocument })).id;
    const due = new Date(Date.now() + input.expiresInSec * 1000).toISOString().slice(0, 10);
    const pay = await this.call("POST", "/payments", {
      customer,
      billingType: "PIX",
      value: Number(centsToDecimal(input.amountCents)),
      dueDate: due,
      externalReference: input.externalId,
      description: "cambI: compra de real digital",
    });
    const qr = await this.call("GET", `/payments/${pay.id}/pixQrCode`);
    return { id: pay.id, externalId: input.externalId, copyPaste: qr.payload, qrPngBase64: qr.encodedImage, expiresAt: qr.expirationDate };
  }

  async getPaidCharge(chargeId: string): Promise<PaidCharge | null> {
    const p = await this.call("GET", `/payments/${encodeURIComponent(chargeId)}`);
    if (p.status !== "RECEIVED" && p.status !== "CONFIRMED") return null;
    const customer = await this.call("GET", `/customers/${encodeURIComponent(p.customer)}`);
    return { id: p.id, externalId: p.externalReference, amountCents: decimalToCents(p.value), payerDocument: customer.cpfCnpj };
  }

  async sendPix(input: Parameters<PixGateway["sendPix"]>[0]): Promise<PixTransfer> {
    // externalReference leva a chave de idempotência: antes de transferir, procura uma transferência já feita.
    const prev = await this.call("GET", `/transfers?externalReference=${encodeURIComponent(input.idempotencyKey)}`);
    const t =
      prev.data?.[0] ??
      (await this.call("POST", "/transfers", {
        value: Number(centsToDecimal(input.amountCents)),
        operationType: "PIX",
        pixAddressKey: input.key,
        pixAddressKeyType: KEY_TYPE[input.keyType],
        description: input.description,
        externalReference: input.idempotencyKey,
      }));
    const status = t.status === "DONE" ? "concluida" : t.status === "FAILED" || t.status === "CANCELLED" ? "falhou" : "pendente";
    return { id: t.id, status };
  }

  parseWebhook(headers: Record<string, string | string[] | undefined>, body: string): WebhookEvent {
    const token = String(headers["asaas-access-token"] ?? "");
    if (!safeEqual(token, this.webhookToken)) throw new Error("webhook do Asaas sem token válido");
    const data = JSON.parse(body) as { event?: string; payment?: { id?: string } };
    if (data.event === "PAYMENT_RECEIVED" || data.event === "PAYMENT_CONFIRMED") return { kind: "cobranca_paga", chargeId: data.payment?.id };
    return { kind: "outro" };
  }
}
