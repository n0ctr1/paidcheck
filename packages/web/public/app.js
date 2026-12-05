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
  function probeCell(r) {
    const p = r.probe;
    if (!p) {
      const why = r.source === "paidcheck itself" ? "—" : !r.entries.some((e) => e.network === "hedera:testnet") ? "mainnet only" : /shopper-service/.test(r.url) ? "skipped: circular" : "not bought yet";
      return el("span", { class: "dim" }, why);
    }
    const sign = (v) => (v === "pass" ? "✓" : v === "fail" ? "✗" : "–");
    return [
      el("span", { class: "pmarks" }, ["P1", "P2", "P3", "P4"].map((k) =>
        el("span", { class: p.checks[k] === "pass" ? "ok" : p.checks[k] === "fail" ? "bad" : "dim", title: `${k}: ${p.checks[k]}` }, `${k}${sign(p.checks[k])}`))),
      p.hcsRef ? el("span", { class: "sub" }, "verdict ", topicRef(p.hcsRef)) : "",
    ];
  }

  // ---- 04: payee board ----
  function renderBoard(b) {
    const box = $("board-table");
    if (!b || !Array.isArray(b.results)) return box.replaceChildren(el("p", { class: "wait" }, "could not read the board"));
    if (!b.results.length) return box.replaceChildren(el("p", { class: "wait" }, "first scan running…"));
    const m = b.summary;
    const t = (v, label) => el("div", {}, el("b", {}, String(v)), el("span", {}, label));
    $("board-totals").replaceChildren(
      t(`${m.bound} / ${m.payees}`, "payees bound to an identity"),
      t(m.bindable, "payees that could be bound"),
      t(m.idempotent, "services that declare Idempotency-Key"),
      t(m.services, "services read"));
    const asset = (a) => (a === "0.0.0" ? "HBAR" : a === "0.0.429274" || a === "0.0.456858" ? "USDC" : a);
    const amount = (e) => (e.amount == null ? "" : e.asset === "0.0.0" ? `${trim(String(Number(e.amount) / 1e8))} HBAR` : `${trim(String(Number(e.amount) / 1e6))} ${asset(e.asset)}`);
    const scan = (net) => (net === "hedera:mainnet" ? "https://hashscan.io/mainnet" : HASHSCAN);
    const net = (e) => e.network.replace("hedera:", "");
    const path = (u) => { const x = new URL(u); const s = x.pathname + (x.search ? "?…" : ""); return s.length > 34 ? `${s.slice(0, 33)}…` : s; };
    // One row per service: the entry paidcheck would pay (the first testnet one), the rest summed up.
    const ordered = [...b.results].sort((x, y) => Number(y.source === "paidcheck itself") - Number(x.source === "paidcheck itself"));
    const rows = ordered.map((r) => {
      const name = el("td", { class: "svc" }, link(r.url, r.host), el("span", { class: "sub" }, path(r.url), r.source === "paidcheck itself" ? [" ", el("span", { class: "tag fixture" }, "control")] : ""));
      if (r.error) return el("tr", {}, name, el("td", { colspan: "6", class: "dim" }, `not read: ${r.error}`));
      const e = r.entries.find((x) => x.network === "hedera:testnet") ?? r.entries[0];
      const rest = r.entries.filter((x) => x !== e);
      const tiers = [...new Set(r.entries.map((x) => x.tier))];
      return el("tr", {},
        name,
        el("td", { class: "nw" }, `${net(e)} · ${amount(e)}`,
          rest.length ? el("span", { class: "sub", title: rest.map((x) => `${net(x)} ${amount(x)} to ${x.payTo}`).join("\n") }, `+${rest.length} more (${[...new Set(rest.map(net))].join(", ")})`) : ""),
        el("td", { class: "nw" }, link(`${scan(e.network)}/account/${e.payTo}`, e.payTo)),
        el("td", { class: "nw" }, tiers.map((tier) => el("span", { class: `tag ${tier === "bound" ? "real" : "fixture"}`, title: JSON.stringify(e.outcomes) }, tier)),
          e.ens ? el("span", { class: "sub" }, e.ens) : ""),
        el("td", {}, r.entries.every((x) => x.bindable) ? "yes" : r.entries.some((x) => x.bindable) ? "some" : "no"),
        el("td", {}, r.entries.some((x) => x.idempotency) ? "yes" : "no"),
        el("td", { class: "nw" }, probeCell(r)));
    });
    const last = b.results.map((r) => r.checkedAt).sort().pop();
    box.replaceChildren(el("table", { class: "board" },
      el("tr", {}, el("th", {}, "Service"), el("th", {}, "Network · price"), el("th", {}, "payTo"), el("th", {}, "Tier"),
        el("th", {}, "Bindable"), el("th", { title: "the 402 declares Idempotency-Key" }, "Retry key"), el("th", {}, "After payment")),
      rows),
      el("p", { class: "more" }, `Read ${last ? new Date(last).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : ""}. Add your endpoint:`),
      el("pre", { class: "addcmd" }, `curl -X POST ${API}/board -H 'content-type: application/json' \\\n  -d '{"url":"https://your-service/paid-route"}'`));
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
    // Where the costs went: the four groups add up to the costs above (public.ts costGroup).
    const by = b.costsBy;
    const split = by ? el("p", { class: "more" },
      `Costs by purpose: serving paid calls ${usd(by.serving)} (HCS fees, gas of paid mints), `
      + `inputs bought from other sellers ${usd(by.inputs)} (board and probe purchases), `
      + `paidcheck's own identity and fixture accounts ${usd(by.setup)}, `
      + `mints of paidcheck's own fixtures and tests ${usd(by.demo)}. `,
      el("b", {}, `Paid calls minus the cost of serving them: ${usd(b.perSale)}.`)) : el("span");
    const real = b.realLines || [];
    const sales = real.length ? [el("h3", { class: "sub-h" }, `Latest payments from others (${b.counts["revenue:real"] || real.length} in all)`),
      el("table", {},
        el("tr", {}, el("th", {}, "#"), el("th", {}, "When"), el("th", {}, "Item"), el("th", {}, "From"), el("th", { class: "r" }, "Amount"), el("th", { class: "r" }, "USD"), el("th", {}, "Tx")),
        real.slice(0, 8).map((l) => el("tr", {},
          el("td", {}, link(`${HASHSCAN}/topic/${b.topic}`, l.seq)),
          el("td", { class: "nw" }, new Date(l.at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })),
          el("td", {}, l.item),
          el("td", { class: "nw" }, l.from ? link(`${HASHSCAN}/account/${l.from}`, l.from) : ""),
          el("td", { class: "r nw" }, `${trim(l.amt)} ${l.unit}`),
          el("td", { class: "r" }, usd(l.usd)),
          el("td", { class: "nw" }, txLink(l.ref))))),
      el("h3", { class: "sub-h" }, "All ledger lines")] : [];
    $("book-table").replaceChildren(split, ...sales, el("table", {},
      el("tr", {}, el("th", {}, "#"), el("th", {}, "When"), el("th", {}, "Type"), el("th", {}, "Item"), el("th", { class: "r" }, "Amount"), el("th", { class: "r" }, "USD"), el("th", {}, "Tx")),
      b.lines.slice(0, 12).map((l) => el("tr", {},
        el("td", {}, link(`${HASHSCAN}/topic/${b.topic}`, l.seq)),
        el("td", { class: "nw" }, new Date(l.at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })),
        el("td", {}, `${l.t} `, el("span", { class: `tag ${l.tag === "real" ? "real" : "fixture"}` }, l.tag)),
        el("td", {}, l.item),
        el("td", { class: "r nw" }, `${trim(l.amt)} ${l.unit}`),
        el("td", { class: "r" }, usd(l.usd)),
        el("td", { class: "nw" }, txLink(l.ref))))),
      el("p", { class: "more" }, `${b.lines.length > 12 ? "Latest 12 lines. " : ""}The full ledger: `, link(`${HASHSCAN}/topic/${b.topic}`, `HCS topic ${b.topic}`)),
      economyLine(state.economy));
  }

  // The adaptive mode from paidcheck's own balances (economy.ts on the API).
  function economyLine(e) {
    if (!e || !e.balances) return el("span");
    const what = {
      normal: "base prices, board read every 30 min",
      saving: `mint margin doubled to $${e.mintMarginUsd}, board read every 2 h, no board purchases`,
      closing: "new mints and probes paused; /check and watch keep running",
    }[e.mode] || "";
    const b = e.balances, s = e.thresholds.saving, c = e.thresholds.closing;
    return el("p", { class: "more" },
      "Economy: ", el("b", {}, e.mode), ` (${what}). Balances HBAR ${trim(String(b.hbar))}, USDC ${trim(String(b.usdc))}, Sepolia ETH ${trim(String(b.eth))}; `
      + `saving below HBAR ${s.hbar} or ETH ${s.eth}, closing below HBAR ${c.hbar} or ETH ${c.eth}. Every change of mode is a note line on the ledger.`);
  }

  function renderMeta(state) {
    fill("parent", state.parent);
    if (state.prices) {
      fill("margin", usd(state.prices.mintMarginUsd));
      fill("check", `${usd(state.prices.checkUsd)} in USDC or HBAR per call`);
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
