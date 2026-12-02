export interface IssueRef {
  url: string;
  owner: string;
  repo: string;
  number: string;
}

export function parseIssueUrl(url: string): IssueRef {
  const match =
    /^https:\/\/github\.com\/([A-Za-z\d](?:[A-Za-z\d-]{0,37}[A-Za-z\d])?)\/([A-Za-z\d_.-]{1,100})\/issues\/([1-9]\d*)$/.exec(
      url,
    );
  if (
    !match ||
    match[0] !== url ||
    match[1].includes("--") ||
    [".", ".."].includes(match[2])
  ) {
    throw new Error("--issue must be a GitHub issue URL.");
  }
  return { url, owner: match[1], repo: match[2], number: match[3] };
}

export function createIssueGitHub(
  issue: IssueRef,
  token: string | undefined,
  request = fetch,
) {
  const endpoint = `https://api.github.com/repos/${issue.owner}/${issue.repo}`;
  async function call(
    path: string,
    failure: string,
    payload?: object,
  ): Promise<{ data: Record<string, unknown>; scopes: string | null }> {
    try {
      const response = await request(endpoint + path, {
        method: payload ? "POST" : "GET",
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(token && { Authorization: "Bearer " + token }),
          ...(payload && { "Content-Type": "application/json" }),
        },
        ...(payload && { body: JSON.stringify(payload) }),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) {
        const data: unknown = await response.json();
        if (typeof data === "object" && data !== null && !Array.isArray(data))
          return {
            data: data as Record<string, unknown>,
            scopes: response.headers.get("X-OAuth-Scopes"),
          };
      }
    } catch {
      // Network and provider details can contain credentials.
    }
    throw new Error(failure);
  }

  return {
    async repository(requireWrite: boolean) {
      const { data: repo, scopes } = await call(
        "",
        "Could not read GitHub repository details.",
      );
      if (repo.private !== false)
        throw new Error("Only public GitHub repositories are supported.");
      const classicScopeMissing =
        scopes !== null &&
        !/^(?:github_pat_|gh[su]_)/.test(token ?? "") &&
        !scopes
          .split(/,\s*/)
          .some((scope) => scope === "repo" || scope === "public_repo");
      if (
        requireWrite &&
        (repo.archived === true ||
          !repo.permissions ||
          (repo.permissions as { push?: boolean }).push !== true ||
          classicScopeMissing)
      )
        throw new Error(
          "--open-pr requires GITHUB_TOKEN with repository write access.",
        );
      if (typeof repo.default_branch !== "string")
        throw new Error("GitHub did not return a default branch.");
      return repo.default_branch;
    },
    async issue(allowClosed: boolean) {
      const { data: issueData } = await call(
        "/issues/" + issue.number,
        "Could not fetch the GitHub issue.",
      );
      if (Object.hasOwn(issueData, "pull_request"))
        throw new Error("The URL refers to a pull request.");
      if (issueData.state === "closed" && !allowClosed)
        throw new Error("The issue is closed. Use --allow-closed to continue.");
      if (
        typeof issueData.title !== "string" ||
        !["open", "closed"].includes(String(issueData.state))
      )
        throw new Error("GitHub returned an invalid issue.");
      return {
        title: issueData.title,
        body:
          typeof issueData.body === "string"
            ? issueData.body.slice(0, 8_000)
            : "",
      };
    },
    async openDraft(title: string, body: string, head: string, base: string) {
      const { data: pr } = await call(
        "/pulls",
        "Could not open the draft pull request. Check token pull-request write access and repository policy.",
        { title, body, head, base, draft: true },
      );
      if (
        typeof pr.number !== "number" ||
        !Number.isSafeInteger(pr.number) ||
        pr.number < 1
      )
        throw new Error("GitHub did not return a pull request number.");
      return `https://github.com/${issue.owner}/${issue.repo}/pull/${pr.number}`;
    },
  };
}
