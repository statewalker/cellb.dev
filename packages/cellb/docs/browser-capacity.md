# How many cells a browser holds

This page records what limits the number of cells one browser tab can run, measured in Chromium,
and what each limit costs in memory. It covers one worker, many workers, and what changed when
CellB stopped using SQLite WASM's defaults for cell connections. Words such as *cell* and *shard*
are defined in the [Glossary](../../../GLOSSARY.md); how a browser runs cells is in
[Running in a browser](browser-host.md).

## How it was measured

Two probes in `e2e-browser/probes`, run against the capacity page (`e2e-browser/pages/capacity`):

- `capacity.probe.spec.ts`: one worker makes cells resident in steps until a step fails. Each
  cell opens its database on the worker's OPFS pool, creates a table and writes a row. After each
  step the probe reads the memory of every Chromium process from `/proc` as PSS, where shared
  pages are divided among the processes that share them. Then it hibernates every cell with its
  database closed, and wakes 500 of them. `CAPACITY_ROLLING=1` closes every database after each
  step instead.
- `workers.probe.spec.ts`: how many workers one tab starts, each loading SQLite WASM and making a
  runtime instance and one cell, and how many cells several workers hold together when each is grown
  until it fails. Both tests stop before the machine has less than 2 GB left.

```sh
pnpm probes:browser capacity                                   # one worker
CAPACITY_ROLLING=1 pnpm probes:browser capacity                # databases closed after each step
WORKERS_MAX=128 pnpm probes:browser workers -g "how many workers"
CAPACITY_WORKERS=4 pnpm probes:browser workers -g "cells across"
```

`BENCH_JSON=<file>` writes a run's result. The runs on this page are in `bench/results/`
(`chromium-capacity*.json`, `chromium-workers.json`, `chromium-cells-across-4-workers.json`).
They were measured on one 4-vCPU Linux VM with 16 GB of memory, in headless Chromium, on
2026-11-02. The cells are trivial, with one table and one short row each. The probes run on Linux
only, as they read `/proc`.

## What one cell costs

| | SQLite WASM defaults | CellB's connections (lookaside off, 4 KiB pages) |
|---|---|---|
| SQLite WASM heap | 240 KB | 101 KB |
| Renderer process (PSS) | 206 KB | 155 KB |
| All of Chromium (PSS) | 273 KB | 239 KB |
| OPFS (the origin's usage) | 29 KB | 26 KB |
| Resident cells in one worker | **8,000** (then `SQLITE_NOMEM`) | **20,000** (then `SQLITE_NOMEM`) |

- **SQLite's heap is the hard limit of one worker.** SQLite WASM's memory is at most 2 GiB
  (32,768 WebAssembly pages of 64 KiB, set in `sqlite3.wasm`). A step past it fails with
  `SQLITE_NOMEM`.
- **SQLite's defaults spend about 258 KB on a connection with one small table.** The WASM build
  uses 8 KiB pages and lookaside, and the page cache starts with a block of pages, so the page
  size sets most of a connection's memory. `PRAGMA cache_size` does not lower it (measured in Node
  with the same build, 1,000 connections):

  | Connection settings | Heap per connection |
  |---|---|
  | defaults (8 KiB pages, lookaside) | 258 KB |
  | lookaside off | 213 KB |
  | `cache_size=16` or `cache_size=2` | 258 KB |
  | 4 KiB pages | 176 KB |
  | 4 KiB pages, lookaside off (CellB now) | 120 KB |
  | 1 KiB pages, lookaside off | 27 KB |

  `tuneCellConnection` (`src/adapters/wasm-sqlite.ts`) turns lookaside off and gives a new
  database 4 KiB pages. That is celld's page size: celld sets none, so it gets SQLite's native
  default. A database that already holds data keeps its page size. 1 KiB pages would fit far more
  cells, but every larger database would then cost more reads.
