/**
 * GitHub commit status reporter for reviewer gate
 * 
 * Posts factory/review status to GitHub commits
 */

export interface CommitStatus {
  state: 'success' | 'failure' | 'error' | 'pending';
  targetUrl?: string;
  description: string;
  context: string;
}

export interface GitHubStatusReporter {
  postStatus(repo: string, sha: string, status: CommitStatus): Promise<void>;
}

/**
 * Real GitHub status reporter using GitHub API
 */
export class RealGitHubStatusReporter implements GitHubStatusReporter {
  private token: string;

  constructor(token?: string) {
    this.token = token ?? process.env['GITHUB_TOKEN'] ?? '';
    if (!this.token) {
      throw new Error('GITHUB_TOKEN environment variable is required');
    }
  }

  async postStatus(repo: string, sha: string, status: CommitStatus): Promise<void> {
    const url = `https://api.github.com/repos/${repo}/statuses/${sha}`;
    
    const body = {
      state: status.state,
      target_url: status.targetUrl,
      description: status.description,
      context: status.context,
    };

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.token}`,
        'Accept': 'application/vnd.github.v3+json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
    }
  }
}

/**
 * Post reviewer verdict as GitHub commit status
 */
export async function postReviewerStatus(
  reporter: GitHubStatusReporter,
  repo: string,
  sha: string,
  verdict: 'approve' | 'reject' | 'pending',
  details?: string
): Promise<void> {
  const statusMap: Record<typeof verdict, CommitStatus['state']> = {
    approve: 'success',
    reject: 'failure',
    pending: 'pending',
  };

  const descriptionMap: Record<typeof verdict, string> = {
    approve: 'Reviewer approved changes',
    reject: 'Reviewer rejected changes',
    pending: 'Review in progress',
  };

  const status: CommitStatus = {
    state: statusMap[verdict],
    description: details ?? descriptionMap[verdict],
    context: 'factory/review',
  };

  await reporter.postStatus(repo, sha, status);
}
