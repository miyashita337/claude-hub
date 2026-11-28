import { describe, test, expect } from "bun:test";
import {
  dispatchRefusalNotice,
  gateDispatch,
  isDepartmentChannel,
  notifyDispatchRefusal,
} from "../../src/session/dispatch";
import { CHANNEL_MAP } from "../../src/config/channels";

/**
 * Issue #568: 人が投稿した `/dispatch` を断ったとき、投稿者に 1 行返す。
 * 以前はログだけで、Discord 上は「Supervisor が止まっている」のと区別できなかった。
 *
 * 統合ジャーニーAC との対応:
 *   J1 = 許可外の人の投稿 → 拒否理由が 1 回返り、dispatch は走らない
 *   J3 = 部署でないチャンネル（#corp）→「部署チャンネルで投稿してください」が返る
 */

const HUMAN = { senderIsBot: false };
const BOT = { senderIsBot: true };

function recorder(): { posts: string[]; post: (t: string) => Promise<void> } {
  const posts: string[] = [];
  return {
    posts,
    post: async (t) => {
      posts.push(t);
    },
  };
}

describe("dispatchRefusalNotice (#568)", () => {
  test("J1: 許可リストに無い人の投稿には理由つきの 1 行を返す", () => {
    const notice = dispatchRefusalNotice({
      refusal: { kind: "denied", reason: "source_not_allowlisted" },
      ...HUMAN,
    });
    expect(notice).not.toBeNull();
    expect(notice).toContain("/dispatch を許可されていません");
    expect(notice).toContain("dispatchFrom");
    expect(notice?.includes("\n")).toBe(false);
  });

  test("拒否理由ごとに文面が変わる", () => {
    const reasons = [
      "policy_unavailable",
      "channel_not_configured",
      "source_not_allowlisted",
    ] as const;
    const notices = reasons.map((reason) =>
      dispatchRefusalNotice({ refusal: { kind: "denied", reason }, ...HUMAN }),
    );
    expect(new Set(notices).size).toBe(reasons.length);
    for (const n of notices) expect(n).toContain("/dispatch を許可されていません");
  });

  test("J3: 部署でないチャンネル（#corp）への人の投稿には案内を返す", () => {
    const notice = dispatchRefusalNotice({
      refusal: { kind: "not_department" },
      ...HUMAN,
    });
    expect(notice).toContain("部署チャンネルで投稿してください");
    expect(notice?.includes("\n")).toBe(false);
  });

  test("bot・webhook には返さない（応答ループ防止）", () => {
    expect(
      dispatchRefusalNotice({
        refusal: { kind: "denied", reason: "source_not_allowlisted" },
        ...BOT,
      }),
    ).toBeNull();
    expect(
      dispatchRefusalNotice({ refusal: { kind: "not_department" }, ...BOT }),
    ).toBeNull();
  });
});

describe("notifyDispatchRefusal (#568)", () => {
  test("J1: 人の投稿なら post を 1 回だけ呼ぶ", async () => {
    const { posts, post } = recorder();
    const posted = await notifyDispatchRefusal(
      { refusal: { kind: "denied", reason: "source_not_allowlisted" }, ...HUMAN },
      post,
    );
    expect(posted).toBe(true);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toBe(
      dispatchRefusalNotice({
        refusal: { kind: "denied", reason: "source_not_allowlisted" },
        ...HUMAN,
      }) as string,
    );
    expect(posts[0]).toContain("source_not_allowlisted");
  });

  test("bot・webhook なら post を呼ばない", async () => {
    const { posts, post } = recorder();
    const posted = await notifyDispatchRefusal(
      { refusal: { kind: "denied", reason: "source_not_allowlisted" }, ...BOT },
      post,
    );
    expect(posted).toBe(false);
    expect(posts).toHaveLength(0);
  });
});

