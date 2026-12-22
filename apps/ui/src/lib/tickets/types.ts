export interface Ticket {
  id: string;
  title: string;
  repo: string;
  description: string;
  type: string;
  priority: string;
  status: string;
  source: string;
  prUrl: string | null;
  runId: string;
  created: string;
  url: string;
}
