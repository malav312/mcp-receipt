import { isDeepStrictEqual, parseArgs } from "node:util";

export function plan(args) {
  const {
    values: { repo, branch, path },
  } = parseArgs({
    args,
    options: {
      repo: { type: "string" },
      branch: { type: "string" },
      path: { type: "string" },
    },
  });
  const target = repo ?? "octocat/Hello-World";
  const ref = branch ?? (repo ? "main" : "master");
  const prefix = path ?? (repo ? "README.md" : "README");
  if (
    !/^[A-Za-z0-9-]+\/[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(target) ||
    ![ref, prefix].every(
      (s) =>
        /^[\w.-][\w./-]*$/.test(s) && !s.includes("..") && !s.includes("//"),
    ) ||
    ref.endsWith("/") ||
    prefix === "."
  )
    throw Error("Invalid repository, branch or path");
  const [owner, name] = target.split("/");
  const base = { owner, repo: name };
  return [
    { name: "list_branches", arguments: base },
    {
      name: "list_commits",
      arguments: { ...base, sha: ref, perPage: 3, fields: ["sha"] },
    },
    {
      name: "get_repository_tree",
      arguments: {
        ...base,
        tree_sha: ref,
        recursive: true,
        path_filter: prefix,
      },
    },
  ];
}

// Accept exactly one of each planned request, in order. Reject extra
// parameters even if the server would otherwise accept them.
export function requests(calls) {
  let index = 0;
  return (msg) => {
    if (
      [
        "initialize",
        "notifications/initialized",
        "notifications/cancelled",
        "tools/list",
        "ping",
      ].includes(msg.method)
    )
      return true;
    if (msg.method !== "tools/call" || index >= calls.length) return false;
    const { name, arguments: args } = calls[index];
    if (
      msg.params?.name !== name ||
      !isDeepStrictEqual(msg.params.arguments, args)
    )
      return false;
    index++;
    return true;
  };
}

export function safeText(text, token) {
  return (
    !text.includes(token) &&
    !text.includes(Buffer.from(token).toString("base64")) &&
    !/(?:gh[pousr]_|github_pat_|sk-ant-|bearer\s+[\w.-]{12}|PRIVATE KEY|[?&]token=)/i.test(
      text,
    )
  );
}
