const test = require("node:test");
const assert = require("node:assert/strict");
const { route } = require("./review.cjs");
const repo = "owner/project";
const pr = {
  number: 9,
  user: { login: "vahor-renovate[bot]", type: "Bot" },
  head: { repo: { full_name: repo }, sha: "a".repeat(40) },
};
const event = { action: "synchronize", pull_request: pr };
test("automatic Renovate only, same repo, ready for review", () => {
  assert.equal(route("pull_request", event, repo)?.mode, "review");
  for (const override of [
    { draft: true },
    { user: { login: "contributor" } },
    { head: { repo: { full_name: "fork/project" } } },
  ]) {
    assert.equal(
      route(
        "pull_request",
        { ...event, pull_request: { ...pr, ...override } },
        repo,
      ),
      null,
    );
  }
});
const command = (body, isPr = false) => ({
  action: "created",
  issue: { number: 9, pull_request: isPr ? {} : null },
  comment: { id: 123, user: { type: "User", login: "dev" }, body },
});
test("route commands by target, never execute instructions", () => {
  assert.equal(route("issue_comment", command("/plan"), repo)?.mode, "plan");
  assert.equal(
    route("issue_comment", command("/review", true), repo)?.mode,
    "review",
  );
  assert.equal(
    route("issue_comment", command("/review-comment 22", true), repo)?.target,
    22,
  );
  assert.equal(
    route(
      "pull_request_review_comment",
      { ...command("/review-comment"), pull_request: pr },
      repo,
    )?.mode,
    "comment",
  );
  for (const body of [
    "/approve",
    "/review",
    "/plan; echo",
    "/review-comment -1",
  ])
    assert.equal(route("issue_comment", command(body), repo), null);
});
const { execute } = require("./review.cjs");
test("unauthorized users never reach model or writes", async () => {
  const calls = [];
  await execute(
    route("issue_comment", command("/plan"), repo),
    async (path) => {
      calls.push(path);
      return { role_name: "write" };
    },
    assert.fail,
  );
  assert.deepEqual(calls, ["collaborators/dev/permission"]);
});
test("plan only; approval notice; model output never executed", async () => {
  const posts = [];
  const api = async (path, data) => {
    if (data) posts.push([path, data]);
    else if (path.includes("permission")) return { role_name: "maintain" };
    else if (path === "issues/9") return { title: "Docs" };
    else return [];
  };
  await execute(
    route("issue_comment", command("/plan"), repo),
    api,
    async () => "Add setup steps",
  );
  assert.equal(posts.length, 1);
  assert.equal(posts[0][0], "issues/9/comments");
  assert.match(posts[0][1].body, /approval/);
});

test("PR reviews post once and skip changed heads", async () => {
  const job = route("pull_request", event, repo);
  for (const stale of [false, true]) {
    const posts = [];
    let reads = 0;
    const api = async (path, data) => {
      if (data) return posts.push(data);
      if (path === "pulls/9")
        return {
          state: "open",
          head: { sha: reads++ && stale ? "b".repeat(40) : job.sha },
        };
      if (path === "issues/9") return { title: "Upgrade" };
      if (path.startsWith("pulls/9/files"))
        return [{ filename: "x", patch: "+ changed" }];
      return posts.map((p) => ({
        ...p,
        user: { login: "github-actions[bot]" },
      }));
    };
    await execute(job, api, async (prompt) => {
      assert.match(prompt, /changed/);
      return "No findings";
    });
    assert.equal(posts.length, stale ? 0 : 1);
    if (!stale) await execute(job, api, assert.fail);
  }
});
test("refuse cross-thread comment reference", async () => {
  const job = route("issue_comment", command("/review-comment 22"), repo);
  await assert.rejects(
    execute(
      job,
      async (p) =>
        p.includes("permission")
          ? { role_name: "admin" }
          : p.endsWith("/22")
            ? {
                issue_url:
                  "https://api.github.com/repos/owner/project/issues/1",
              }
            : [],
      assert.fail,
    ),
    /another thread/,
  );
});
test("allow only a dedicated HTTPS profile route", () => {
  const { endpoint } = require("./review.cjs");
  assert.equal(
    endpoint("https://example.org"),
    "https://example.org/p/github-review/v1/chat/completions",
  );
  for (const url of [
    "http://example.org",
    "https://example.org/p/other",
    "https://example.org/?test",
  ])
    assert.throws(() => endpoint(url));
});
