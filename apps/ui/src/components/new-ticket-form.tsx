'use client';

import { useActionState, type JSX } from 'react';
import { createTicketAction } from '@/lib/tickets/actions';
import type { CreateTicketResult } from '@/lib/tickets/create-ticket';

const initialState: CreateTicketResult = { state: 'ok', id: '', url: '' };

const inputClass = 'w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500';
const labelClass = 'mb-1 block text-sm font-medium text-slate-700';
const selectClass = inputClass;

export function NewTicketForm(): JSX.Element {
  const [state, formAction, isPending] = useActionState(createTicketAction, initialState);

  return (
    <form action={formAction} className="space-y-4 rounded-lg border border-slate-200 bg-white p-6">
      <h2 className="text-xl font-semibold">New Ticket</h2>

      {state.state === 'not_configured' && (
        <div className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          Tickets are not configured. Missing environment variables: {state.missing.join(', ')}
        </div>
      )}

      {state.state === 'validation_error' && (
        <div className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-900">
          {state.message}
        </div>
      )}

      {state.state === 'error' && (
        <div className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-900">
          {state.message}
        </div>
      )}

      {state.state === 'ok' && state.id && (
        <div className="rounded border border-green-300 bg-green-50 p-3 text-sm text-green-900">
          Ticket created successfully!{' '}
          {state.url && (
            <a href={state.url} target="_blank" rel="noopener" className="font-medium underline">
              View in Notion
            </a>
          )}
        </div>
      )}

      <div>
        <label htmlFor="title" className={labelClass}>
          Title <span className="text-red-600">*</span>
        </label>
        <input
          type="text"
          id="title"
          name="title"
          required
          disabled={isPending}
          className={inputClass}
          placeholder="Describe the ticket in a few words"
        />
      </div>

      <div>
        <label htmlFor="repo" className={labelClass}>
          Repo <span className="text-red-600">*</span>
        </label>
        <input
          type="text"
          id="repo"
          name="repo"
          required
          disabled={isPending}
          defaultValue="iker592/factory"
          className={inputClass}
          placeholder="owner/repo"
        />
      </div>

      <div>
        <label htmlFor="type" className={labelClass}>
          Type <span className="text-red-600">*</span>
        </label>
        <select
          id="type"
          name="type"
          required
          disabled={isPending}
          className={selectClass}
        >
          <option value="feature">Feature</option>
          <option value="bug">Bug</option>
          <option value="chore">Chore</option>
          <option value="check">Check</option>
        </select>
      </div>

      <div>
        <label htmlFor="priority" className={labelClass}>
          Priority <span className="text-red-600">*</span>
        </label>
        <select
          id="priority"
          name="priority"
          required
          disabled={isPending}
          defaultValue="P2"
          className={selectClass}
        >
          <option value="P0">P0</option>
          <option value="P1">P1</option>
          <option value="P2">P2</option>
          <option value="P3">P3</option>
        </select>
      </div>

      <div>
        <label htmlFor="description" className={labelClass}>
          Description
        </label>
        <textarea
          id="description"
          name="description"
          rows={4}
          disabled={isPending}
          className={inputClass}
          placeholder="Add more details about the ticket..."
        />
      </div>

      <button
        type="submit"
        disabled={isPending}
        className="rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {isPending ? 'Creating...' : 'Create Ticket'}
      </button>
    </form>
  );
}
