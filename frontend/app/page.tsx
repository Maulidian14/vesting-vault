"use client";

import { useCallback, useEffect, useState } from "react";
import { resolvePaymentKeyHash } from "@meshsdk/core";
import { useWallet } from "../lib/wallet-context";
import {
  cardanoscanTxUrl,
  fetchSchedules,
  formatAda,
  formatTime,
  getChainNowMs,
  getKoiosProvider,
  getScriptAddress,
  makeContract,
  shortHash,
  type Schedule,
} from "../lib/mesh";

function WalletBar() {
  const { wallet, address, networkId, available, connecting, error, connect, disconnect } =
    useWallet();
  const [choice, setChoice] = useState("");

  if (wallet && address) {
    return (
      <div className="card">
        <div className="row">
          <span>
            Connected: <span className="mono">{shortHash(address, 12)}</span>
          </span>
          <button className="secondary" onClick={disconnect}>
            Disconnect
          </button>
        </div>
        {networkId !== 0 && (
          <p className="error small">
            This wallet is on network id {networkId}. Switch it to Preprod
            (testnet) to transact here.
          </p>
        )}
      </div>
    );
  }
  return (
    <div className="card">
      <p className="muted">
        Connect your own CIP-30 wallet (Eternl, Lace, Nami…) on Preprod to
        claim or cancel. The app never sees your seed phrase.
      </p>
      <div className="row">
        <select
          value={choice}
          onChange={(e) => setChoice(e.target.value)}
          style={{ maxWidth: 220 }}
        >
          <option value="">Choose a wallet…</option>
          {available.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        <button disabled={!choice || connecting} onClick={() => connect(choice)}>
          {connecting ? "Connecting…" : "Connect wallet"}
        </button>
      </div>
      {available.length === 0 && (
        <p className="muted small">
          No CIP-30 wallet detected in this browser. Install Eternl or Lace,
          switch it to Preprod, and reload.
        </p>
      )}
      {error && <p className="error small">{error}</p>}
    </div>
  );
}

export default function Dashboard() {
  const { wallet, address } = useWallet();
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [lastTx, setLastTx] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const provider = getKoiosProvider();
      setSchedules(await fetchSchedules(provider, Date.now()));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 10_000);
    return () => clearInterval(t);
  }, []);

  const myKeyHash = (() => {
    if (!address) return null;
    try {
      return resolvePaymentKeyHash(address);
    } catch {
      return null;
    }
  })();

  async function act(
    action: "claim" | "cancel",
    schedule: Schedule,
  ): Promise<void> {
    if (!wallet) return;
    setBusy(schedule.txHash);
    setActionError(null);
    setLastTx(null);
    try {
      const provider = getKoiosProvider();
      const contract = makeContract(provider, wallet);
      // Chain time (not the wall clock) as the validity lower bound — see
      // getChainNowMs: a future invalidBefore slot is refused by the ledger.
      const validFrom = await getChainNowMs(provider);
      const built =
        action === "claim"
          ? await contract.claim(schedule.utxo, schedule.datum, validFrom)
          : await contract.cancel(schedule.utxo, schedule.datum, validFrom);
      await built.sign();
      await built.submit();
      setLastTx(built.txHash);
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  const scriptAddress = getScriptAddress();

  return (
    <div>
      <h1>Vesting schedules</h1>
      <p className="muted">
        Script address (preprod):{" "}
        <span className="mono">{scriptAddress}</span>
      </p>
      <WalletBar />
      <div className="row" style={{ marginBottom: "1rem" }}>
        <button className="secondary" onClick={load} disabled={loading}>
          {loading ? "Loading…" : "Refresh"}
        </button>
        <span className="muted small">
          {schedules.length} schedule{schedules.length === 1 ? "" : "s"} on chain
        </span>
      </div>
      {error && <p className="error">{error}</p>}
      {lastTx && (
        <p className="success">
          Submitted:{" "}
          <a href={cardanoscanTxUrl(lastTx)} target="_blank" rel="noreferrer">
            {shortHash(lastTx, 12)}
          </a>
        </p>
      )}
      {actionError && <p className="error">{actionError}</p>}
      {loading && schedules.length === 0 && <p className="muted">Loading…</p>}
      {!loading && schedules.length === 0 && (
        <p className="muted">
          No vesting schedules at the script address yet.{" "}
          <a href="/create">Create one</a>.
        </p>
      )}
      {schedules.map((s) => {
        const pct =
          s.adaTotal > 0 ? Math.min(100, (s.adaVested / s.adaTotal) * 100) : 0;
        const isBeneficiary =
          myKeyHash !== null && myKeyHash === s.datum.beneficiary.hash;
        const isLocker =
          myKeyHash !== null && myKeyHash === s.datum.locker.hash;
        const canClaim = isBeneficiary && s.adaVested > 0;
        const canCancel = isLocker && nowMs > s.datum.recoveryTime;
        return (
          <div className="card" key={`${s.txHash}#${s.outputIndex}`}>
            <div className="row">
              <span className={`badge ${s.status === "vested" ? "vested" : s.status === "recoverable" ? "recoverable" : ""}`}>
                {s.status}
              </span>
              <a
                href={cardanoscanTxUrl(s.txHash)}
                target="_blank"
                rel="noreferrer"
                className="mono"
              >
                {shortHash(s.txHash, 10)}
              </a>
            </div>
            <div className="progress">
              <div style={{ width: `${pct}%` }} />
            </div>
            <p>
              {formatAda(s.adaVested)} vested of {formatAda(s.adaTotal)} (
              {pct.toFixed(1)}%)
            </p>
            <div className="grid small muted">
              <div>Start: {formatTime(s.datum.startTime)}</div>
              <div>End: {formatTime(s.datum.endTime)}</div>
              <div>Recovery after: {formatTime(s.datum.recoveryTime)}</div>
              <div>
                Beneficiary:{" "}
                <span className="mono">
                  {shortHash(s.datum.beneficiary.hash, 8)}
                </span>
              </div>
              <div>
                Locker:{" "}
                <span className="mono">
                  {shortHash(s.datum.locker.hash, 8)}
                </span>
              </div>
            </div>
            <div className="row" style={{ marginTop: "0.75rem" }}>
              <button
                disabled={!canClaim || busy === s.txHash}
                onClick={() => act("claim", s)}
                title={
                  !wallet
                    ? "Connect your wallet first"
                    : !isBeneficiary
                      ? "Only the beneficiary can claim"
                      : s.adaVested <= 0
                        ? "Nothing vested yet"
                        : "Claim the vested portion"
                }
              >
                {busy === s.txHash ? "Submitting…" : "Claim vested"}
              </button>
              <button
                className="danger"
                disabled={!canCancel || busy === s.txHash}
                onClick={() => act("cancel", s)}
                title={
                  !wallet
                    ? "Connect your wallet first"
                    : !isLocker
                      ? "Only the locker can cancel"
                      : nowMs <= s.datum.recoveryTime
                        ? "Recovery time has not passed yet"
                        : "Recover the remainder"
                }
              >
                {busy === s.txHash ? "Submitting…" : "Cancel / recover"}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
