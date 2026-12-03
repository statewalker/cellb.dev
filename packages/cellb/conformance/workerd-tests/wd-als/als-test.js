// VENDORED from cloudflare/workerd@d37a9a309131fec5c6c3a6ea6db15fe42904cd6a src/workerd/api/tests/als-test.js (Apache-2.0). Do not edit.
// Copyright (c) 2024 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
import { strictEqual } from 'node:assert';

import { AsyncLocalStorage } from 'node:async_hooks';

export const customthenable = {
  // Test to ensure that async context is propagated into custom thenables.
  async test() {
    const als = new AsyncLocalStorage();
    const result = await als.run(123, async () => {
      return await {
        then(done) {
          done(als.getStore());
        },
      };
    });
    strictEqual(result, 123);

    const result2 = await als.run(123, async () => {
      return await new Promise((resolve) =>
        resolve({
          then(done) {
            done(als.getStore());
          },
        })
      );
    });
    strictEqual(result2, 123);
  },
};
