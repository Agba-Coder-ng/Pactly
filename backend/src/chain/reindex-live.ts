/**
 * Live RPC seams for the re-index command. Tests never import this module;
 * they inject `fetchEvents`, `readBooking` and `getLedgerWindow` directly.
 */
import {
  Account,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";

import { config } from "../config.js";
import { defaultFetchEvents } from "./events.js";
import type { FetchEvents } from "./events.js";
import type { LedgerWindow, OnChainBooking, ReadBooking } from "./reindex.js";

const RETENTION_LEDGERS = 17_280;

export function realReindexDeps(contractId: string, startLedger: number): {
  fetchEvents: FetchEvents;
  readBooking: ReadBooking;
  getLedgerWindow: () => Promise<LedgerWindow>;
} {
  const server = new rpc.Server(config.sorobanRpcUrl);
  let cachedWindow: LedgerWindow | undefined;
  const getLedgerWindow = async (): Promise<LedgerWindow> => {
    if (cachedWindow) return cachedWindow;
    const latest = await server.getLatestLedger();
    cachedWindow = {
      latestLedger: latest.sequence,
      oldestLedger: Math.max(1, latest.sequence - RETENTION_LEDGERS),
    };
    return cachedWindow;
  };
  let fetchEvents: FetchEvents | undefined;
  return {
    fetchEvents: async (cursor) => {
      if (!fetchEvents) {
        const window = await getLedgerWindow();
        // `getEvents` rejects a start ledger outside the RPC retention
        // window, so the first page begins at the later of the requested
        // ledger and the oldest retained ledger.
        fetchEvents = defaultFetchEvents(server, contractId, Math.max(startLedger, window.oldestLedger));
      }
      return fetchEvents(cursor);
    },
    readBooking: liveReadBooking(server, contractId),
    getLedgerWindow,
  };
}

function liveReadBooking(server: rpc.Server, contractId: string): ReadBooking {
  return async (bookingId) => {
    const source = Keypair.random();
    const account = new Account(source.publicKey(), "0");
    const contract = new Contract(contractId);
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: config.stellarNetworkPassphrase,
    })
      .addOperation(
        contract.call("get_booking", nativeToScVal(Uint8Array.from(Buffer.from(bookingId, "hex")), { type: "bytes" })),
      )
      .setTimeout(30)
      .build();
    const simulation = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(simulation)) {
      if (simulation.error.includes("Error(Contract, #4)")) return undefined;
      throw new Error(simulation.error);
    }
    const retval = simulation.result?.retval;
    if (!retval) throw new Error(`get_booking returned no value for ${bookingId}`);
    const native = scValToNative(retval) as {
      client: string;
      professional: string;
      token: string;
      amount: bigint;
      cancel_deadline: bigint;
      state: number | string;
    };
    return decodeBooking(native);
  };
}

function decodeBooking(native: {
  client: string;
  professional: string;
  token: string;
  amount: bigint;
  cancel_deadline: bigint;
  state: number | string;
}): OnChainBooking {
  const state =
    native.state === 0 || native.state === "Locked"
      ? "Locked"
      : native.state === 1 || native.state === "Released"
        ? "Released"
        : "Refunded";
  return {
    client: String(native.client),
    professional: String(native.professional),
    token: String(native.token),
    amount: native.amount.toString(),
    cancelDeadline: Number(native.cancel_deadline),
    state,
  };
}
