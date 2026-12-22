/**
 * Intake entrypoint: claim New tickets from Notion and start run-ticket jobs.
 * Triggered by Cloud Scheduler every 15 minutes.
 */

export async function runIntake(): Promise<void> {
  console.log('Intake: checking for new tickets');
  
  // TODO: Implement Notion ticket claiming and job starting
  // 1. Query Notion for tickets with status "New"
  // 2. For each ticket, claim it (update status to "In Progress") with idempotency
  // 3. Start a factory-run-ticket job with the ticket ID
  
  await Promise.resolve(); // Placeholder until implementation
  console.log('Intake: complete');
}

// CLI entry point
if (import.meta.url === `file://${process.argv[1]}`) {
  runIntake().catch(err => {
    console.error('Intake failed:', err);
    process.exit(1);
  });
}
