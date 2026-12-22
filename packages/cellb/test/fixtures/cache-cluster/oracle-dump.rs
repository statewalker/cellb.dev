// What produced oracle.json: a test appended to workerd v1.20261217.1's
// src/workerd/server/cluster/logic/cache-test.rs (a std-only crate: copy the directory's files
// into a crate of their own), run as
//
//     ORACLE_SEEDS=12 ORACLE_OUT=oracle.json cargo test --release oracle_dump
//
// then wrapped with a `source` line. Each seed's history (every op its clients issued, what it
// came to and when) is digested with FNV-1a 64 over one line per op; the weights are
// `handoff::weight` of a few names. test/p564-cache-cluster-logic.test.ts runs CellB's port of
// the simulation over CellB's port of the cache and compares.

/// Oracle for CellB's port: history digests and weights.
#[test]
fn oracle_dump() {
    let Ok(out) = std::env::var("ORACLE_OUT") else { return };
    fn fnv(h: &mut u64, s: &str) {
        for b in s.bytes().chain([b'\n']) {
            *h = (*h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
        }
    }
    fn line(op: &Op) -> String {
        let kind = match op.kind {
            Kind::Match => "m".to_owned(),
            Kind::Put(v) => format!("p{v}"),
            Kind::Delete => "d".to_owned(),
        };
        let done = match &op.done {
            None => "-".to_owned(),
            Some((at, d)) => {
                let o = |b: &Option<bool>| match b { Some(true) => "t", Some(false) => "f", None => "-" };
                match d {
                    Done::Match(v) => format!("{at} m{}", v.map_or("-".to_owned(), |v| v.to_string())),
                    Done::Put(b) => format!("{at} p{}", o(b)),
                    Done::Delete(b) => format!("{at} d{}", o(b)),
                }
            }
        };
        format!("{kind} {} {} {done}", op.key, op.issued)
    }
    let mut json = String::from("{\"seeds\":[");
    let seeds: u64 = std::env::var("ORACLE_SEEDS").ok().and_then(|s| s.parse().ok()).unwrap_or(6);
    for seed in 0..seeds {
        let mut sim = Sim::new(seed, 3 + (seed % 3) as usize);
        sim.run(RUN);
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        for op in &sim.history {
            fnv(&mut h, &line(op));
        }
        if seed > 0 { json.push(','); }
        json.push_str(&format!(
            "{{\"seed\":{seed},\"ops\":{},\"digest\":\"{h:016x}\",\"remoteHits\":{},\"joined\":{},\"cutShort\":{}}}",
            sim.history.len(), sim.remote_hits, sim.joined, sim.cut_short
        ));
    }
    json.push_str("],\"weights\":[");
    let keys = ["a", "b", "", "k0", "default/0f", "https://example.com/x", "日本"];
    let nodes = ["n0.0", "n1.0", "x", "0123456789abcdef0123456789abcdef"];
    let mut first = true;
    for k in keys { for n in nodes {
        if !first { json.push(','); }
        first = false;
        json.push_str(&format!("[{:?},{:?},\"{}\"]", k, n, weight(k, n)));
    }}
    json.push_str("]}");
    std::fs::write(&out, json).unwrap();
}
