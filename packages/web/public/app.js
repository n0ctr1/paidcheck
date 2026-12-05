// paidcheck.dev: every value on this page comes from GET <api>/public/state at load time.
// The API is the <meta name="paidcheck-api"> value, or ?api=<url> for local testing.
(() => {
  "use strict";
  const q = new URLSearchParams(location.search).get("api");
  const API = (q || document.querySelector('meta[name="paidcheck-api"]').content).replace(/\/$/, "");
  const HASHSCAN = "https://hashscan.io/testnet";

  const $ = (id) => document.getElementById(id);
  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") n.className = v; else n.setAttribute(k, v);
    }
    for (const k of kids.flat(Infinity)) if (k != null && k !== false) n.append(k instanceof Node ? k : String(k));
    return n;
  }
  const link = (href, text) => el("a", { href, target: "_blank", rel: "noopener" }, text);
  const short = (s, a = 6, b = 4) => (s && s.length > a + b + 1 ? `${s.slice(0, a)}…${s.slice(-b)}` : s || "");
  const fill = (key, text) => document.querySelectorAll(`[data-k="${key}"]`).forEach((n) => (n.textContent = text));
  const trim = (s) => Number(s).toLocaleString("en-US", { maximumSignificantDigits: 4, maximumFractionDigits: 18 });
  const usd = (s) => {
    const n = Number(s);
    if (n !== 0 && Math.abs(n) < 0.0001) return n < 0 ? "-<$0.0001" : "<$0.0001";
    const digits = n !== 0 && Math.abs(n) < 0.01 ? Math.abs(n).toFixed(4).replace(/0+$/, "") : Math.abs(n).toFixed(2);
    return `${n < 0 ? "-" : ""}$${digits}`;
  };

  /** A ledger / payment reference to the right explorer. */
  function txLink(ref) {
    if (!ref) return "";
    if (/^0x[0-9a-f]{64}$/i.test(ref)) return link(`https://sepolia.etherscan.io/tx/${ref}`, short(ref, 8, 6));
    if (/^0\.0\.\d+@\d+\.\d+$/.test(ref)) return link(`${HASHSCAN}/transaction/${ref}`, short(ref, 12, 6));
    return ref;
  }
  const topicRef = (ref) => {
    if (!ref) return "";
    const [topic, seq] = ref.split("/");
    return link(`${HASHSCAN}/topic/${topic}`, `${topic} #${seq}`);
  };

  function amountOf(req, usdc) {
    if (!req || req.amount == null) return "";
    if (req.asset === usdc) return `${(Number(req.amount) / 1e6).toString()} USDC`;
    return `${req.amount} ${req.asset}`;
  }

  // ---- 01: the two 402 answers as a diff ----
  function renderDiff(demo) {
    const box = $("diff");
    const h = demo && demo.honest && demo.honest.requirement;
    const i = demo && demo.impostor && demo.impostor.requirement;
    if (!h || !i) return box.replaceChildren(el("p", { class: "wait" }, "the demo services are not answering right now"));
    const line = (cls, text) => el("span", { class: cls }, text + "\n");
    const answer = (req, url, label, cls) => {
      const e = (req.extra && req.extra.erc8004) || {};
      return el("div", { class: "side402" },
        el("div", { class: "label402" }, label, " ", el("span", { class: "dim" }, new URL(url).pathname)),
        el("pre", { class: "diff" },
          line("dim", "{"),
          line("dim", `  "network": "${req.network}",`),
          line("dim", `  "asset":   "${req.asset}",`),
          line("dim", `  "amount":  "${req.amount}",`),
          line(cls, `  "payTo":   "${req.payTo}",`),
          line("dim", `  "extra": { "erc8004": {`),
          line("dim", `    "registry": "${short(e.registry, 22, 6)}",`),
          line("dim", `    "agentId":  "${e.agentId}"`),
          line("dim", "  } }"),
          line("dim", "}")));
    };
    box.replaceChildren(
      answer(h, demo.honest.url, "Honest seller", "same"),
      answer(i, demo.impostor.url, "Impostor", "add"));
  }

  // ---- 02: cheques with stamps from the live reports ----
  function cheque(kase, usdc, forged) {
    const r = kase.report;
    if (!r) return el("div", { class: "cheque" }, el("p", { class: "wait" }, `${kase.url}: ${kase.error || "not read"}`));
    const id = r.identity || {};
    const CHAINS = { "eip155:296": "Hedera", "eip155:11155111": "Sepolia" };
    const good = (v) => /^(verified|ens-verified)|pass$/.test(v);
    const bad = (v) => /(invalid|mismatch|fail)/.test(v);
    const val = (v) => el("span", { class: good(v) ? "ok" : bad(v) ? "bad" : "" }, v);
    const c = (r.ens && r.ens.checks) || {};
    const ensFails = Object.entries(c).filter(([, v]) => v !== "pass").map(([k, v]) => `${k} ${v}`);
    const rows = [
      ["ERC-8478", val(r.outcomes.erc8478)],
      ["Hedera acct", val(r.outcomes.hedera)],
      ["ENS", r.ens ? val(ensFails.length ? ensFails.join(", ") : `${Object.keys(c).join(" ")} pass`) : val("not read")],
      ...r.readAt.map((x) => [`${CHAINS[x.chain] || x.chain} block`, `#${x.block}`]),
    ];
    const micr = el("dl", { class: "micr" }, rows.map(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]));
    return el("div", { class: `cheque${forged ? " forged" : ""}` },
      el("div", { class: `stamp ${r.tier}` }, r.tier),
      el("div", { class: "row" },
        el("div", {}, el("div", { class: "label" }, "Pay to the order of"), el("div", { class: "line payee" }, id.ens || "no ENS name")),
        el("div", { class: "amount" }, amountOf(kase.requirement, usdc))),
      el("div", { class: "two" },
        el("div", {}, el("div", { class: "label" }, `payTo · ${r.network}`), el("div", { class: "line acct" }, r.payTo)),
        el("div", {}, el("div", { class: "label" }, "ERC-8004 · agent wallet"),
          el("div", { class: "line" }, id.agentId ? `#${id.agentId}` : "none", id.agentWallet ? ` · ${short(id.agentWallet)}` : ""))),
      micr,
      el("div", { class: "caption src" }, link(kase.url, new URL(kase.url).pathname)));
  }
  function renderCheques(state) {
    const box = $("cheques");
    const d = state.demo;
    if (!d || d.error || !d.honest) {
      box.replaceChildren(el("p", { class: "wait" }, d && d.error ? `demo unavailable: ${d.error}` : "no demo services on this API"));
      return;
    }
    box.replaceChildren(cheque(d.honest, state.usdc, false), cheque(d.impostor, state.usdc, true));
    $("demo-caption").textContent = `Checked ${new Date(d.checkedAt).toLocaleString()} by the same readers as the paid /check. Both services are fixtures: test traffic, not revenue.`;
  }

  // ---- 03: agents ----
  /** paidcheck:bound as watch keeps it, and what the last re-check of the live 402 found. */
  function watchCell(w) {
    if (!w) return el("span", { class: "dim" }, "not yet");
    const last = w.last;
    const seen = last ? (last.ok ? `checked ${new Date(last.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "endpoint not read") : "";
    const change = w.history && w.history.length ? w.history[w.history.length - 1] : null;
    return [
      el("span", { class: `tag ${w.state === "bound" ? "real" : "fixture"}` }, w.state),
      w.status === "retired" ? [" ", el("span", { class: "tag fixture" }, "retired")] : "",
      " ", el("span", { class: "dim" }, seen),
      change ? [" ", topicRef(change.verdict.replace("@", "/"))] : "",
    ];
  }

  function renderAgents(state) {
    const box = $("agents-table");
    const a = state.agents;
    if (!Array.isArray(a)) return box.replaceChildren(el("p", { class: "wait" }, `could not read agents: ${a && a.error}`));
    if (!a.length) return box.replaceChildren(el("p", { class: "wait" }, "no agents yet"));
    box.replaceChildren(el("table", {},
      el("tr", {}, el("th", {}, "Name"), el("th", {}, "ERC-8004"), el("th", {}, "Paid on"), el("th", {}, "Verdict"), el("th", {}, "Watch"), el("th", {}, "Mint payment"), el("th", { class: "r" }, "Paid")),
      a.map((x) => el("tr", {},
        el("td", {}, x.name, " ", x.fixture ? el("span", { class: "tag fixture" }, "fixture") : el("span", { class: "tag real" }, "external")),
        el("td", {}, `#${x.agentId}`),
        el("td", {}, link(`${HASHSCAN}/account/${x.seller}`, x.seller)),
        el("td", {}, topicRef(x.verdict)),
        el("td", {}, watchCell(x.watch)),
        el("td", {}, txLink(x.mintTx)),
        el("td", { class: "r" }, x.paidUsd ? usd(x.paidUsd) : "")))));
  }

  // ---- 04: payee board ----
  /** paidcheck's own purchase from the seller: P1-P4, the verdict on HCS. */
  function probeCell(p) {
    if (!p) return el("span", { class: "dim" }, "not bought");
    const mark = (k) => el("span", { class: p.checks[k] === "pass" ? "ok" : p.checks[k] === "fail" ? "bad" : "dim", title: `${k}: ${p.checks[k]}` }, `${k} ${p.checks[k] === "pass" ? "✓" : p.checks[k] === "fail" ? "✗" : "–"}`);
    return [["P1", "P2", "P3", "P4"].map((k) => [mark(k), " "]), p.hcsRef ? topicRef(p.hcsRef) : ""];
  }
  function renderBoard(b) {
    const box = $("board-table");
    if (!b || !Array.isArray(b.results)) return box.replaceChildren(el("p", { class: "wait" }, "could not read the board"));
    if (!b.results.length) return box.replaceChildren(el("p", { class: "wait" }, "first scan running…"));
    const m = b.summary;
    const t = (v, label) => el("div", {}, el("b", {}, String(v)), el("span", {}, label));
    $("board-totals").replaceChildren(
      t(`${m.bound} / ${m.payees}`, "payees bound to an identity"),
      t(m.bindable, "payees that could be bound"),
      t(m.idempotent, "declare Idempotency-Key"),
      t(m.services, "services read"));
    const asset = (a) => (a === "0.0.0" ? "HBAR" : a === "0.0.429274" || a === "0.0.456858" ? "USDC" : a);
    const amount = (e) => (e.amount == null ? "" : e.asset === "0.0.0" ? `${trim(String(Number(e.amount) / 1e8))} HBAR` : `${trim(String(Number(e.amount) / 1e6))} ${asset(e.asset)}`);
    const scan = (net) => (net === "hedera:mainnet" ? "https://hashscan.io/mainnet" : HASHSCAN);
    const rows = [];
    for (const r of b.results) {
      if (r.error) {
        rows.push(el("tr", {}, el("td", {}, r.host), el("td", { colspan: "6", class: "dim" }, `not read: ${r.error}`)));
        continue;
      }
      r.entries.forEach((e, i) => rows.push(el("tr", {},
        el("td", {}, i === 0 ? [link(r.url, r.host), r.source === "paidcheck itself" ? [" ", el("span", { class: "tag fixture" }, "control")] : ""] : ""),
        el("td", { class: "nw" }, `${e.network.replace("hedera:", "")} · ${amount(e)}`),
        el("td", {}, link(`${scan(e.network)}/account/${e.payTo}`, e.payTo)),
        el("td", {}, el("span", { class: `tag ${e.tier === "bound" ? "real" : "fixture"}` }, e.tier), " ", el("span", { class: "dim" }, e.ens ?? e.outcomes.erc8478)),
        el("td", {}, e.bindable ? "yes" : e.bindable === false ? "no" : "?"),
        el("td", {}, e.idempotency ? "yes" : "no"),
        el("td", { class: "nw" }, i === 0 ? probeCell(r.probe) : ""))));
    }
    const last = b.results.map((r) => r.checkedAt).sort().pop();
    box.replaceChildren(el("table", {},
      el("tr", {}, el("th", {}, "Service"), el("th", {}, "Network · price"), el("th", {}, "payTo"), el("th", {}, "Tier"), el("th", {}, "Bindable"), el("th", {}, "Idempotency-Key"), el("th", {}, "After payment (P1–P4)")),
      rows),
      el("p", { class: "more" }, `Last read ${last ? new Date(last).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : ""}. Add your endpoint: `,
        el("code", {}, `curl -X POST ${API}/board -H 'content-type: application/json' -d '{"url":"https://…"}'`)));
  }

  // ---- 05: book ----
  function renderBook(state) {
    const b = state.book;
    if (!b || b.error) return $("book-table").replaceChildren(el("p", { class: "wait" }, `could not read the ledger: ${b && b.error}`));
    const t = (v, label) => el("div", {}, el("b", {}, usd(v)), el("span", {}, label));
    $("totals").replaceChildren(
      t(b.usd.revenueReal, "revenue from others"),
      t(b.usd.costs, "costs: gas, HCS"),
      t(b.usd.netReal, "net, excluding fixtures"),
      t(b.usd.revenueFixture, "fixture payments (not revenue)"));
    $("book-table").replaceChildren(el("table", {},
      el("tr", {}, el("th", {}, "#"), el("th", {}, "When"), el("th", {}, "Type"), el("th", {}, "Item"), el("th", { class: "r" }, "Amount"), el("th", { class: "r" }, "USD"), el("th", {}, "Tx")),
      b.lines.slice(0, 12).map((l) => el("tr", {},
        el("td", {}, link(`${HASHSCAN}/topic/${b.topic}`, l.seq)),
        el("td", { class: "nw" }, new Date(l.at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })),
        el("td", {}, `${l.t} `, el("span", { class: `tag ${l.tag === "real" ? "real" : "fixture"}` }, l.tag)),
        el("td", {}, l.item),
        el("td", { class: "r nw" }, `${trim(l.amt)} ${l.unit}`),
        el("td", { class: "r" }, usd(l.usd)),
        el("td", { class: "nw" }, txLink(l.ref))))),
      el("p", { class: "more" }, `${b.lines.length > 12 ? "Latest 12 lines. " : ""}The full ledger: `, link(`${HASHSCAN}/topic/${b.topic}`, `HCS topic ${b.topic}`)));
  }

  function renderMeta(state) {
    fill("parent", state.parent);
    if (state.prices) {
      fill("margin", usd(state.prices.mintMarginUsd));
      fill("check", `${usd(state.prices.checkUsd)} in USDC per call`);
    }
    const last = Array.isArray(state.agents) && state.agents.find((x) => x.paidUsd);
    if (last) fill("lastmint", ` (the last mint was ${usd(last.paidUsd)})`);
    $("api-link").href = `${API}/health`;
    $("api-link").textContent = new URL(API).host;
    $("topic-links").replaceChildren(
      link(`${HASHSCAN}/topic/${state.topics.ledger}`, "ledger"), " · ",
      link(`${HASHSCAN}/topic/${state.topics.verdicts}`, "verdicts"),
      ...(state.self ? [" · ", `${state.self.name} is ERC-8004 #${state.self.agentId}`] : []));
  }

  function setLive(ok, text) {
    const n = $("live");
    n.className = `live ${ok ? "up" : "down"}`;
    n.querySelector("span").textContent = text;
  }

  fetch(`${API}/public/board`).then((r) => r.json()).then(renderBoard).catch(() => renderBoard(null));

  fetch(`${API}/public/state`)
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then((s) => {
      setLive(true, `live on ${s.network}`);
      renderMeta(s);
      renderDiff(s.demo);
      renderCheques(s);
      renderAgents(s);
      renderBook(s);
    })
    .catch((e) => {
      setLive(false, `API unreachable (${e.message})`);
      for (const id of ["diff", "cheques", "agents-table", "book-table"]) $(id).replaceChildren(el("span", { class: "wait" }, "no data: the API did not answer"));
    });
})();
