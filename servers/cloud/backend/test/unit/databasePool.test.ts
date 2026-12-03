import { describe, expect, it } from "vitest";
import {
  DEPLOYED_API_CONNECTIONS,
  MIGRATION_CONNECTIONS,
  SESSION_POOLER_CLIENT_LIMIT,
  databasePool,
} from "../../src/db/pool";

describe("database pool", () => {
  it("fits the session pooler beside a local API and a deploy's migration", () => {
    const localApi = databasePool(1).size;

    expect(
      DEPLOYED_API_CONNECTIONS + localApi + MIGRATION_CONNECTIONS,
    ).toBeLessThanOrEqual(SESSION_POOLER_CLIENT_LIMIT);
  });

  it.each([1, 2, 3, 7, 14])(
    "keeps %i instances within the deployed API's share",
    (instances) => {
      expect(databasePool(instances).size * instances).toBeLessThanOrEqual(
        DEPLOYED_API_CONNECTIONS,
      );
    },
  );

  it("refuses more instances than there are connections", () => {
    expect(() => databasePool(DEPLOYED_API_CONNECTIONS + 1)).toThrow();
  });

  it.each([1, 2, 7, 14])(
    "never warms more connections than %i instances' pool holds",
    (instances) => {
      const pool = databasePool(instances);
      expect(pool.connectionsToWarm).toBeLessThanOrEqual(pool.size);
    },
  );
});
