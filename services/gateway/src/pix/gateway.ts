// Contrato comum dos gateways Pix. Cada provedor (Asaas, Efí, ...) é um adaptador deste contrato; o resto do
// serviço não sabe qual está em uso. Valores sempre em centavos (bigint), nunca em ponto flutuante.

export interface PixCharge {
  id: string; // id da cobrança no provedor
  externalId: string; // nosso id do pedido
  copyPaste: string; // Pix copia e cola (BR Code)
  qrPngBase64?: string;
  expiresAt?: string;
}

export interface PaidCharge {
  id: string;
  externalId: string;
  amountCents: bigint;
  /** CPF/CNPJ de quem pagou, quando o provedor informa: tem de ser o dono da carteira (KYC). */
  payerDocument?: string;
  endToEndId?: string;
}

export interface PixTransfer {
  id: string;
  status: "pendente" | "concluida" | "falhou";
}

/** Evento de webhook já autenticado e normalizado. `chargeId` sempre é reconferido na API antes de agir. */
export interface WebhookEvent {
  kind: "cobranca_paga" | "outro";
  chargeId?: string;
}

export interface PixGateway {
  readonly name: string;
  createCharge(input: { externalId: string; amountCents: bigint; payerName: string; payerDocument: string; expiresInSec: number }): Promise<PixCharge>;
  /** Consulta direta (fonte da verdade): o corpo do webhook nunca basta para liberar dinheiro. */
  getPaidCharge(chargeId: string): Promise<PaidCharge | null>;
  sendPix(input: { idempotencyKey: string; amountCents: bigint; key: string; keyType: "cpf" | "celular" | "email" | "aleatoria"; description: string }): Promise<PixTransfer>;
  /** Autentica e lê o webhook. Lança erro se a assinatura/token não confere. */
  parseWebhook(headers: Record<string, string | string[] | undefined>, body: string): WebhookEvent;
}

/** Comparação em tempo constante para tokens de webhook. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** "123.45" ↔ 12345n, sem passar por float. */
export function decimalToCents(v: string | number): bigint {
  const s = typeof v === "number" ? v.toFixed(2) : v.trim();
  const m = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(s);
  if (!m) throw new Error(`Valor inválido: ${v}`);
  return BigInt(m[1]) * 100n + BigInt((m[2] ?? "0").padEnd(2, "0"));
}
export const centsToDecimal = (c: bigint) => `${c / 100n}.${(c % 100n).toString().padStart(2, "0")}`;
