# Single node vs cluster latency: workerd and CellB (2026-12-27)

On 2026-12-04, Flavio Copes's
[Self-hosting Durable Objects](https://flaviocopes.com/self-host-durable-objects/#measuring-single-node-vs-cluster-latency)
measured workerd's experimental cluster mode: three `workerd serve --cluster-addr` nodes sharing
Durable Objects through one S3 bucket. This report repeats those measurements with the releases of
2026-12-27, on workerd alone, CellB alone, and clusters that mix the two
([#681](https://github.com/statewalker/cellb.dev/issues/681)).

- **Runtimes:** workerd 1.20261223.1 (the latest on npm), CellB 0.31.2 (`main`, built from this
  checkout). The article ran v1.20261202.1.
- **Machine:** one laptop, Intel i7-1165G7 (4 cores, 8 threads), 31 GB, Linux 7.0, Node 24.21.
  Every node, RustFS 1.0.3 (the S3 bucket) and the client run on it as plain processes over
  loopback. The article ran Docker containers on one host, with the RustFS image.
- **Script:** [`bench/cluster-latency.mjs`](../cluster-latency.mjs). **Results:**
  [`results/cluster-latency.json`](../results/cluster-latency.json) (latency and failover) and
  [`results/cluster-latency-bucket.json`](../results/cluster-latency-bucket.json) (latency with
  bucket requests counted).

## What was measured

The Worker is the article's visit counter. `?page=` names a SQLite-backed Durable Object.
`POST` inserts a row (`record()`), and `GET` counts the rows and reads the last one (`stats()`).
Each answer names the process that ran the object (`leader`). The script checks that answer on
every request: the object never left its leader during a latency run.

- **Latency:** as in the article, 5 warm-up requests, then 50 sequential requests per path, from
  one keep-alive HTTP client. The article reports a single run. Here each path runs 5 rounds:
  median, p95, min and max cover all 250 requests, and the range of the 5 round medians shows how
  much the runs varied.
- **Paths:** GET and POST, either to the leader or to a peer, which forwards the call to the leader
  over the cluster port (workerd's Cap'n Proto RPC, which CellB speaks too).
- **Setups:** a single node on local disk (no bucket), a 1-node cluster (the bucket and no peer,
  which the article did not measure), and 3-node clusters. In the mixed clusters, the first node
  claims the object and the other two are the other runtime.
- **Failover:** each 3-node cluster, as in the article. SIGTERM the leader and write through a
  second node during its drain, then again once it has exited. Then SIGKILL the new leader and
  write through the third node every 250 ms (2 s client timeout) until one is acknowledged. Each
  acknowledged count must be the previous one plus one.

## Latency (ms)

Median, p95, min and max over 5 × 50 requests; the last column is the range of the round medians.

| Setup | Path | Median | p95 | Min | Max | Round medians |
|---|---|---|---|---|---|---|
| *Article: workerd single node* | *GET* | *0.30* | *0.37* | *0.25* | *0.43* | |
| *Article: workerd single node* | *POST* | *0.43* | *0.61* | *0.37* | *0.84* | |
| workerd, single node (local disk) | GET | 0.24 | 0.40 | 0.21 | 1.27 | 0.22–0.27 |
| workerd, single node (local disk) | POST | 0.25 | 0.35 | 0.22 | 1.84 | 0.24–0.25 |
| CellB, single node (local disk) | GET | 0.38 | 0.71 | 0.26 | 1.53 | 0.33–0.43 |
| CellB, single node (local disk) | POST | 0.38 | 0.67 | 0.23 | 2.29 | 0.35–0.56 |
| workerd, 1-node cluster | GET | 0.25 | 0.31 | 0.19 | 1.32 | 0.20–0.26 |
| workerd, 1-node cluster | POST | 3.73 | 4.77 | 3.45 | 7.79 | 3.65–3.78 |
| CellB, 1-node cluster | GET | 0.45 | 0.63 | 0.35 | 1.80 | 0.39–0.52 |
| CellB, 1-node cluster | POST | 9.13 | 17.29 | 5.08 | 20.49 | 7.41–9.89 |
| *Article: workerd × 3* | *GET to leader* | *0.52* | *0.71* | *0.39* | *0.96* | |
| *Article: workerd × 3* | *GET via peer* | *0.62* | *0.80* | *0.49* | *0.87* | |
| *Article: workerd × 3* | *POST to leader* | *5.51* | *7.11* | *4.57* | *8.42* | |
| *Article: workerd × 3* | *POST via peer* | *6.64* | *7.80* | *5.09* | *8.12* | |
| workerd × 3 | GET to leader | 0.20 | 0.28 | 0.19 | 1.19 | 0.20–0.23 |
| workerd × 3 | GET via peer | 0.29 | 0.43 | 0.27 | 1.35 | 0.29–0.32 |
| workerd × 3 | POST to leader | 3.76 | 4.84 | 3.48 | 9.02 | 3.72–3.78 |
| workerd × 3 | POST via peer | 4.08 | 24.00 | 3.82 | 38.61 | 3.96–4.23 |
| CellB × 3 | GET to leader | 0.50 | 0.84 | 0.35 | 2.59 | 0.41–0.53 |
| CellB × 3 | GET via peer | 1.09 | 2.22 | 0.75 | 5.17 | 0.92–1.61 |
| CellB × 3 | POST to leader | 10.05 | 17.65 | 5.34 | 23.19 | 8.13–11.48 |
| CellB × 3 | POST via peer | 8.60 | 16.91 | 6.09 | 25.87 | 7.72–11.56 |
| workerd leads, CellB peers | GET to leader | 0.19 | 0.27 | 0.18 | 1.24 | 0.19–0.20 |
| workerd leads, CellB peers | GET via CellB peer | 1.29 | 5.58 | 0.48 | 12.01 | 0.67–3.96 |
| workerd leads, CellB peers | POST to leader | 4.09 | 5.35 | 3.58 | 7.40 | 3.91–4.18 |
| workerd leads, CellB peers | POST via CellB peer | 4.79 | 6.46 | 4.25 | 10.06 | 4.60–5.29 |
| CellB leads, workerd peers | GET to leader | 0.49 | 0.66 | 0.37 | 1.75 | 0.44–0.53 |
| CellB leads, workerd peers | GET via workerd peer | 0.76 | 1.48 | 0.55 | 4.90 | 0.67–1.09 |
| CellB leads, workerd peers | POST to leader | 9.50 | 18.38 | 5.05 | 56.03 | 8.37–12.88 |
| CellB leads, workerd peers | POST via workerd peer | 7.89 | 16.78 | 5.79 | 22.42 | 6.54–10.21 |

### What a request asks of the bucket

A second run put a counting proxy in front of RustFS and counted the bucket requests each request
made (200 requests per path, one round; the proxy's hop adds to each bucket request, so this run's
latencies are a little higher). All the requests counted are under the object's `v1/do/<…>/`.

| Setup | POST: bucket requests per write | GET: bucket requests per read |
|---|---|---|
| workerd (1 node or 3, to the leader) | 1 PUT (the log batch), 1 GET (`leader.json` checked) | none |
| CellB (1 node or 3, to the leader) | 1.4 PUT, 1.4 DELETE, 1 GET | none |
| workerd × 3, via a peer | 1 PUT, 1 GET (and 1.76 DELETE: workerd pruning ~400 batches after its first compaction) | none |
| CellB × 3, via a peer | 1.2 PUT, 1.2 DELETE, 1 GET | **2 PUT, 2 DELETE, 1 GET**, 18.4 ms median ([#682](https://github.com/statewalker/cellb.dev/issues/682)) |
| CellB leads, workerd peers, via a peer | 1.2 PUT, 1.2 DELETE, 1 GET | **2 PUT, 2 DELETE, 1 GET**, 18.5 ms median ([#682](https://github.com/statewalker/cellb.dev/issues/682)) |
| workerd leads, CellB peers, via a peer | 1 PUT, 1 GET (1.15 DELETE, as above) | none, 0.74 ms |

## Failover

| 3-node cluster | Leader's stop on SIGTERM | Write during the drain | First write after the stop | SIGKILL: write acknowledged after | Failed attempts | Acknowledged writes lost or repeated |
|---|---|---|---|---|---|---|
| *Article: workerd × 3* | *5.29 s (`docker stop`)* | | *63.8 ms, by node 2* | *20.5 s* | *5 (≈4 s apart)* | *0* |
| workerd × 3 | 5.0 s | 1 fails, then node 2 leads at 0.29 s | 18 ms, node 2 | 18.1 s | 71 | 0 |
| CellB × 3 | 1.1 s | served by the old leader (10 ms) | 59 ms, node 2 restores it | 18.6 s | 70 | 0 |
| workerd leads, CellB peers | 5.0 s | **held 4.08 s**, then node 2 (CellB) leads ([#683](https://github.com/statewalker/cellb.dev/issues/683)) | 20 ms, node 2 | 14.7 s (a CellB node killed) | 55 | 0 |
| CellB leads, workerd peers | 1.1 s | served by the old leader (13 ms) | 1 fails, then 28 ms, node 2 (workerd) | 18.5 s (a workerd node killed) | 73 | 0 |

Two earlier runs gave the same picture: SIGKILL failovers of 14.6–18.6 s, and a CellB peer holding
the drain write for 4.07–4.08 s.

## Findings

1. **workerd reproduces the article, a little faster.** On this machine, single-node reads and
   writes take about 0.25 ms, against the article's 0.30 and 0.43. A durable write in a cluster
   takes 3.7–4.1 ms, against 5.5–6.6. Reads through a peer add about 0.1 ms. As the article found,
   the write cost is the bucket round trip: one log-batch PUT and one `leader.json` read per write,
   on a local RustFS. A remote R2 or S3 bucket adds its own latency to each.
2. **A lone CellB node is close to workerd.** Reads and writes take 0.38 ms against 0.25. CellB's
   request path is JavaScript, through a `node:http` bridge.
3. **A CellB durable write costs 2–2.5× workerd's**: 7.9–10 ms median, p95 about 17 ms
   ([#684](https://github.com/statewalker/cellb.dev/issues/684)). The bucket count shows why:
   CellB compacts the object (uploads a snapshot and deletes the files it covers) on about every
   second write of this small object, and the write that triggers it waits for it (moving the
   compaction off the acknowledgement only made the next write wait for it instead). workerd
   compacted once in about 400 writes. Writes without a compaction take about 5–6 ms (CellB's min:
   5.1 ms, workerd's: 3.5 ms).
4. **Mixed clusters work in both directions.** Every request reached the object's one leader,
   whatever the runtime of the node it entered. Writes forwarded between runtimes cost what the
   leader's own writes cost. A CellB peer forwarding to a workerd leader adds about 1 ms to a read
   (workerd's own peers add about 0.1 ms).
5. **A read forwarded to a CellB leader can turn into a write**
   ([#682](https://github.com/statewalker/cellb.dev/issues/682)). In both 200-request runs, each
   forwarded read made a log batch and a compaction, and cost 18 ms instead of about 1 ms. This
   happened with CellB peers and with workerd peers. In the 5 × 50 run (the table above) it did
   not happen. The object was built only once (the Worker counts its constructor runs), so the
   object was not rebuilt.
6. **Failover keeps every acknowledged write.** In every failover (four clusters, three runs), every
   acknowledged count was the previous one plus one. After SIGKILL, the object waits for the dead
   node's lease to run out (20 s in both runtimes): 14.7–18.6 s here, depending on when the lease
   was last renewed. The article saw 20.5 s.
7. **Graceful stops differ.** workerd drains for 5 s. It hands the object off in the first 0.3 s,
   and refuses one request meanwhile. CellB stops in 1.1 s and serves the writes it receives until
   it exits; its successor restores the object on the next request (59 ms).
   With a workerd leader draining, a CellB peer holds the request for about 4 s before it takes
   the object ([#683](https://github.com/statewalker/cellb.dev/issues/683)). A client whose
   timeout is shorter than that retries, and its first write is applied too (seen with a 2 s
   timeout).

## Limits

- **One machine, loopback, local RustFS.** These are the runtimes' own costs, and the cost of a
  bucket with sub-millisecond latency. With a remote bucket, every durable write and every
  compaction pays a network round trip, so CellB's extra compactions cost more there.
- **One client, one object.** The article's method has no concurrency. Throughput under load is
  in [`bench/README.md`](../README.md) ("workerd vs CellB on Node", "Hybrid clusters").
- **Run-to-run variance.** Medians varied by up to 1.4× between rounds of one run, and the
  read-commit behaviour of finding 5 appeared in some runs and not in others. Compare setups
  within one run.

## Reproduce

```sh
cd packages/cellb
pnpm bench:latency                       # build, then every setup and failover (~8 min)
WORKERD_BIN=…/workerd BENCH_JSON=bench/results/cluster-latency.json pnpm bench:latency
COUNT_S3=1 SAMPLES=200 ROUNDS=1 BENCH_JSON=bench/results/cluster-latency-bucket.json \
  scripts/interop-env.sh node bench/cluster-latency.mjs latency
ONLY=5,6 scripts/interop-env.sh node bench/cluster-latency.mjs failover   # some setups
```

`WORKERD_BIN` runs a given workerd release. The default is the `workerd` devDependency
(1.20261217.1 at the time of writing). For this report, workerd@1.20261223.1 was installed apart
and its binary passed in.
