---
"@statewalker/cellb": minor
---

Queues on a bucket several nodes share (a fleet node's, celld's fleet or workerd's cluster) are wired as workerd v1.20261217.1 wires them when it joins a cluster (`cli/project.rs` `queues_services`): the Queues Worker gets `CLUSTERED`, so `queues.js` takes each node's process id as its instance id and a random shard seed per isolate. Each node's producers send to shards of their own, placed on that node by their first send, which deliver to that node's consumer, and a shard answering from another node moves the pick on to another shard. Before, every node sent to the one shard all nodes' fixed seed picked, owned by whichever node touched it first, which delivered every message to its own consumer. A node that is gone leaves its shards to the others, as before: their alarms fire on another node, which delivers what it left (statewalker/cellb.dev#539).
