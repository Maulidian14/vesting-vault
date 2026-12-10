import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";
import { WalletProvider } from "../lib/wallet-context";

export const metadata: Metadata = {
  title: "Vesting Vault — Cardano DevX",
  description:
    "Lock ADA in a linear vesting schedule on Cardano Preprod, claim it as it vests, or cancel after recovery.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>
        <WalletProvider>
          <header className="topbar">
            <Link href="/" className="brand">
              Vesting Vault
            </Link>
            <nav>
              <Link href="/">Dashboard</Link>
              <Link href="/create">Create schedule</Link>
            </nav>
          </header>
          <main className="container">{children}</main>
          <footer className="footer">
            Cardano Preprod · Koios (no key) · Linear vesting — ContractsLibrary
          </footer>
        </WalletProvider>
      </body>
    </html>
  );
}
