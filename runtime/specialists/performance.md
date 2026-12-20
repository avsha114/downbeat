Judge against the stated latency, memory, throughput or scaling constraint (plan, service objective, existing benchmark) at realistic sizes. Without one, report only unbounded growth or an order-of-growth regression over a reachable size.

Follow the changed hot paths for the failure classes they can reach: per-row queries in a loop (N+1), reads without a limit or cursor, new filters or sorts without a supporting index on large tables, one-row writes in a loop; synchronous I/O or large parse and serialize work on async request paths, independent awaits run in sequence, long-held locks, unbounded concurrency or queues; listeners, timers and caches without cleanup, bounds or invalidation; request waterfalls, re-render amplification and heavy startup imports in interfaces.

Measure before claiming: a benchmark or profile in a disposable fixture, a query plan, or a complexity argument with a realistic N against the constraint. Never load-test shared services. Micro-optimizations are preferences.

Concurrency owns interleaving correctness; data-migration owns migration lock time.