describe("gateDispatch (#568)", () => {
  const denied = () =>
    ({ allowed: false, reason: "source_not_allowlisted" }) as const;

  test("返信の投稿に失敗しても拒否のまま（起動へ進まない）で、失敗は記録される", async () => {
    const errors: string[] = [];
    const gate = await gateDispatch({
      config: {},
      channelName: "team-salary",
      senderIsBot: false,
      authorize: denied,
      post: async () => {
        throw new Error("Missing Permissions");
      },
      warn: () => {},
      logError: (line) => {
        errors.push(line);
      },
    });
    expect(gate.action).toBe("refused");
    expect(errors).toEqual(["[Bot] Dispatch notice failed in channel team-salary:"]);
  });

  test("部署ではないチャンネルでは送信元の認可を呼ばない（本社の dispatchFrom を見ない）", async () => {
    let authorizeCalls = 0;
    const { posts, post } = recorder();
    const gate = await gateDispatch({
      config: { dispatchTarget: false },
      channelName: "corp",
      senderIsBot: false,
      authorize: () => {
        authorizeCalls += 1;
        return { allowed: true, reason: "allowed" };
      },
      post,
      warn: () => {},
    });
    expect(gate.action).toBe("refused");
    expect(authorizeCalls).toBe(0);
    expect(posts).toHaveLength(1);
  });

  test("認可された送信元は config を持って先へ進む（返信もログも出ない）", async () => {
    const { posts, post } = recorder();
    const warnings: string[] = [];
    const config = { dispatchTarget: true, displayName: "Team Salary" };
    const gate = await gateDispatch({
      config,
      channelName: "team-salary",
      senderIsBot: false,
      authorize: () => ({ allowed: true, reason: "allowed" }),
      post,
      warn: (line) => {
        warnings.push(line);
      },
    });
    expect(gate).toEqual({ action: "proceed", config });
    expect(posts).toHaveLength(0);
    expect(warnings).toHaveLength(0);
  });

  test("allowed=false で reason が allowed の壊れた判定でも起動へ進まない", async () => {
    const { posts, post } = recorder();
    const gate = await gateDispatch({
      config: {},
      channelName: "team-salary",
      senderIsBot: false,
      authorize: () => ({ allowed: false, reason: "allowed" }),
      post,
      warn: () => {},
    });
    expect(gate.action).toBe("refused");
    expect(posts).toHaveLength(0);
  });

  test("既定のログ出力先（console）でも拒否が記録される", async () => {
    const warnCalls: unknown[][] = [];
    const errorCalls: unknown[][] = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args);
    };
    console.error = (...args: unknown[]) => {
      errorCalls.push(args);
    };
    try {
      await gateDispatch({
        config: {},
        channelName: "team-salary",
        senderIsBot: false,
        authorize: denied,
        post: async () => {
          throw new Error("boom");
        },
      });
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
    }
    expect(warnCalls).toHaveLength(1);
    expect(String(warnCalls[0]?.[0])).toContain(
      "Dispatch denied (reason=source_not_allowlisted) in channel team-salary",
    );
    expect(errorCalls).toHaveLength(1);
  });
});

describe("isDepartmentChannel (#568)", () => {
  test("CHANNEL_MAP に無いチャンネルは部署ではない", () => {
    expect(isDepartmentChannel(undefined)).toBe(false);
  });

  test("J3: 本社の #corp は部署ではない", () => {
    expect(isDepartmentChannel(CHANNEL_MAP.get("corp"))).toBe(false);
  });

  test("dispatchTarget を明示しないチャンネルは部署（brief の有無では決まらない）", () => {
    expect(isDepartmentChannel({})).toBe(true);
    expect(isDepartmentChannel({ dispatchTarget: true })).toBe(true);
    expect(isDepartmentChannel({ dispatchTarget: false })).toBe(false);
  });

  test("corp の dispatch 先（team-salary / convert-service / agent-base）は部署", () => {
    for (const name of ["team-salary", "convert-service", "agent-base"]) {
      const config = CHANNEL_MAP.get(name);
      expect(config).toBeDefined();
      expect(isDepartmentChannel(config)).toBe(true);
    }
  });

  test("#corp 以外の CHANNEL_MAP は全て部署のまま（既存の dispatch 先を減らさない）", () => {
    const nonDepartments = [...CHANNEL_MAP.entries()]
      .filter(([, config]) => !isDepartmentChannel(config))
      .map(([name]) => name);
    expect(nonDepartments).toEqual(["corp"]);
  });
});
