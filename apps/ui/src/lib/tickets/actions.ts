'use server';

import { revalidatePath } from 'next/cache';
import { createTicket, type CreateTicketResult } from './create-ticket';

export async function createTicketAction(_prevState: CreateTicketResult, formData: FormData): Promise<CreateTicketResult> {
  const input = {
    title: formData.get('title'),
    repo: formData.get('repo'),
    description: formData.get('description'),
    type: formData.get('type'),
    priority: formData.get('priority'),
  };

  const result = await createTicket(process.env, fetch, input);

  if (result.state === 'ok') {
    revalidatePath('/tickets');
  }

  return result;
}
