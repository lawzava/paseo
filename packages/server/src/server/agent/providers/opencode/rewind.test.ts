import { V2Harness } from "./test-utils/v2-harness.js";
import { OpenCodeV2AgentClient } from "./v2/agent.js";
import { describe, expect, test } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { OpenCodeAgentClient } from "../opencode-agent.js";
import { revertOpenCodeConversationAndFiles, type OpenCodeRewindClient } from "./rewind.js";

function rewindCapabilities(capabilities: OpenCodeAgentClient["capabilities"]) {
  return {
    supportsRewindConversation: capabilities.supportsRewindConversation,
    supportsRewindFiles: capabilities.supportsRewindFiles,
    supportsRewindBoth: capabilities.supportsRewindBoth,
  };
}

class FakeOpencodeClient implements OpenCodeRewindClient {
  readonly recordedReverts: Array<{ sessionID: string; directory: string; messageID: string }> = [];
  revertResponse: Awaited<ReturnType<OpenCodeRewindClient["session"]["revert"]>> = {};

  readonly session = {
    revert: async (input: { sessionID: string; directory: string; messageID: string }) => {
      this.recordedReverts.push(input);
      return this.revertResponse;
    },
  };
}

describe("OpenCode rewind", () => {
  test("rewinds conversation and files to the OpenCode user message", async () => {
    const opencode = new FakeOpencodeClient();

    await revertOpenCodeConversationAndFiles({
      client: opencode,
      sessionId: "session-1",
      cwd: "/workspace/project",
      messageId: "user-message-1",
    });

    expect(opencode.recordedReverts).toEqual([
      { sessionID: "session-1", directory: "/workspace/project", messageID: "user-message-1" },
    ]);
  });

  test("surfaces OpenCode revert errors", async () => {
    const opencode = new FakeOpencodeClient();
    opencode.revertResponse = { error: { name: "NotFoundError", message: "missing message" } };

    await expect(
      revertOpenCodeConversationAndFiles({
        client: opencode,
        sessionId: "session-1",
        cwd: "/workspace/project",
        messageId: "missing-message",
      }),
    ).rejects.toThrow("missing message");
    expect(opencode.recordedReverts).toEqual([
      { sessionID: "session-1", directory: "/workspace/project", messageID: "missing-message" },
    ]);
  });

  test("declares only combined rewind capability", () => {
    const client = new OpenCodeAgentClient(createTestLogger());

    expect(rewindCapabilities(client.capabilities)).toEqual({
      supportsRewindConversation: false,
      supportsRewindFiles: false,
      supportsRewindBoth: true,
    });
  });
});

test.each([
  { mode: "conversation and files", method: "revertBoth", files: true },
  { mode: "conversation only", method: "revertConversation", files: false },
] as const)(
  "OpenCode v2 commits $mode rewind only after staging succeeds",
  async ({ method, files }) => {
    const harness = new V2Harness();
    const operations: string[] = [];
    harness.interrupt = async () => {
      operations.push("interrupt");
      return { interrupted: true };
    };
    harness.api.session.revert.stage = async (input) => {
      expect(input).toEqual({ sessionID: "session", messageID: "user-message", files });
      operations.push("stage");
      return harness.info;
    };
    harness.api.session.revert.commit = async (input) => {
      expect(input).toEqual({ sessionID: "session" });
      operations.push("commit");
      return harness.info;
    };
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      await session[method]!({ messageId: "user-message" });
      expect(operations).toEqual(["interrupt", "stage", "commit"]);
      harness.api.session.revert.stage = async () => {
        throw new Error("snapshot missing");
      };
      await expect(session[method]!({ messageId: "missing" })).rejects.toThrow("snapshot missing");
      expect(operations).toEqual(["interrupt", "stage", "commit", "interrupt"]);
    } finally {
      await session.close();
    }
  },
);

test("OpenCode v2 advertises conversation and combined rewind, but not files-only rewind", async () => {
  const harness = new V2Harness();
  const client = new OpenCodeV2AgentClient({
    logger: createTestLogger(),
    runtime: harness.runtime,
  });
  const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
  try {
    const expected = {
      supportsRewindConversation: true,
      supportsRewindFiles: false,
      supportsRewindBoth: true,
    };
    expect(rewindCapabilities(client.capabilities)).toEqual(expected);
    expect(rewindCapabilities(session.capabilities)).toEqual(expected);
  } finally {
    await session.close();
  }
});
