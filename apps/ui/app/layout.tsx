import type { Metadata } from 'next';
import Link from 'next/link';
import type { JSX, ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'Factory Control',
  description: 'Monitor Factory runs and agent activity.',
};

export default function RootLayout({ children }: { children: ReactNode }): JSX.Element {
  return (
    <html lang="en">
      <body className="min-h-screen bg-slate-50 text-slate-900">
        <header className="border-b border-slate-200 bg-white">
          <nav className="mx-auto flex max-w-5xl items-center gap-6 px-5 py-4" aria-label="Main">
            <Link href="/" className="font-semibold">Factory Control</Link>
            <Link href="/tickets" className="text-sm font-medium text-slate-700 hover:underline">Tickets</Link>
            <Link href="/boty" className="text-sm font-medium text-slate-700 hover:underline">Boty</Link>
          </nav>
        </header>
        <main className="mx-auto max-w-5xl space-y-6 px-5 py-8">{children}</main>
      </body>
    </html>
  );
}
