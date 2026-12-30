import { test } from "node:test";
import assert from "node:assert/strict";
import { plan, requests, safeText } from "../demo/github/policy.mjs";

const call = (params) => ({ method: "tools/call", params });
test("GitHub demo defaults to a public example and permits exactly three ordered reads", () => {
  const calls = plan([]);
  assert.deepEqual(calls[0].arguments, {
    owner: "octocat",
    repo: "Hello-World",
  });
  assert.deepEqual(
    calls.map((c) => c.name),
    ["list_branches", "list_commits", "get_repository_tree"],
  );
  const permit = requests(calls);
  for (const method of [
    "initialize",
    "notifications/initialized",
    "tools/list",
    "ping",
  ])
    assert.ok(permit({ method }));
  for (const c of calls) {
    assert.ok(permit(call(c)));
    assert.equal(permit(call(c)), false);
  }
});

test("GitHub demo rejects changed targets, extra arguments, writes and out-of-order reads", () => {
  const calls = plan([
    "--repo",
    "example/release",
    "--branch",
    "v1",
    "--path",
    "docs/",
  ]);
  const permit = requests(calls);
  const [branches, commits, tree] = calls;
  assert.equal(permit(call(commits)), false);
  assert.equal(permit({ method: "resources/read" }), false);
  assert.equal(permit(call({ ...branches, name: "push_files" })), false);
  for (const override of [
    { owner: "someone" },
    { repo: "another" },
    { page: 2 },
  ])
    assert.equal(
      permit(
        call({
          ...branches,
          arguments: { ...branches.arguments, ...override },
        }),
      ),
      false,
    );
  assert.ok(permit(call(branches)));
  assert.equal(
    permit(
      call({
        ...commits,
        arguments: { ...commits.arguments, fields: ["message"] },
      }),
    ),
    false,
  );
  assert.ok(permit(call(commits)));
  assert.equal(
    permit(
      call({ ...tree, arguments: { ...tree.arguments, path_filter: "" } }),
    ),
    false,
  );
  assert.ok(permit(call(tree)));
  for (const args of [
    ["--repo", "https://example.org/project"],
    ["--path", "../secret"],
    ["--branch", "ref\ntext"],
    ["--repo", "example/project?token=test"],
  ])
    assert.throws(() => plan(args));
});
test("GitHub demo blocks credential echoes before forwarding server output", () => {
  const secret = "synthetic-test-marker";
  for (const text of [
    secret,
    Buffer.from(secret).toString("base64"),
    "https://example.org/?token=value",
    "Bearer synthetic-test-value",
    "PRIVATE KEY",
  ])
    assert.equal(safeText(JSON.stringify({ text }), secret), false);
  assert.ok(safeText('{"name":"main"}', secret));
});