- **More than half of a cell's memory is now outside SQLite.** With the new connections, SQLite's
  heap is 101 KB of the 239 KB a cell costs Chromium. About 54 KB more is in the renderer (the
  cell's object, storage and runtime state in JavaScript), and about 84 KB is in Chromium's other
  processes. Where those 84 KB go was not measured per process. Open files are not the cause, as
  the renderer had 34 file descriptors at 3,000 cells. The likely cause is OPFS held in memory by
  the probe's off-the-record context ([see below](#the-probes-run-in-an-off-the-record-context)).
- **Creating a cell is slow.** It takes about 12–17 ms per cell in one worker, which creates a
  database file and its journal in OPFS and grows the pool as it fills. Waking a hibernated cell whose database was closed takes
  about 10–12 ms.

## Memory is reused, never returned

A WebAssembly memory grows and never shrinks, so SQLite's heap stays at its high-water mark until
its worker ends. Memory a closed database freed is reused by the next one opened:

- In Node, 1,000 connections closed and 1,000 new ones opened grew the heap by 0 MB.
- In Chromium (with SQLite WASM's defaults), with every database closed after each step of 1,000
  cells, the heap stayed at 259.5 MB from 1,000 to 3,000 cells.
- After one worker ran out of memory, closing every database and waking 500 cells worked.

So the 2 GiB limits how many cells are **open** at once. It does not limit how many a worker keeps
on disk. `closeDatabaseAfterMs` closes the databases of idle, hibernated cells. To give the memory
back to the browser, end the worker. Its cells stay in OPFS, and the next worker opens them.

## Memory while cells write

A worker's memory does not grow with the data its cells store. Until [cellb.dev#184](https://github.com/statewalker/cellb.dev/issues/184) it
did. The SQLite WASM page hook (`src/adapters/wasm-page-hook.ts`) records every page a cell writes,
so that an LTX log can take a commit's changed pages. Storage that takes no pages never took them:
an OPFS pool without a bucket, a backup, or a changeset log. So the driver kept a JS copy of every
page the cell had ever written, until its database closed.

- **Now:** a commit with such storage drops the recorded pages (`object-host.ts`), and the
  runtime instance's own `__cellb/` databases have no page hook. Node's driver captures pages only when
  asked (`pageCapture`), so it never had the problem.
- **Measured** with the spread probe (`probes/spread/`; `pnpm probes:browser spread -g "stored
  volume"`), a profile on disk, 4 workers, 1 MiB per write:

  | Written | Renderer PSS before | Renderer PSS after |
  |---|---|---|
  | 2 GiB | 3,696 MB | 1,574 MB |
  | 6 GiB | 8,261 MB | 1,744 MB |

- **One worker** with 1 MiB writes stays at 440–480 MB of anonymous memory from 512 MiB to
  2 GiB written. With 4 KiB writes it rises to about 580 MB by 256 MiB, then levels off: SQLite
  WASM's heap at its high-water mark, plus garbage. Closing the shards gives the memory back.
- **Throughput.** The hook also copied each write that the commit then dropped, which cost
  about a fifth of write throughput. Since [cellb.dev#194](https://github.com/statewalker/cellb.dev/issues/194) the object host tells the
  driver whether its storage takes pages (`recordPages`), and the hook records nothing when it
  does not. Two runs each of the same probe at 2 GiB: 182 and 181 MB/s before, 231 and 218 MB/s
  after. A local experiment with the hook removed gave 228 and 231 MB/s.

## How many workers one tab runs

| Workers | Start of one (ms) | All of Chromium (PSS) | Renderer (PSS) |
|---|---|---|---|
| 1 | 1,129 | 446 MB | 116 MB |
| 64 | 352 | 3,107 MB | 2,725 MB |
| 125 | 602 | 5,338 MB | 4,921 MB |

- **125 workers**, each with SQLite WASM, a runtime instance and one cell. The 126th failed with
  `RangeError: WebAssembly.Memory(): could not allocate memory`, with 9.9 GB of the machine's
  memory still free. This looks like a limit on address space rather than on memory. On 64-bit
  systems, V8 reserves address space for each WebAssembly memory (its maximum plus guard regions),
  and the renderer runs out of room for more reservations. The workers of one tab share its
  renderer process.
- **Each idle worker costs about 40 MB**, nearly all of it in the renderer.
- Workers are threads. Beyond the number of cores, more workers add room for cells but no speed.

## How many cells several workers hold

Four workers, grown together by 1,000 cells each per step:

| Cells | Per worker | SQLite heaps (sum) | All of Chromium (PSS) | Machine memory left |
|---|---|---|---|---|
| 8,000 | 2,000 | 865 MB | 2,126 MB | 13.2 GB |
| 20,000 | 5,000 | 2,153 MB | 5,242 MB | 10.0 GB |
| 32,000 | 8,000 | 3,306 MB | 6,867 MB | 8.5 GB |

- **32,000 cells.** Then every worker failed in the same step with `SQLITE_IOERR` (OPFS reported
  `Unknown write() failure`). Each worker's heap was at about 830 MB, far from its 2 GiB, and 6 GB
  of the machine's memory was still free. A second run stopped at the same count. So the limit is
  shared by the four workers and is not one worker's heap. It is not open files either: at 3,000
  cells the page's renderer had 34 file descriptors open. The likely limit is the origin's storage
  quota in the probe's browser context (see the next section), which is 3,072 MB there against
  10,240 MB in a profile on disk on the same machine. Runs in a profile on disk are not measured
  yet.
- Up to 32,000 cells, each cell cost about 208 KB of Chromium's memory: from 359 MB with no cells
  to 6,867 MB at the last step that succeeded, divided by 32,000. The failed step itself took
  Chromium to 9.3 GB; counted up to it, as the result file's `perCellChromiumKB` (285) is, a cell
  costs about 285 KB.

## The probes run in an off-the-record context

Playwright gives each test a new browser context, which Chromium keeps off the record, like an
incognito window. Its storage, OPFS included, is likely held in memory, under a quota of
3,072 MB on this machine (10,240 MB for a profile on disk). Two numbers on this page probably
depend on it:

- the shared limit of 32,000 cells in four workers, which would then be a quota limit;
- the memory outside SQLite's heap and the renderer, about 84 KB per cell in Chromium's other
  processes, which is where OPFS files held in memory would show up.

SQLite's heap per cell, the 2 GiB limit of one worker and the number of workers do not depend on
where OPFS keeps its files.

## What follows for an application

- **Open cells:** about 20,000 small cells per worker with CellB's connections (8,000 with SQLite
  WASM's defaults); more for cells with smaller pages, fewer for cells that read more pages.
- **Cells on disk:** not limited by memory. Close idle databases (`closeDatabaseAfterMs`), and a
  worker keeps as many cells as OPFS holds, at about 26 KB each for a small cell.
- **Workers:** up to about 125 in one tab here, at about 40 MB each when idle. Several workers
  raise the open-cell limit up to the shared limit above, about 32,000 cells in four workers.
- **The machine:** about 210–240 KB per open cell for all of Chromium in these runs, likely less
  in a profile on disk, where OPFS is not held in memory.
- **The storage quota:** the origin's quota bounds the cells on disk. In an off-the-record
  window it is a few GB of memory.

## What was not measured

- Firefox and Safari.
- Cells on LTX files (`bucket: { ltx }`) or in IndexedDB (`bucket: { idb }`). The probes use
  OPFS pools, while LTX cells read pages through a page cache.
- Cells with more data. Every number here is for a table with one row.
- Where the memory outside SQLite's heap goes, per process.
- A profile on disk: whether the 32,000-cell limit of four workers moves with the quota there,
  and how much memory a cell then costs outside the renderer.
