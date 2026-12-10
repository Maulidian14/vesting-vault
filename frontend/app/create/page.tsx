"use client";

import { useEffect, useState } from "react";
import { resolvePaymentKeyHash } from "@meshsdk/core";
import { sortVestingBundle, type VestingDatum } from "vesting-vault-off-chain";
import { useWallet } from "../../lib/wallet-context";
import {
  cardanoscanTxUrl,
  getKoiosProvider,
  makeContract,
  shortHash,
} from "../../lib/mesh";

function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function CreatePage() {
  const { wallet, address } = useWallet();
  const [beneficiary, setBeneficiary] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [recovery, setRecovery] = useState("");
  const [amount, setAmount] = useState("5");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);

  // Sensible defaults once (client-side only, to avoid hydration mismatch).
  useEffect(() => {
    const now = Date.now();
    setStart((v) => v || toLocalInput(now + 5 * 60_000));
    setEnd((v) => v || toLocalInput(now + 65 * 60_000));
    setRecovery((v) => v || toLocalInput(now + 125 * 60_000));
  }, []);

  // Default the beneficiary to the connected wallet.
  useEffect(() => {
    if (address) setBeneficiary((v) => v || address);
  }, [address]);

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setError(null);
    setTxHash(null);
    if (!wallet || !address) {
      setError("Connect your wallet first.");
      return;
    }
    const startMs = new Date(start).getTime();
    const endMs = new Date(end).getTime();
    const recoveryMs = new Date(recovery).getTime();
    const ada = Number(amount);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Number.isFinite(recoveryMs)) {
      setError("Pick a start, end and recovery time.");
      return;
    }
    if (!(startMs < endMs && endMs < recoveryMs)) {
      setError("Times must satisfy: start < end < recovery.");
      return;
    }
    if (!Number.isFinite(ada) || ada < 2) {
      setError("Amount must be at least 2 ADA (min-UTxO).");
      return;
    }
    let beneficiaryHash: string;
    let lockerHash: string;
    try {
      beneficiaryHash = resolvePaymentKeyHash(beneficiary.trim());
      lockerHash = resolvePaymentKeyHash(address);
    } catch {
      setError("Beneficiary must be a valid wallet address (addr_test1…).");
      return;
    }

    setBusy(true);
    try {
      const provider = getKoiosProvider();
      const contract = makeContract(provider, wallet);
      const datum: VestingDatum = {
        beneficiary: { kind: "key", hash: beneficiaryHash },
        locker: { kind: "key", hash: lockerHash },
        vesting: sortVestingBundle([
          { policyId: "", assetName: "", total: BigInt(Math.round(ada * 1_000_000)) },
        ]),
        startTime: startMs,
        endTime: endMs,
        recoveryTime: recoveryMs,
      };
      const built = await contract.lock(datum);
      await built.sign();
      await built.submit();
      setTxHash(built.txHash);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <h1>Create a vesting schedule</h1>
      <p className="muted">
        Lock ADA at the vesting script. It releases linearly from start to
        end; the beneficiary claims what has vested, the locker recovers the
        remainder after the recovery time. Besides the network fee (~0.17 ADA)
        nothing else is charged on-chain.
      </p>
      {!wallet && (
        <p className="error">
          Connect your wallet on the dashboard first — it pays and signs the
          lock transaction.
        </p>
      )}
      <form onSubmit={submit}>
        <label htmlFor="beneficiary">Beneficiary address</label>
        <input
          id="beneficiary"
          value={beneficiary}
          onChange={(e) => setBeneficiary(e.target.value)}
          placeholder="addr_test1…"
        />
        <div className="grid">
          <div>
            <label htmlFor="start">Start (WIB)</label>
            <input
              id="start"
              type="datetime-local"
              value={start}
              onChange={(e) => setStart(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="end">End — fully vested (WIB)</label>
            <input
              id="end"
              type="datetime-local"
              value={end}
              onChange={(e) => setEnd(e.target.value)}
            />
          </div>
        </div>
        <label htmlFor="recovery">Recovery after (WIB)</label>
        <input
          id="recovery"
          type="datetime-local"
          value={recovery}
          onChange={(e) => setRecovery(e.target.value)}
        />
        <label htmlFor="amount">Amount (ADA)</label>
        <input
          id="amount"
          type="number"
          min={2}
          step="any"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
        <div style={{ marginTop: "1rem" }}>
          <button type="submit" disabled={busy || !wallet}>
            {busy ? "Submitting…" : "Lock schedule"}
          </button>
        </div>
      </form>
      {error && <p className="error">{error}</p>}
      {txHash && (
        <p className="success">
          Locked:{" "}
          <a href={cardanoscanTxUrl(txHash)} target="_blank" rel="noreferrer">
            {shortHash(txHash, 12)}
          </a>{" "}
          — see it on the <a href="/">dashboard</a> once confirmed.
        </p>
      )}
    </div>
  );
}
