import type { JSX } from 'react';
import { connection } from 'next/server';
import { TICKETS_DATABASE_URL } from '@/lib/tickets/config';
import { loadTickets } from '@/lib/tickets/load-tickets';
import { NewTicketForm } from '@/components/new-ticket-form';

const columns = ['Title', 'Repo', 'Type', 'Priority', 'Status', 'Source', 'PR', 'Created'];
const linkClass = 'font-medium text-blue-800 underline';

function webUrl(value: string | null): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export default async function TicketsPage(): Promise<JSX.Element> {
  await connection();
  const result = await loadTickets(process.env, fetch);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-semibold">Tickets</h1>
        <a href={TICKETS_DATABASE_URL} target="_blank" rel="noopener" className={linkClass}>
          Open in Notion
        </a>
      </div>

      <NewTicketForm />

      {result.state === 'not_configured' && (
        <p>Tickets are not configured.
          {' '}Missing environment variables: {result.missing.map(name => <code key={name} className="mr-2">{name}</code>)}
        </p>
      )}
      {result.state === 'error' && <p>{result.message}</p>}
      {result.state === 'ok' && (result.tickets.length === 0 ? <p>No tickets yet</p> : (
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-100">
              <tr>
                {columns.map(column => <th key={column} scope="col" className="px-3 py-2">{column}</th>)}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {result.tickets.map(ticket => {
                const ticketUrl = webUrl(ticket.url);
                const prUrl = webUrl(ticket.prUrl);
                return (
                  <tr key={ticket.id} className="align-top [&>td]:px-3 [&>td]:py-2">
                    <td>{ticketUrl ? <a href={ticketUrl} className={linkClass}>{ticket.title}</a> : ticket.title}</td>
                    <td>{ticket.repo}</td>
                    <td>{ticket.type}</td>
                    <td>{ticket.priority || '—'}</td>
                    <td>{ticket.status}</td>
                    <td>{ticket.source}</td>
                    <td>{prUrl ? <a href={prUrl} className={linkClass}>View PR</a> : '—'}</td>
                    <td>{ticket.created ? <time dateTime={ticket.created}>{ticket.created.slice(0, 10)}</time> : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ))}
    </div>
  );
}
