// Estado dos pedidos de entrada (Pix → token) e saída (token → Pix). Cada pedido anda numa máquina de estados e
// cada passo externo tem chave de idempotência: webhook repetido, RPC repetida ou reinício do serviço nunca pagam
// duas vezes. Em produção: Postgres com UNIQUE nas chaves e transação por mudança de estado. Aqui: memória, para
// testes e devnet.

export type InStatus = "aguardando_pix" | "pix_recebido" | "enviando_token" | "liquidado" | "revisao";
export type OutStatus = "aguardando_token" | "token_recebido" | "enviando_pix" | "liquidado" | "revisao";

export interface InboundOrder {
  id: string; // também é o txid/externalReference da cobrança Pix
  wallet: string; // carteira Solana que recebe o real digital
  cpf: string; // dono da carteira (KYC); o Pix precisa vir dessa pessoa
  amountCents: bigint;
  status: InStatus;
  chargeId?: string;
  signature?: string; // transação na Solana que entregou o token
  note?: string;
}

export interface OutboundOrder {
  id: string; // código curto que vai no memo da transação ("cambI ref <id>")
  wallet: string; // carteira que vai enviar o real digital
  pixKey: string; // fica só aqui, fora da blockchain (LGPD)
  pixKeyType: "cpf" | "celular" | "email" | "aleatoria";
  amountCents: bigint;
  status: OutStatus;
  signature?: string; // transação na Solana que trouxe o token
  transferId?: string; // id do Pix no gateway
  note?: string;
}

export interface Store {
  putIn(o: InboundOrder): Promise<void>;
  getIn(id: string): Promise<InboundOrder | undefined>;
  putOut(o: OutboundOrder): Promise<void>;
  getOut(id: string): Promise<OutboundOrder | undefined>;
  /** Marca uma chave como usada; devolve false se ela já tinha sido usada (idempotência). */
  claim(key: string): Promise<boolean>;
  /** Último cursor lido de um endereço na Solana (assinatura mais recente processada). */
  getCursor(name: string): Promise<string | undefined>;
  setCursor(name: string, sig: string): Promise<void>;
  /** Soma de saídas da tesouraria no dia (centavos), para o teto diário. */
  addDaily(day: string, cents: bigint): Promise<bigint>;
}

export class MemoryStore implements Store {
  private ins = new Map<string, InboundOrder>();
  private outs = new Map<string, OutboundOrder>();
  private keys = new Set<string>();
  private cursors = new Map<string, string>();
  private daily = new Map<string, bigint>();
  async putIn(o: InboundOrder) {
    this.ins.set(o.id, { ...o });
  }
  async getIn(id: string) {
    const o = this.ins.get(id);
    return o && { ...o };
  }
  async putOut(o: OutboundOrder) {
    this.outs.set(o.id, { ...o });
  }
  async getOut(id: string) {
    const o = this.outs.get(id);
    return o && { ...o };
  }
  async claim(key: string) {
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    return true;
  }
  async getCursor(name: string) {
    return this.cursors.get(name);
  }
  async setCursor(name: string, sig: string) {
    this.cursors.set(name, sig);
  }
  async addDaily(day: string, cents: bigint) {
    const v = (this.daily.get(day) ?? 0n) + cents;
    this.daily.set(day, v);
    return v;
  }
}
