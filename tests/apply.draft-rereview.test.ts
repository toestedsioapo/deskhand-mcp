import { afterEach, describe, expect, it } from "vitest";
import type { AppContext } from "../src/app-context.js";
import { applyAction } from "../src/approval/apply.js";
import { approveAction } from "../src/approval/approve.js";
import type { CliIo } from "../src/cli/io.js";
import { getAction } from "../src/ledger/actions.js";
import { LedgerDb } from "../src/ledger/db.js";
import { last4 } from "../src/ledger/ids.js";
import { AuthRequiredError, ProviderError } from "../src/providers/errors.js";
import { createFixtureMailProvider } from "../src/providers/fixture/index.js";
import type { NewDraft } from "../src/providers/types.js";
import { gmailLike } from "./helpers/gmail-like.js";
import { NOW, setupHarness } from "./helpers/harness.js";
import { mailWorld, msg } from "./helpers/mail-world.js";

// Final scoped re-review of the draft matching (2026-11-30): a draft is adopted by content only while a POST of this
// action may have landed and can no longer be running. `seed` is an identical draft the user wrote by hand.

const HOLD = 60_000;
const BASE = Date.parse(NOW);
let now = BASE;
let second: LedgerDb | undefined;
let h: Awaited<ReturnType<typeof setupHarness>> | undefined;

afterEach(async () => {
  second?.close();
  second = undefined;
  await h?.close();
  h = undefined;
  now = BASE;
});

async function setup() {
  const hh = await setupHarness({ env: { DESKHAND_ALLOW_WRITES: "1" } });
  h = hh;
  hh.ctx.mail = createFixtureMailProvider(
    mailWorld([
      {
        id: "th_budget",
        messages: [
          msg("m2", "2026-11-09T11:00:00.000Z", {
            message_id: "<m2@example.com>",
            from: { address: "ben@example.com", name: "Ben" },
            to: [{ address: "me@example.com" }],
          }),
        ],
      },
    ]),
  );
  const r = await hh.client.callTool({ name: "inbox_draft_reply", arguments: { thread_id: "th_budget", body: "Fine by me." } });
  expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
  const id = (r.structuredContent as { action_id: string }).action_id;
  const io: CliIo = { out: () => undefined, err: () => undefined, stdinIsTTY: true, stdoutIsTTY: true, readLine: async () => last4(id) };
  expect(await approveAction(hh.ctx, id, io)).toEqual({ ok: true });
  const fake = gmailLike(hh.ctx.mail);
  hh.ctx.mail = fake.mail;
  hh.ctx.clock = () => new Date(now);
  second = LedgerDb.open(hh.db.all<{ file: string }>("PRAGMA database_list")[0]!.file);
  const other: AppContext = { ...hh.ctx, db: second };
  const draft = { ...(getAction(hh.db, id)!.plan_json as { draft: NewDraft }).draft, idempotencyKey: "0".repeat(64) };
  return { hh, id, other, draft, ...fake };
}

const notSignedIn = { error: new AuthRequiredError(), lands: false };

describe("a draft this action provably did not write is never adopted", () => {
  it("the POST was refused for sign-in: an identical draft of the user's is not taken by the lookup after it", async () => {
    const { hh, id, state, seed, draft } = await setup();
    seed(draft);
    state.postFails = notSignedIn;
    expect(await applyAction(hh.ctx, id)).toMatchObject({ ok: false, errorCode: "AUTH_REQUIRED" });
    expect(getAction(hh.db, id)!.status).toBe("approved");
  });

  it("the POST was definitely rejected (HTTP 400): the plan fails, an identical draft is not taken", async () => {
    const { hh, id, state, seed, draft } = await setup();
    seed(draft);
    state.postFails = { error: new ProviderError("gmail", "createDraft", { status: 400 }), lands: false };
    expect(await applyAction(hh.ctx, id)).toMatchObject({ ok: false, errorCode: "PROVIDER_ERROR" });
    expect(getAction(hh.db, id)!.status).toBe("failed");
  });

  it("the only earlier claim was released: the retry writes its own draft", async () => {
    const { hh, id, state, seed, draft } = await setup();
    state.postFails = notSignedIn;
    expect(await applyAction(hh.ctx, id)).toMatchObject({ ok: false, errorCode: "AUTH_REQUIRED" });
    seed(draft); // dr_1: written by hand after the refusal
    expect(await applyAction(hh.ctx, id)).toMatchObject({ ok: true, replayed: false, output: { draft_id: "dr_2" } });
    expect(state.posts).toBe(2);
  });

  it("the only earlier claim was released and the plan expired: PLAN_EXPIRED, not applied on the user's draft", async () => {
    const { hh, id, state, seed, draft } = await setup();
    state.postFails = notSignedIn;
    await applyAction(hh.ctx, id);
    seed(draft);
    now = BASE + 48 * 3_600_000;
    expect(await applyAction(hh.ctx, id)).toMatchObject({ ok: false, errorCode: "PLAN_EXPIRED" });
  });
});

describe("a concurrent apply of the same action", () => {
  it("does not adopt an identical older draft while the first apply's POST is in flight", async () => {
    const { hh, id, other, state, seed, draft } = await setup();
    seed(draft); // dr_1
    let inner: unknown;
    state.onPost = async () => {
      state.onPost = undefined;
      inner = await applyAction(other, id);
    };
    expect(await applyAction(hh.ctx, id)).toMatchObject({ ok: true, replayed: false, output: { draft_id: "dr_2" } });
    expect(inner).toMatchObject({ ok: false, errorCode: "PROVIDER_ERROR" });
    expect((getAction(hh.db, id)!.result_json as { draftId: string }).draftId).toBe("dr_2");
  });

  it("still recovers its own draft by content after a crash, once the hold has passed", async () => {
    const { hh, id, other, state } = await setup();
    let stored!: () => void;
    const landed = new Promise<void>((r) => (stored = r));
    state.onStored = () => {
      stored();
      return new Promise<void>(() => undefined);
    };
    void applyAction(hh.ctx, id);
    await landed;
    expect(await applyAction(other, id)).toMatchObject({ ok: false, errorCode: "PROVIDER_ERROR" });
    now = BASE + HOLD;
    expect(await applyAction(other, id)).toMatchObject({ ok: true, replayed: true, output: { draft_id: "dr_1" } });
    expect(state.posts).toBe(1);
  });
});
