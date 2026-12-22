import type { JSX } from 'react';
import { connection } from 'next/server';
import { BotyConsole } from '@/components/boty/boty-console';

export default async function BotyPage(): Promise<JSX.Element> {
  await connection();
  const gatewayConfigured = Boolean(process.env.BOTY_GATEWAY_URL?.trim());
  return <BotyConsole gatewayConfigured={gatewayConfigured} />;
}
