import type { FactoryDataSource } from './data-source';
import { createFixtureDataSource } from './fixture-source';

const fixtureRuntime = globalThis as typeof globalThis & { factoryFixtureSource?: FactoryDataSource };

export function getDataSource(): FactoryDataSource {
  // Swap for the Postgres/object-storage source per docs/storage-proposal.md once approved.
  return fixtureRuntime.factoryFixtureSource ??= createFixtureDataSource(Date.now);
}
