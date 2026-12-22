import { describe, expect, it } from 'vitest';
import sdk from '../packages/sdk/package.json';
import ui from '../apps/ui/package.json';

describe('GCP SDK dependencies', () => {
  it('declares the SDKs the code imports as dependencies', () => {
    expect(sdk.dependencies['@google-cloud/firestore']).toBeTruthy();
    expect(sdk.dependencies['@google-cloud/run']).toBeTruthy();
    expect(sdk.dependencies['@google-cloud/storage']).toBeTruthy();
    expect(ui.dependencies['@google-cloud/firestore']).toBeTruthy();
    expect(ui.dependencies['@google-cloud/storage']).toBeTruthy();
    expect('optionalDependencies' in sdk).toBe(false);
    expect('optionalDependencies' in ui).toBe(false);
  });
});
