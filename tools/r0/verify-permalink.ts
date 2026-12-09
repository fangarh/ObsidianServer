import assert from "node:assert/strict";
import { openKotlinFixture } from "./kotlin-fixture.ts";

const fixture = await openKotlinFixture();
try {
  assert.match(fixture.href, /^\/demo\/kotlin\/[0-9a-f]{40}\/ReaderActivity\.kt#L\d+$/u);
  const line = fixture.href.split("#")[1];
  assert.ok(fixture.html().includes(`id="${line}"`));
  assert.ok(fixture.html().includes("<code>class ReaderActivity {</code>"));
  console.log(`R0_PERMALINK_OK ${fixture.href}`);
} finally {
  await fixture.close();
}
