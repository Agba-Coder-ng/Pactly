/**
 * Passkey Kit session route: a `C…` smart-wallet id becomes a Pactly JWT.
 * Sponsorship cases substitute local transaction and RPC fixtures.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Address, Asset, BASE_FEE, Keypair, Operation, StrKey, Transaction, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";

import { config } from "../src/config.js";
import { reserveSponsorship } from "../src/db/sponsorship.js";
import { RateLimitStore, SPONSOR_PATH } from "../src/http/rateLimit.js";
import { createApp } from "../src/app.js";
import { verifyPactlyJwt } from "../src/auth/challenge.js";
import { PASSKEY_KIT_SECRET_MARKER, passkeyKitRailKeypair } from "../src/auth/passkeyKit.js";
import { getUserByWalletAddress, insertUser } from "../src/db/users.js";
import { closeDatabase, openTestDatabase } from "./helpers.js";

function postJson(app: ReturnType<typeof createApp>, path: string, body: unknown) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("POST /auth/passkey-kit/session issues a JWT for the G… rail behind a C… contract and refuses a G… address", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);

    const missing = await postJson(app, "/auth/passkey-kit/session", {});
    assert.equal(missing.status, 400);

    const classic = await postJson(app, "/auth/passkey-kit/session", {
      contractId: "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
    });
    assert.equal(classic.status, 400);
    const classicBody = (await classic.json()) as { code: string };
    assert.equal(classicBody.code, "PASSKEY_KIT_ACCOUNT");

    // A well-formed contract id (not necessarily on-ledger — session only
    // records identity; deploy is a separate submit).
    const bytes = Buffer.alloc(32, 7);
    const contractId = StrKey.encodeContract(bytes);
    const railAddress = passkeyKitRailKeypair(contractId).publicKey();
    const created = await postJson(app, "/auth/passkey-kit/session", { contractId });
    assert.equal(created.status, 201);
    const session = (await created.json()) as { token: string; walletAddress: string; contractId: string };
    assert.equal(session.walletAddress, railAddress);
    assert.equal(session.contractId, contractId);
    assert.ok(StrKey.isValidEd25519PublicKey(session.walletAddress));
    const verified = await verifyPactlyJwt(session.token);
    assert.equal(verified.walletAddress, railAddress);

    const user = await getUserByWalletAddress(result.db, railAddress);
    assert.ok(user);
    assert.notEqual(user.encryptedSecret, PASSKEY_KIT_SECRET_MARKER);
    assert.equal(await getUserByWalletAddress(result.db, contractId), undefined);

    const again = await postJson(app, "/auth/passkey-kit/session", { contractId });
    assert.equal(again.status, 201);
    const againBody = (await again.json()) as { walletAddress: string };
    assert.equal(againBody.walletAddress, railAddress);
  } finally {
    closeDatabase(result);
  }
});

test("POST /auth/passkey-kit/session migrates a leftover C… marker row onto the G… rail", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const bytes = Buffer.alloc(32, 9);
    const contractId = StrKey.encodeContract(bytes);
    const railAddress = passkeyKitRailKeypair(contractId).publicKey();
    await insertUser(result.db, {
      id: "legacy-passkey-kit",
      displayName: "",
      walletAddress: contractId,
      encryptedSecret: PASSKEY_KIT_SECRET_MARKER,
      createdAt: 1,
    });

    const created = await postJson(app, "/auth/passkey-kit/session", { contractId });
    assert.equal(created.status, 201);
    const session = (await created.json()) as { walletAddress: string };
    assert.equal(session.walletAddress, railAddress);
    assert.equal(await getUserByWalletAddress(result.db, contractId), undefined);
    const user = await getUserByWalletAddress(result.db, railAddress);
    assert.ok(user);
    assert.equal(user.id, "legacy-passkey-kit");
    assert.notEqual(user.encryptedSecret, PASSKEY_KIT_SECRET_MARKER);
  } finally {
    closeDatabase(result);
  }
});

test("POST /auth/passkey-kit/submit refuses a missing envelope", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db);
    const response = await postJson(app, "/auth/passkey-kit/submit", {});
    assert.equal(response.status, 400);
  } finally {
    closeDatabase(result);
  }
});

test("wallet sponsorship classifies before RPC and rejects unapproved operation classes", async () => {
  const result = openTestDatabase();
  try {
    const observed: string[] = [];
    const app = createApp(result.db, {
      rateLimit: { store: new RateLimitStore() },
      submitSponsoredWallet: async (_, call) => {
        observed.push(call.classification);
        return { hash: "fixture-hash" };
      },
    });
    const allowed = await postJson(app, SPONSOR_PATH, { xdr: deployEnvelope() });
    assert.equal(allowed.status, 200);
    const badWasm = await postJson(app, SPONSOR_PATH, { xdr: deployEnvelope("ff".repeat(32)) });
    assert.equal(badWasm.status, 403);
    assert.equal((await badWasm.json() as { code: string }).code, "SPONSOR_WASM");
    const arbitrary = TransactionBuilder.fromXDR(otherContractEnvelope(), config.stellarNetworkPassphrase) as Transaction;
    const bump = TransactionBuilder.buildFeeBumpTransaction(Keypair.random(), "200", arbitrary, config.stellarNetworkPassphrase);
    const denied = await postJson(app, SPONSOR_PATH, { xdr: arbitrary.toXDR() });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json() as { code: string }).code, "SPONSOR_CONTRACT");
    const preBumped = await postJson(app, SPONSOR_PATH, { xdr: bump.toXDR() });
    assert.equal(preBumped.status, 403);
    assert.equal((await preBumped.json() as { code: string }).code, "SPONSOR_ALREADY_BUMPED");

    const source = Keypair.random().publicKey();
    const classic = new TransactionBuilder(new Account(source, "0"), {
      fee: BASE_FEE, networkPassphrase: config.stellarNetworkPassphrase,
    }).addOperation(Operation.payment({ destination: Keypair.random().publicKey(), amount: "1", asset: Asset.native() }))
      .setTimeout(30).build();
    assert.equal((await postJson(app, SPONSOR_PATH, { xdr: classic.toXDR() })).status, 403);
    assert.equal((await postJson(app, SPONSOR_PATH, { xdr: "not an envelope" })).status, 400);
    assert.deepEqual(observed, ["wallet_deploy"]);
  } finally {
    closeDatabase(result);
  }
});

test("deployment limits are keyed by IP and do not consume the discovery bucket", async () => {
  const result = openTestDatabase();
  try {
    const app = createApp(result.db, {
      rateLimit: {
        trustProxy: true, store: new RateLimitStore(),
        sponsorDeployment: { max: 1, windowSeconds: 60 },
      },
      submitSponsoredWallet: async () => ({ hash: "fixture" }),
    });
    const submit = (ip: string) => app.request(SPONSOR_PATH, {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify({ xdr: deployEnvelope() }),
    });
    assert.equal((await submit("192.0.2.1")).status, 200);
    const limited = await submit("192.0.2.1");
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get("Retry-After"));
    assert.equal((await submit("192.0.2.2")).status, 200);
    assert.equal((await app.request("/categories", { headers: { "x-forwarded-for": "192.0.2.1" } })).status, 200);
  } finally {
    closeDatabase(result);
  }
});

test("sponsor refuses above the simulated fee ceiling and above the daily reservation", async t => {
  const result = openTestDatabase();
  try {
    let proposedFee = config.passkeySponsorMaxFee + 1;
    t.mock.method(rpc.Server.prototype, "getAccount", async (address: string) => new Account(address, "0"));
    t.mock.method(rpc.Server.prototype, "prepareTransaction", async () => ({
      fee: String(proposedFee), sign: () => undefined, hash: () => Buffer.alloc(32),
    }));
    const broadcast = t.mock.method(rpc.Server.prototype, "sendTransaction", async () => {
      throw new Error("This test should never broadcast");
    });
    const app = createApp(result.db, { rateLimit: { store: new RateLimitStore() } });
    const limit = await postJson(app, SPONSOR_PATH, { xdr: deployEnvelope() });
    assert.equal(limit.status, 403);
    assert.equal((await limit.json() as { code: string }).code, "SPONSOR_FEE_LIMIT");

    proposedFee = 100;
    const day = new Date().toISOString().slice(0, 10);
    assert.equal(reserveSponsorship(result.db, {
      id: "previous", day, classification: "wallet_deploy", caller: "fixture",
      hash: "first", reservedFee: config.passkeySponsorDailyBudget,
    }, config.passkeySponsorDailyBudget), true);
    const exhausted = await postJson(app, SPONSOR_PATH, { xdr: deployEnvelope() });
    assert.equal(exhausted.status, 503);
    assert.equal((await exhausted.json() as { code: string }).code, "SPONSOR_BUDGET");
    assert.equal(broadcast.mock.callCount(), 0);
  } finally {
    closeDatabase(result);
  }
});

function envelope(func: xdr.HostFunction, root: xdr.SorobanAuthorizedFunction, signer: string) {
  const auth = new xdr.SorobanAuthorizationEntry({
    rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: root, subInvocations: [] }),
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: Address.fromString(signer).toScAddress(), nonce: 1n, signatureExpirationLedger: 500,
      signature: xdr.ScVal.scvVoid(),
    })),
  });
  return new TransactionBuilder(new Account(Keypair.random().publicKey(), "0"), {
    fee: BASE_FEE, networkPassphrase: config.stellarNetworkPassphrase,
  }).addOperation(Operation.invokeHostFunction({ func, auth: [auth] })).setTimeout(30).build().toXDR();
}

function deployEnvelope(wasm = config.passkeyWalletWasmHash) {
  const creator = Address.fromString(config.passkeyDeployFactory).toScAddress();
  const args = new xdr.CreateContractArgsV2({
    contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({
      address: creator, salt: new xdr.Uint256Bytes(new Uint8Array(32)),
    })),
    executable: xdr.ContractExecutable.contractExecutableWasm(new xdr.Hash(wasm)),
    constructorArgs: [],
  });
  return envelope(xdr.HostFunction.hostFunctionTypeCreateContractV2(args),
    xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(args),
    config.passkeyDeployFactory);
}

function otherContractEnvelope() {
  const contract = Address.fromString(StrKey.encodeContract(new Uint8Array(32).fill(3))).toScAddress();
  const args = new xdr.InvokeContractArgs({ contractAddress: contract, functionName: new xdr.XdrString("read"), args: [] });
  return envelope(xdr.HostFunction.hostFunctionTypeInvokeContract(args),
    xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(args), Keypair.random().publicKey());
}
