/**
 * Cloud Run Jobs sandbox provider.
 * Starts one job execution per agent node using the Cloud Run Admin API.
 */

import type { SandboxExecution, SandboxProvider } from './storage.js';

// Type-only interfaces to avoid requiring @google-cloud/run at build time
interface RunJobRequest {
  parent: string;
  overrides?: {
    containerOverrides?: Array<{
      args?: string[];
      env?: Array<{ name: string; value: string }>;
    }>;
  };
}

interface Operation {
  name: string;
  done: boolean;
  error?: { code: number; message: string };
  response?: {
    name: string;
    logUri?: string;
  };
}

interface CloudRunClient {
  runJob(request: RunJobRequest): Promise<[Operation]>;
  getOperation(request: { name: string }): Promise<[Operation]>;
  cancelExecution(request: { name: string }): Promise<void>;
}

export class CloudRunSandboxProvider implements SandboxProvider {
  constructor(
    private readonly client: CloudRunClient,
    private readonly project: string,
    private readonly region: string,
    private readonly jobName: string,
  ) {}

  async start(opts: {
    runId: string;
    nodeId: string;
    image: string;
    env: Record<string, string>;
    args: string[];
  }): Promise<string> {
    const parent = `projects/${this.project}/locations/${this.region}/jobs/${this.jobName}`;
    const envVars = Object.entries(opts.env).map(([name, value]) => ({ name, value }));
    
    const [operation] = await this.client.runJob({
      parent,
      overrides: {
        containerOverrides: [{
          args: opts.args,
          env: envVars,
        }],
      },
    });
    
    return operation.name;
  }

  async wait(executionId: string, timeoutMs: number): Promise<SandboxExecution> {
    const deadline = Date.now() + timeoutMs;
    
    while (Date.now() < deadline) {
      const [operation] = await this.client.getOperation({ name: executionId });
      
      if (operation.done) {
        if (operation.error) {
          return {
            id: executionId,
            status: 'failed',
            exitCode: operation.error.code,
          };
        }
        return {
          id: executionId,
          status: 'succeeded',
          exitCode: 0,
        };
      }
      
      // Poll every 5 seconds
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
    
    // Timeout
    return {
      id: executionId,
      status: 'running',
    };
  }

  async cancel(executionId: string): Promise<void> {
    await this.client.cancelExecution({ name: executionId });
  }
}

/**
 * Create a Cloud Run sandbox provider from environment.
 */
export async function createCloudRunSandboxProvider(): Promise<SandboxProvider> {
  // Dynamic import to avoid requiring @google-cloud/run in tests
  const { JobsClient } = await import('@google-cloud/run');
  const client = new JobsClient();
  
  const project = process.env.GCP_PROJECT_ID || '';
  const region = process.env.GCP_REGION || 'us-east1';
  const jobName = process.env.SANDBOX_JOB_NAME || 'factory-sandbox';
  
  if (!project) {
    throw new Error('GCP_PROJECT_ID environment variable is required');
  }
  
  return new CloudRunSandboxProvider(client as unknown as CloudRunClient, project, region, jobName);
}
