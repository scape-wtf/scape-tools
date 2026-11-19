/** Bounded host-owned market data. Definitions never receive networking or credentials. */
import { exactKeys, record } from './api.js';

export interface GizmoMarketToken {
  /** Omitted for legacy Solana tokens. Ethereum means mainnet only. */
  chain?: 'ethereum';
  address: string;
  symbol: string;
  name: string;
}
export interface GizmoMarket {
  kind: 'solana-token' | 'polymarket';
  field: string;
  action: string;
  /** Shared field: 'label' (default) or 'card'. */
  displayField?: string;
}
export function validSolanaMint(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
}
/** Canonical Ethereum mainnet contract identity; other EVM networks are not supported. */
export function validEthereumToken(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value) && !/^0x0{40}$/.test(value);
}
export function validGizmoMarketToken(value: unknown): value is GizmoMarketToken | null {
  const text = (v: unknown, max: number) =>
    typeof v === 'string' &&
    v.trim().length > 0 &&
    v.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(v);
  return (
    value === null ||
    (record(value) &&
      exactKeys(value, ['address', 'symbol', 'name', 'chain']) &&
      (value.chain === undefined
        ? validSolanaMint(value.address)
        : value.chain === 'ethereum' && validEthereumToken(value.address)) &&
      text(value.symbol, 24) &&
      text(value.name, 100))
  );
}
export function validGizmoMarket(value: unknown): value is GizmoMarket {
  const identifier = (v: unknown) =>
    typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(v);
  return (
    record(value) &&
    exactKeys(value, ['kind', 'field', 'action', 'displayField']) &&
    (value.kind === 'solana-token' || value.kind === 'polymarket') &&
    identifier(value.field) &&
    identifier(value.action) &&
    (value.displayField === undefined ||
      (identifier(value.displayField) && value.displayField !== value.field))
  );
}

/** A selected market identity. Prices, outcomes and resolution stay transient host data. */
export interface GizmoPredictionMarket {
  id: string;
  question: string;
  /** Read compatibility for the original outcome-selection format; new writes omit this. */
  outcome?: string;
}

export function validGizmoPredictionMarket(value: unknown): value is GizmoPredictionMarket | null {
  const text = (input: unknown, max: number) =>
    typeof input === 'string' &&
    input.trim().length > 0 &&
    input.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(input);
  return (
    value === null ||
    (record(value) &&
      exactKeys(value, ['id', 'question', 'outcome']) &&
      typeof value.id === 'string' &&
      /^[0-9]{1,20}$/.test(value.id) &&
      text(value.question, 300) &&
      (value.outcome === undefined || text(value.outcome, 100)))
  );
}

/** Validate state against the declared provider, including imported action results. */
export function validGizmoMarketSelection(market: GizmoMarket, value: unknown): boolean {
  return market.kind === 'polymarket'
    ? validGizmoPredictionMarket(value)
    : validGizmoMarketToken(value);
}
