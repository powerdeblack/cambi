// Adaptador Efí (API Pix padrão Bacen): cobrança imediata (cob), webhook por chave Pix e envio de Pix.
// ESQUELETO: a Efí exige OAuth com certificado do cliente (mTLS, arquivo .p12), que o fetch do Node não faz sozinho;
// o transporte fica para quando houver conta e certificado. Os formatos abaixo seguem o padrão do Bacen
// (/v2/cob, /v2/webhook) e o envio da Efí (/v3/gn/pix); conferir na documentação da Efí antes de usar.
import { PaidCharge, PixCharge, PixGateway, PixTransfer, WebhookEvent, centsToDecimal, decimalToCents } from "./gateway";

/** Transporte autenticado (OAuth + mTLS). Implementar com https.request({ pfx, passphrase }). */
export interface EfiTransport {
  call(method: string, path: string, body?: unknown): Promise<any>;
}

export class EfiGateway implements PixGateway {
  readonly name = "efi";
  constructor(
    private t: EfiTransport,
    private pixKey: string, // chave Pix da conta que recebe e envia
  ) {}

  async createCharge(input: Parameters<PixGateway["createCharge"]>[0]): Promise<PixCharge> {
    // txid do Bacen: 26 a 35 caracteres alfanuméricos; o nosso id do pedido já sai nesse formato.
    const txid = input.externalId;
    const doc = input.payerDocument.replace(/\D/g, "");
    const cob = await this.t.call("PUT", `/v2/cob/${txid}`, {
      calendario: { expiracao: input.expiresInSec },
      devedor: doc.length === 14 ? { cnpj: doc, nome: input.payerName } : { cpf: doc, nome: input.payerName },
      valor: { original: centsToDecimal(input.amountCents) },
      chave: this.pixKey,
      solicitacaoPagador: "cambI: compra de real digital",
    });
    const qr = await this.t.call("GET", `/v2/loc/${cob.loc.id}/qrcode`);
    return { id: txid, externalId: txid, copyPaste: qr.qrcode, qrPngBase64: qr.imagemQrcode };
  }

  async getPaidCharge(txid: string): Promise<PaidCharge | null> {
    const cob = await this.t.call("GET", `/v2/cob/${txid}`);
    if (cob.status !== "CONCLUIDA" || !cob.pix?.length) return null;
    const pix = cob.pix[0];
    return {
      id: txid,
      externalId: txid,
      amountCents: decimalToCents(pix.valor),
      payerDocument: pix.pagador?.cpf ?? pix.pagador?.cnpj,
      endToEndId: pix.endToEndId,
    };
  }

  async sendPix(input: Parameters<PixGateway["sendPix"]>[0]): Promise<PixTransfer> {
    // O idEnvio é a chave de idempotência da própria Efí: repetir o PUT com o mesmo id não paga duas vezes.
    const idEnvio = input.idempotencyKey.replace(/[^A-Za-z0-9]/g, "").slice(0, 35);
    const r = await this.t.call("PUT", `/v3/gn/pix/${idEnvio}`, {
      valor: centsToDecimal(input.amountCents),
      pagador: { chave: this.pixKey, infoPagador: input.description.slice(0, 140) },
      favorecido: { chave: input.key },
    });
    return { id: r.e2eId ?? idEnvio, status: r.status === "REALIZADO" ? "concluida" : r.status === "NAO_REALIZADO" ? "falhou" : "pendente" };
  }

  parseWebhook(_headers: Record<string, string | string[] | undefined>, body: string): WebhookEvent {
    // A Efí autentica o webhook por mTLS (o certificado dela no proxy reverso). Este método assume que o proxy já
    // recusou chamadas sem o certificado; mesmo assim, o pagamento é sempre reconferido em getPaidCharge.
    const data = JSON.parse(body) as { pix?: { txid?: string }[] };
    const txid = data.pix?.[0]?.txid;
    return txid ? { kind: "cobranca_paga", chargeId: txid } : { kind: "outro" };
  }
}
