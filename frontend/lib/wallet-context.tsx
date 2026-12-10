// CIP-30 wallet connection (user's own wallet: Eternl, Lace, Nami, ...).
// The app never sees a mnemonic — the wallet signs in the browser.
"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { BrowserWallet } from "@meshsdk/core";

export type WalletState = {
  wallet: BrowserWallet | null;
  address: string | null;
  networkId: number | null;
  available: string[];
  connecting: boolean;
  error: string | null;
  connect: (name: string) => Promise<void>;
  disconnect: () => void;
};

const WalletContext = createContext<WalletState | null>(null);

export function WalletProvider({ children }: { children: ReactNode }) {
  const [wallet, setWallet] = useState<BrowserWallet | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [networkId, setNetworkId] = useState<number | null>(null);
  const [available, setAvailable] = useState<string[]>([]);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    BrowserWallet.getAvailableWallets()
      .then((wallets) => {
        if (alive) setAvailable(wallets.map((w) => w.name));
      })
      .catch(() => {
        if (alive) setAvailable([]);
      });
    return () => {
      alive = false;
    };
  }, []);

  const connect = useCallback(async (name: string) => {
    setConnecting(true);
    setError(null);
    try {
      const w = await BrowserWallet.enable(name);
      const addr = await w.getChangeAddress();
      const net = await w.getNetworkId();
      setWallet(w);
      setAddress(addr);
      setNetworkId(net);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setWallet(null);
      setAddress(null);
      setNetworkId(null);
    } finally {
      setConnecting(false);
    }
  }, []);

  const disconnect = useCallback(() => {
    setWallet(null);
    setAddress(null);
    setNetworkId(null);
    setError(null);
  }, []);

  return (
    <WalletContext.Provider
      value={{
        wallet,
        address,
        networkId,
        available,
        connecting,
        error,
        connect,
        disconnect,
      }}
    >
      {children}
    </WalletContext.Provider>
  );
}

export function useWallet(): WalletState {
  const ctx = useContext(WalletContext);
  if (!ctx) throw new Error("useWallet must be used inside <WalletProvider>");
  return ctx;
}
