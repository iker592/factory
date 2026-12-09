/**
 * Tests for GitHub status reporter
 */

import { describe, it, expect } from 'vitest';
import { 
  postReviewerStatus,
  type GitHubStatusReporter,
  type CommitStatus 
} from '../packages/sdk/src/github-status.js';

class FakeGitHubStatusReporter implements GitHubStatusReporter {
  public calls: Array<{ repo: string; sha: string; status: CommitStatus }> = [];

  postStatus(repo: string, sha: string, status: CommitStatus): Promise<void> {
    this.calls.push({ repo, sha, status });
    return Promise.resolve();
  }
}

describe('GitHub Status Reporter', () => {
  it('should post approve status', async () => {
    const reporter = new FakeGitHubStatusReporter();
    
    await postReviewerStatus(reporter, 'owner/repo', 'abc123', 'approve');

    expect(reporter.calls).toHaveLength(1);
    const call = reporter.calls[0];
    expect(call).toBeDefined();
    if (call) {
      expect(call.repo).toBe('owner/repo');
      expect(call.sha).toBe('abc123');
      expect(call.status.state).toBe('success');
      expect(call.status.context).toBe('factory/review');
    }
  });

  it('should post reject status', async () => {
    const reporter = new FakeGitHubStatusReporter();
    
    await postReviewerStatus(reporter, 'owner/repo', 'def456', 'reject');

    expect(reporter.calls).toHaveLength(1);
    const call = reporter.calls[0];
    expect(call).toBeDefined();
    if (call) {
      expect(call.status.state).toBe('failure');
      expect(call.status.context).toBe('factory/review');
    }
  });

  it('should post pending status', async () => {
    const reporter = new FakeGitHubStatusReporter();
    
    await postReviewerStatus(reporter, 'owner/repo', 'ghi789', 'pending');

    expect(reporter.calls).toHaveLength(1);
    const call = reporter.calls[0];
    expect(call).toBeDefined();
    if (call) {
      expect(call.status.state).toBe('pending');
      expect(call.status.context).toBe('factory/review');
    }
  });

  it('should support custom details', async () => {
    const reporter = new FakeGitHubStatusReporter();
    
    await postReviewerStatus(
      reporter,
      'owner/repo',
      'jkl012',
      'approve',
      'All checks passed with flying colors'
    );

    expect(reporter.calls).toHaveLength(1);
    const call = reporter.calls[0];
    expect(call).toBeDefined();
    if (call) {
      expect(call.status.description).toBe('All checks passed with flying colors');
    }
  });

  it('should use default descriptions', async () => {
    const reporter = new FakeGitHubStatusReporter();
    
    await postReviewerStatus(reporter, 'owner/repo', 'sha1', 'approve');
    await postReviewerStatus(reporter, 'owner/repo', 'sha2', 'reject');
    await postReviewerStatus(reporter, 'owner/repo', 'sha3', 'pending');

    const call0 = reporter.calls[0];
    const call1 = reporter.calls[1];
    const call2 = reporter.calls[2];
    expect(call0).toBeDefined();
    expect(call1).toBeDefined();
    expect(call2).toBeDefined();
    if (call0 && call1 && call2) {
      expect(call0.status.description).toBe('Reviewer approved changes');
      expect(call1.status.description).toBe('Reviewer rejected changes');
      expect(call2.status.description).toBe('Review in progress');
    }
  });

  it('should always use factory/review context', async () => {
    const reporter = new FakeGitHubStatusReporter();
    
    await postReviewerStatus(reporter, 'owner/repo', 'abc', 'approve');
    await postReviewerStatus(reporter, 'owner/repo', 'def', 'reject');
    await postReviewerStatus(reporter, 'owner/repo', 'ghi', 'pending');

    const call0 = reporter.calls[0];
    const call1 = reporter.calls[1];
    const call2 = reporter.calls[2];
    expect(call0).toBeDefined();
    expect(call1).toBeDefined();
    expect(call2).toBeDefined();
    if (call0 && call1 && call2) {
      expect(call0.status.context).toBe('factory/review');
      expect(call1.status.context).toBe('factory/review');
      expect(call2.status.context).toBe('factory/review');
    }
  });
});
