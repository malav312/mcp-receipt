import Head from "next/head";
import { useState, useEffect } from "react";
import styles from "./sales.module.css";

async function request(path, data) {
  const res = await fetch(
    "/api/" + path,
    data
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        }
      : {},
  );
  if (!res.ok) throw Error(String(res.status));
  return res.json();
}
function download(name, content) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(
    new Blob([content], { type: "application/octet-stream" }),
  );
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
function Results({ report }) {
  const [status, setStatus] = useState("Verified");
  const [edited, setEdited] = useState(false);
  const { presentation, signer, authority } = report;
  const statements = presentation.fields.map(
    (f) => JSON.parse(f.value).data.statements[0],
  );
  const [paid, pending, refunded] = statements[0].rows;
  const [east, west] = statements[1].rows;
  const total =
    Number(paid.total_usd) +
    Number(pending.total_usd) +
    Number(refunded.total_usd);
  async function check(change) {
    const copy = structuredClone(report);
    if (change)
      copy.presentation.fields[0].value =
        copy.presentation.fields[0].value.replace("610", "910");
    setEdited(change);
    setStatus("Checking…");
    try {
      await request("verify", copy);
      setStatus("Verified");
    } catch (e) {
      setStatus(
        e.message === "422"
          ? "Rejected · the reply changed"
          : "Could not verify",
      );
    }
  }
  return (
    <article>
      <h2>${paid.total_usd} collected</h2>
      <p>
        Five of the nine orders were paid. The ${total} order total also
        includes ${pending.total_usd} pending and ${refunded.total_usd}{" "}
        refunded.
      </p>
      <p>
        East brought in ${east.paid_usd} and West ${west.paid_usd}. We refunded{" "}
        {statements[2].rows[0].refund_pct}% of orders.
      </p>
      <details>
        <summary>View receipt · 3 verified calls</summary>
        <p className={styles.small}>Signed for {presentation.receipt.actor}</p>
        {statements.map(({ sql, rows }, i) => (
          <section key={i}>
            <h3>{["Orders by status", "Paid by region", "Refund rate"][i]}</h3>
            <pre>{sql}</pre>
            <table>
              <thead>
                <tr>
                  {Object.keys(rows[0]).map((k) => (
                    <th key={k}>{k}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, j) => (
                  <tr key={j}>
                    {Object.values(row).map((v, k) => (
                      <td key={k}>{v}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
        <h3>Would an edit pass?</h3>
        <p>Test a copy of the first reply. Your original stays signed.</p>
        <p role="status">
          Paid ${edited ? "910" : "610"} · {status}
        </p>
        <button
          disabled={status === "Checking…"}
          onClick={() => check(!edited)}
        >
          {edited ? "Verify original" : "Change $610 to $910"}
        </button>
        <h3>Verify offline</h3>
        <p>
          Save all three files together. The receipt includes SQL and sample
          results.
        </p>
        <div className={styles.links}>
          {[
            ["results.json", JSON.stringify(presentation, null, 2)],
            ["signer.pub", signer],
            ["authority.pub", authority],
          ].map(([name, value]) => (
            <button key={name} onClick={() => download(name, value)}>
              {name}
            </button>
          ))}
        </div>
        <pre>
          node dist/verifier.mjs results.json --public signer.pub --authority
          authority.pub --actor {presentation.receipt.actor} --scope
          postgres:read --allow execute_sql --require-success
        </pre>
      </details>
    </article>
  );
}
export default function Sales() {
  const [user, setUser] = useState(null),
    [signup, setSignup] = useState(true),
    [busy, setBusy] = useState(true),
    [error, setError] = useState(""),
    [report, setReport] = useState(null);
  useEffect(() => {
    request("me")
      .then(setUser)
      .catch(() => {})
      .finally(() => setBusy(false));
  }, []);
  async function act(fn, message) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch {
      setError(message);
    } finally {
      setBusy(false);
    }
  }
  function login(e) {
    e.preventDefault();
    const fields = Object.fromEntries(new FormData(e.currentTarget));
    act(async () => {
      await request(
        signup ? "auth/sign-up/email" : "auth/sign-in/email",
        signup ? { ...fields, name: "Analyst" } : fields,
      );
      setUser(await request("me"));
    }, "Check your email and password, or switch between creating an account and signing in.");
  }
  return (
    <main className={styles.main}>
      <Head>
        <title>Sales review · mcp-receipt</title>
      </Head>
      <header>
        <b>Sales review</b>
        {user ? (
          <button
            disabled={busy}
            onClick={() =>
              act(async () => {
                await request("auth/sign-out", {});
                setUser(null);
                setReport(null);
                setSignup(false);
              }, "Could not sign out.")
            }
          >
            Sign out
          </button>
        ) : (
          <span>mcp-receipt</span>
        )}
      </header>
      <h1>How much did we actually collect?</h1>
      {!user ? (
        <>
          <p>
            Follow nine sample orders from a sales report back to the SQL that
            produced it.
          </p>
          <form onSubmit={login}>
            <h3>{signup ? "Create a temporary account" : "Sign in"}</h3>
            <p className={styles.small}>
              Use a fictional email and a throwaway password. Accounts disappear
              when the server stops.
            </p>
            <label>
              Email
              <input
                type="email"
                name="email"
                placeholder="analyst@example.test"
                required
              />
            </label>
            <label>
              Password
              <input
                type="password"
                name="password"
                placeholder="At least 8 characters"
                minLength={8}
                required
              />
            </label>
            <button disabled={busy}>
              {signup ? "Create account" : "Sign in"}
            </button>
            <button
              className={styles.link}
              type="button"
              onClick={() => setSignup(!signup)}
            >
              {signup ? "Sign in instead" : "Create an account"}
            </button>
          </form>
        </>
      ) : report ? (
        <Results report={report} />
      ) : (
        <>
          <p>
            The order book shows $830. Check the paid orders, regional totals
            and refund rate before you send the weekly update.
          </p>
          <p className={styles.small}>
            {user.claude
              ? "Claude Code will receive the sample SQL and replies."
              : "Local client · PostgreSQL · Read-only"}
          </p>
          <button
            disabled={busy}
            onClick={() =>
              act(
                async () => setReport(await request("analyze", {})),
                "Could not verify the report. Check PostgreSQL tools and the selected client.",
              )
            }
          >
            {busy
              ? "Checking three queries…"
              : user.claude
                ? "Ask Claude Code"
                : "Run sales analysis"}
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
